// Berlin and Brandenburg (the VBB area): stops, departures and where vehicles are, from the free
// transport.rest API (https://v6.vbb.transport.rest, mirror https://v6.bvg.transport.rest; documented,
// no key, 100 requests a minute, asks for caching). Server only.
//
// Feed facts: /locations/nearby -> stops with their lines; /stops/:id/departures -> `when` includes the
// real-time delay, `delay` is null when there is no real-time data (then it is the timetable); /radar ->
// vehicles in a bounding box. The docs (and hafas-client's radar docs) do not say a radar position is a
// GPS fix: HAFAS computes it from the timetable and the delays. So it is always told as "approximate
// position from BVG/VBB data", never as live or GPS.
//
// Being gentle: only a coarse cell goes upstream (stops: about 500 m, cached 24 h; radar: about 1 km,
// a bounding box of about 3 x 3 km, cached 30 s; departures per stop, 30 s), all shared by every
// visitor, one call per key at a time, at most 60 calls a minute per instance, 5 s timeout, and the
// project's own User-Agent (a link to the app, nothing about the person). Failure: nothing new
// (stops: the last copy; vehicles: the last copy while under 2 minutes old), never an invented position.
import "server-only";
import { haversineKm, isBerlinBrandenburg, VBB_CREDIT } from "@/lib/geo";
import { UA } from "@/lib/site";

export { isBerlinBrandenburg, VBB_CREDIT };

const HOSTS = ["https://v6.vbb.transport.rest", "https://v6.bvg.transport.rest"];
const DAY_MS = 24 * 3600_000;
export const LIVE_TTL_MS = 30_000;
const TIMEOUT_MS = 5_000;
const BACKOFF_MS = 10_000;
/** Upstream calls allowed per minute (the API allows 100; other users share it). */
const BUDGET_PER_MIN = 60;
/** A radar picture older than this is not shown any more, even when the API is down. */
const RADAR_MAX_STALE_MS = 2 * 60_000;

export interface VbbStop { id: string; name: string; lat: number; lng: number; lines: string[] }
/** A vehicle from /radar: an approximate position worked out by HAFAS, not a GPS fix. */
export interface VbbMovement { id: string; line: string; product: string; direction: string; lat: number; lng: number; color: string | null }
/** whenMs includes the real-time delay when live is true; live false: the timetable. */
export interface VbbDeparture { route: string; headsign: string; whenMs: number; live: boolean; delayMin: number | null; stop: string }

// ---- parsing (the API is untrusted input) --------------------------------------------------------

const text = (v: unknown, max = 80) => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN);
const okId = (s: string) => /^[\w:.|-]{1,80}$/.test(s);
const okPos = (lat: number, lng: number) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
const hex = (v: unknown) => (typeof v === "string" && /^#[0-9a-f]{3,8}$/i.test(v) ? v : null);

export function parseStops(raw: unknown): VbbStop[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const o = x as Record<string, unknown>;
    if (o.type !== "stop" && o.type !== "station") return [];
    const loc = (o.location ?? {}) as Record<string, unknown>;
    const id = text(o.id), name = text(o.name, 120), lat = num(loc.latitude), lng = num(loc.longitude);
    if (!okId(id) || !name || !okPos(lat, lng)) return [];
    const lines = Array.isArray(o.lines) ? [...new Set(o.lines.map((l) => text((l as Record<string, unknown> | null)?.name, 20)).filter(Boolean))].slice(0, 16) : [];
    return [{ id, name, lat, lng, lines }];
  });
}

export function parseRadar(raw: unknown): VbbMovement[] {
  const list = (raw as { movements?: unknown } | null)?.movements;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  return list.flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const o = x as Record<string, unknown>;
    const loc = (o.location ?? {}) as Record<string, unknown>;
    const line = (o.line ?? {}) as Record<string, unknown>;
    const id = text(o.tripId), lat = num(loc.latitude), lng = num(loc.longitude), name = text(line.name, 20);
    // No trip id: no stable identity to follow between polls, so it is left out rather than guessed.
    if (!okId(id) || seen.has(id) || !name || !okPos(lat, lng)) return [];
    seen.add(id);
    return [{ id, line: name, product: text(line.product, 20), direction: text(o.direction, 120), lat, lng, color: hex((line.color as Record<string, unknown> | undefined)?.bg) }];
  });
}

export function parseDepartures(raw: unknown): VbbDeparture[] {
  const list = (raw as { departures?: unknown } | null)?.departures;
  if (!Array.isArray(list)) return [];
  return list.flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const o = x as Record<string, unknown>;
    if (o.cancelled === true) return [];
    const whenMs = Date.parse(text(o.when, 40));
    const route = text((o.line as Record<string, unknown> | undefined)?.name, 20);
    if (!Number.isFinite(whenMs) || !route) return [];
    const delay = typeof o.delay === "number" && Number.isFinite(o.delay) ? o.delay : null;
    return [{ route, headsign: text(o.direction, 120), whenMs, live: delay !== null, delayMin: delay === null ? null : Math.round(delay / 60), stop: text((o.stop as Record<string, unknown> | undefined)?.name, 120) }];
  });
}

// ---- upstream ------------------------------------------------------------------------------------

let windowAt = 0;
let used = 0;
function spend(): boolean {
  const now = Date.now();
  if (now - windowAt >= 60_000) { windowAt = now; used = 0; }
  if (used >= BUDGET_PER_MIN) return false;
  used++;
  return true;
}

/** GET a path on the VBB host, then once on the BVG mirror. 5 s each, never cached by fetch. */
async function get(path: string): Promise<unknown> {
  let last: unknown = null;
  for (const host of HOSTS) {
    if (!spend()) throw new Error("vbb: request budget used");
    try {
      const res = await fetch(`${host}${path}`, {
        redirect: "error",
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
      });
      if (res.ok) return await res.json();
      last = new Error(`vbb ${res.status}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error("vbb unavailable");
}

// ---- caches --------------------------------------------------------------------------------------

interface Entry<T> { at: number; value: T }
interface Store<T> { hit: Map<string, Entry<T>>; pending: Map<string, Promise<T | null>>; failedAt: Map<string, number> }
const store = <T,>(): Store<T> => ({ hit: new Map(), pending: new Map(), failedAt: new Map() });
const stopsStore = store<VbbStop[]>();
const radarStore = store<VbbMovement[]>();
const depStore = store<VbbDeparture[]>();

/** Tests only. */
export function _reset(): void {
  for (const s of [stopsStore, radarStore, depStore] as Store<unknown>[]) { s.hit.clear(); s.pending.clear(); s.failedAt.clear(); }
  windowAt = 0;
  used = 0;
}

/** A fresh copy, else one shared call; on failure the last copy while younger than maxStale, else null. */
function cached<T>(s: Store<T>, key: string, ttl: number, maxStale: number, load: () => Promise<T>): Promise<{ at: number; value: T } | null> {
  const fallback = () => {
    const h = s.hit.get(key);
    return h && Date.now() - h.at < maxStale ? h : null;
  };
  const h = s.hit.get(key);
  if (h && Date.now() - h.at < ttl) return Promise.resolve(h);
  if (Date.now() - (s.failedAt.get(key) ?? 0) < BACKOFF_MS) return Promise.resolve(fallback());
  let p = s.pending.get(key);
  if (!p) {
    p = load()
      .then((value) => {
        s.hit.delete(key);
        s.hit.set(key, { at: Date.now(), value });
        if (s.hit.size > 2000) s.hit.delete(s.hit.keys().next().value!);
        return value;
      })
      .catch(() => (s.failedAt.set(key, Date.now()), null))
      .finally(() => s.pending.delete(key));
    s.pending.set(key, p);
  }
  return p.then((v) => (v === null ? fallback() : (s.hit.get(key) ?? null)));
}

// ---- cells (only these go upstream, never the person's own position) ----------------------------

const STOP_LAT = 0.0045; // about 500 m
const STOP_LNG = 0.0075; // about 500 m at 52.5 N
const RADAR_LAT = 0.009; // about 1 km
const RADAR_LNG = 0.015;
const round = (x: number) => Number(x.toFixed(5));

export function stopCell(lat: number, lng: number) {
  const i = Math.round(lat / STOP_LAT), j = Math.round(lng / STOP_LNG);
  return { key: `${i}:${j}`, lat: round(i * STOP_LAT), lng: round(j * STOP_LNG) };
}

/** A box of about 3 x 3 km around the ~1 km cell of the point. */
export function radarBox(lat: number, lng: number) {
  const i = Math.round(lat / RADAR_LAT), j = Math.round(lng / RADAR_LNG);
  const cLat = i * RADAR_LAT, cLng = j * RADAR_LNG;
  return { key: `${i}:${j}`, north: round(cLat + 0.0135), south: round(cLat - 0.0135), west: round(cLng - 0.022), east: round(cLng + 0.022) };
}

// ---- queries ------------------------------------------------------------------------------------

/** The n stops nearest a point (distances from the point itself), [] when the API has none or is down. */
export async function nearestStops(lat: number, lng: number, n: number): Promise<(VbbStop & { distanceM: number })[]> {
  const c = stopCell(lat, lng);
  // 1 km around the cell centre covers 650 m around any point of the cell.
  const got = await cached(stopsStore, c.key, DAY_MS, Infinity, async () =>
    parseStops(await get(`/locations/nearby?latitude=${c.lat}&longitude=${c.lng}&results=25&distance=1000&linesOfStops=true&poi=false&pretty=false`)));
  return (got?.value ?? [])
    .map((s) => ({ ...s, distanceM: Math.round(haversineKm({ lat, lng }, s) * 1000) }))
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, Math.max(0, n));
}

/** The next departures at a stop (30 min ahead), minutes counted from now; null when unknown. */
export async function departures(stopId: string): Promise<(VbbDeparture & { minutes: number })[] | null> {
  if (!okId(stopId)) return null;
  const got = await cached(depStore, stopId, LIVE_TTL_MS, LIVE_TTL_MS * 2, async () =>
    parseDepartures(await get(`/stops/${encodeURIComponent(stopId)}/departures?duration=30&results=12&remarks=false&pretty=false`)));
  if (!got) return null;
  const now = Date.now();
  return got.value
    .map((d) => ({ ...d, minutes: Math.floor((d.whenMs - now) / 60_000) }))
    .filter((d) => d.minutes >= 0)
    .sort((a, b) => a.whenMs - b.whenMs);
}

/** Vehicles around a point (approximate positions); null when there is no picture under 2 minutes old. */
export async function radar(lat: number, lng: number): Promise<{ at: number; movements: VbbMovement[] } | null> {
  const b = radarBox(lat, lng);
  const got = await cached(radarStore, b.key, LIVE_TTL_MS, RADAR_MAX_STALE_MS, async () =>
    parseRadar(await get(`/radar?north=${b.north}&west=${b.west}&south=${b.south}&east=${b.east}&results=128&duration=0&frames=1&polylines=false&pretty=false`)));
  return got ? { at: got.at, movements: got.value } : null;
}

export interface VbbNearStop extends VbbStop { distanceM: number; departures: (VbbDeparture & { minutes: number })[] | null }

/** The stops nearest a point, the next departures at the nearest `withDeps` of them. */
export async function nearby(lat: number, lng: number, n = 6, withDeps = 2): Promise<VbbNearStop[]> {
  const stops = await nearestStops(lat, lng, n);
  const deps = await Promise.all(stops.slice(0, withDeps).map((s) => departures(s.id).catch(() => null)));
  return stops.map((s, i) => ({ ...s, departures: deps[i] ?? null }));
}

// ---- the map feed (the same shape as Erdenet's and Ulaanbaatar's /api/transit) -----------------

/** Stops near a point and the vehicles in the ~3 km box around it (approximate positions). */
export async function mapFeed(lat: number, lng: number) {
  const [stops, r] = await Promise.all([nearestStops(lat, lng, 40), radar(lat, lng)]);
  const now = Date.now();
  const routes = new Map<string, { id: string; name: string; short: string; color: string }>();
  const addRoute = (name: string, color: string | null) => { if (!routes.has(name)) routes.set(name, { id: name, name, short: name, color: color ?? "#fc4f00" }); };
  stops.forEach((s) => s.lines.forEach((l) => addRoute(l, null)));
  const vehicles = (r?.movements ?? []).map((m) => {
    addRoute(m.line, m.color);
    const ageS = Math.max(0, Math.round((now - r!.at) / 1000));
    // Approximate: no speed, no heading is claimed.
    return { id: m.id, name: m.direction || m.line, lat: m.lat, lng: m.lng, speedKph: null, heading: null, updatedAt: new Date(r!.at).toISOString(), routeId: m.line, ageS, stale: ageS > 60, routeName: m.line, routeShort: m.line, routeColor: m.color, position: "approximate" as const };
  });
  const stations = stops.map(({ id, name, lat: a, lng: b, lines }) => ({ id, name, lat: a, lng: b, routeIds: lines }));
  return { stations, paths: [], routes: [...routes.values()], vehicles, updatedAt: r ? new Date(r.at).toISOString() : null, credit: VBB_CREDIT, position: "approximate" as const };
}
