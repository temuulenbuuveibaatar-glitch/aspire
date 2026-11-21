// London: bus stops near a point and live arrival predictions per stop, from TfL's Unified API
// (https://api.tfl.gov.uk; documented, works without a key at low rates). Server only.
//
// Terms (tfl.gov.uk transport data service licence, based on the Open Government Licence 2.0): credit
// "Powered by TfL Open Data" (and "Contains OS data (c) Crown copyright and database rights 2016" for the
// stop data), at most 500 calls a minute per feed, no TfL branding, nothing that looks like an official
// TfL app. TfL publishes no vehicle positions: arrivals are predictions at a stop (timeToStation /
// expectedArrival), shown as minutes, never as a bus on the map.
//
// Being gentle: only a ~500 m cell goes upstream for stops (cached 24 h); arrivals per stop are cached
// 30 s; both shared by every visitor, one call per key at a time, at most 120 calls a minute per instance,
// 5 s timeout, the project's own User-Agent. Failure: nothing new, never an invented time.
import "server-only";
import { haversineKm, isLondon, TFL_CREDIT } from "@/lib/geo";
import { UA } from "@/lib/site";

export { isLondon, TFL_CREDIT };
/** The Ordnance Survey line TfL's licence asks for with stop data. */
export const TFL_OS_CREDIT = "Contains OS data © Crown copyright and database rights 2016";

const BASE = "https://api.tfl.gov.uk";
const DAY_MS = 24 * 3600_000;
export const ARRIVALS_TTL_MS = 30_000;
const TIMEOUT_MS = 5_000;
const BACKOFF_MS = 10_000;
const BUDGET_PER_MIN = 120;

export interface TflStop { id: string; name: string; lat: number; lng: number; lines: string[] }
export interface TflArrival { route: string; headsign: string; whenMs: number; vehicle: string }

const text = (v: unknown, max = 80) => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, max) : "");
const okId = (s: string) => /^[\w-]{1,40}$/.test(s);

/** "Trafalgar Sq / Charing Cross Stn" with stop letter C -> "Trafalgar Sq / Charing Cross Stn (C)". */
export function parseStops(raw: unknown): TflStop[] {
  const list = (raw as { stopPoints?: unknown } | null)?.stopPoints;
  if (!Array.isArray(list)) return [];
  return list.flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const o = x as Record<string, unknown>;
    const id = text(o.naptanId ?? o.id, 40), base = text(o.commonName, 100), lat = Number(o.lat), lng = Number(o.lon);
    if (!okId(id) || !base || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return [];
    const letter = text(o.stopLetter, 6).replace(/^->/, "");
    const lines = Array.isArray(o.lines) ? [...new Set(o.lines.map((l) => text((l as Record<string, unknown> | null)?.name, 12)).filter(Boolean))].slice(0, 16) : [];
    return [{ id, name: letter && /^[A-Z0-9]{1,3}$/.test(letter) ? `${base} (${letter})` : base, lat, lng, lines }];
  });
}

export function parseArrivals(raw: unknown): TflArrival[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((x) => {
      if (!x || typeof x !== "object") return [];
      const o = x as Record<string, unknown>;
      const whenMs = Date.parse(text(o.expectedArrival, 40));
      const route = text(o.lineName, 12);
      if (!Number.isFinite(whenMs) || !route) return [];
      return [{ route, headsign: text(o.destinationName, 100) || text(o.towards, 100), whenMs, vehicle: text(o.vehicleId, 20) }];
    })
    .sort((a, b) => a.whenMs - b.whenMs);
}

// ---- upstream and caches --------------------------------------------------------------------------

let windowAt = 0;
let used = 0;
async function get(path: string): Promise<unknown> {
  const now = Date.now();
  if (now - windowAt >= 60_000) { windowAt = now; used = 0; }
  if (used >= BUDGET_PER_MIN) throw new Error("tfl: request budget used");
  used++;
  const res = await fetch(`${BASE}${path}`, {
    redirect: "error",
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`tfl ${res.status}`);
  return res.json();
}

interface Entry<T> { at: number; value: T }
const stopsHit = new Map<string, Entry<TflStop[]>>();
const arrHit = new Map<string, Entry<TflArrival[]>>();
const pending = new Map<string, Promise<unknown>>();
const failedAt = new Map<string, number>();

/** Tests only. */
export function _reset(): void {
  stopsHit.clear();
  arrHit.clear();
  pending.clear();
  failedAt.clear();
  windowAt = 0;
  used = 0;
}

async function cached<T>(hits: Map<string, Entry<T>>, key: string, ttl: number, maxStale: number, load: () => Promise<T>): Promise<Entry<T> | null> {
  const fallback = () => {
    const h = hits.get(key);
    return h && Date.now() - h.at < maxStale ? h : null;
  };
  const h = hits.get(key);
  if (h && Date.now() - h.at < ttl) return h;
  if (Date.now() - (failedAt.get(key) ?? 0) < BACKOFF_MS) return fallback();
  let p = pending.get(key) as Promise<T | null> | undefined;
  if (!p) {
    p = load()
      .then((value) => {
        hits.delete(key);
        hits.set(key, { at: Date.now(), value });
        if (hits.size > 2000) hits.delete(hits.keys().next().value!);
        return value;
      })
      .catch(() => (failedAt.set(key, Date.now()), null))
      .finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return (await p) === null ? fallback() : (hits.get(key) ?? null);
}

const CELL_LAT = 0.0045; // about 500 m
const CELL_LNG = 0.0072; // about 500 m at 51.5 N
export function stopCell(lat: number, lng: number) {
  const i = Math.round(lat / CELL_LAT), j = Math.round(lng / CELL_LNG);
  return { key: `s:${i}:${j}`, lat: Number((i * CELL_LAT).toFixed(5)), lng: Number((j * CELL_LNG).toFixed(5)) };
}

/** The n bus stops nearest a point (distances from the point itself); [] when TfL has none or is down. */
export async function nearestStops(lat: number, lng: number, n: number): Promise<(TflStop & { distanceM: number })[]> {
  const c = stopCell(lat, lng);
  // 700 m around the cell centre covers 350 m around any point of the cell.
  const got = await cached(stopsHit, c.key, DAY_MS, Infinity, async () =>
    parseStops(await get(`/StopPoint?lat=${c.lat}&lon=${c.lng}&stopTypes=NaptanPublicBusCoachTram&radius=700&modes=bus`)));
  return (got?.value ?? [])
    .map((s) => ({ ...s, distanceM: Math.round(haversineKm({ lat, lng }, s) * 1000) }))
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, Math.max(0, n));
}

/** Live arrival predictions at a stop, minutes from now (gone ones dropped); null when unknown. */
export async function arrivals(stopId: string): Promise<(TflArrival & { minutes: number })[] | null> {
  if (!okId(stopId)) return null;
  const got = await cached(arrHit, `a:${stopId}`, ARRIVALS_TTL_MS, ARRIVALS_TTL_MS * 2, async () =>
    parseArrivals(await get(`/StopPoint/${encodeURIComponent(stopId)}/Arrivals`)));
  if (!got) return null;
  const now = Date.now();
  return got.value.map((a) => ({ ...a, minutes: Math.floor((a.whenMs - now) / 60_000) })).filter((a) => a.minutes >= 0);
}

export interface TflNearStop extends TflStop { distanceM: number; arrivals: (TflArrival & { minutes: number })[] | null }

/** The stops nearest a point, with live arrivals at the nearest `withArrivals` of them. */
export async function nearby(lat: number, lng: number, n = 6, withArrivals = 2): Promise<TflNearStop[]> {
  const stops = await nearestStops(lat, lng, n);
  const arr = await Promise.all(stops.slice(0, withArrivals).map((s) => arrivals(s.id).catch(() => null)));
  return stops.map((s, i) => ({ ...s, arrivals: arr[i] ?? null }));
}
