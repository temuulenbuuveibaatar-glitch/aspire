// Ulaanbaatar's bus lines, stops and where buses are now, from U Money's open bus tracker
// (https://u-money.mn/bus-tracker, API at https://api.u-money.mn/travel; no key, no login). Server only.
//
// Feed facts: POST bus_lines (empty body) -> [{ id, name: "Д:1 (from-to)" }]; POST
// bus_line_detail/<id>/<0|1> -> { station_list: [{ station_id, station_name, latitude, longitude,
// station_seq, exist_bus: "Y" | "N" }] }. exist_bus "Y" says a bus of that line is at or near that
// stop now: it is NOT a GPS fix, so a bus is only ever shown AT a stop and told as "at or near <stop>".
//
// Being gentle with their server: every request goes through one queue (at most ~3 per second);
// the line list and each line's stops are cached 24 h and built lazily (a slow crawl started by the
// first visitor in Ulaanbaatar, never a burst); live presence is refreshed at most every 60 s per
// line direction, only for lines someone is looking at, and shared by everyone. 5 s timeout per call.
// Failure: what is cached is used, otherwise nothing (never an invented position).
import "server-only";
import { haversineKm, isUlaanbaatar, UB_CREDIT } from "@/lib/geo";

const BASE = "https://api.u-money.mn/travel";
/** Credit on screen and in answers ("Data: U Money"). */
export { isUlaanbaatar, UB_CREDIT };

/** A generic client name: nothing about the person or the app's users goes upstream. */
const UA = "Mozilla/5.0 (compatible; transit-client/1.0)";
const DAY_MS = 24 * 3600_000;
export const LIVE_TTL_MS = 60_000;
const TIMEOUT_MS = 5_000;
/** After a failed call the server is left alone this long. */
const BACKOFF_MS = 10_000;

export interface UbLine { id: string; short: string; name: string }
export interface UbStopOnLine { id: string; name: string; lat: number; lng: number; seq: number }
export interface UbStop { id: string; name: string; lat: number; lng: number; lineIds: string[] }
/** One direction of one line: its stops in order, and the stops where a bus is at or near now. */
export interface UbLineDir { lineId: string; dir: 0 | 1; stops: UbStopOnLine[]; busAt: string[]; at: number }
/** A bus seen at or near `stop` (stopsAway 0) or that many stops before it on the way. */
export interface UbBusNear { line: string; lineName: string; atStop: string; stopsAway: number }

// ---- parsing (the feed is untrusted input) ------------------------------------------------------

const text = (v: unknown, max = 80) => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" || typeof v === "string" ? Number(v) : NaN);
const okId = (s: string) => /^[\w-]{1,40}$/.test(s);

/** "Д:1 (Shar khad final station-Chuluun ovoo)" -> short "Д:1", name "Shar khad final station-Chuluun ovoo". */
export function parseLines(raw: unknown): UbLine[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const o = x as Record<string, unknown>;
    const id = text(o.id, 40);
    const full = text(o.name, 160);
    if (!okId(id) || !full) return [];
    const m = full.match(/^(.*?)\s*\((.*)\)\s*$/);
    const short = (m ? m[1] : full).trim().slice(0, 20) || full.slice(0, 20);
    const name = (m ? m[2] : "").replace(/^[\s-]+|[\s-]+$/g, "").trim();
    return [{ id, short, name: name || short }];
  });
}

/** One direction's stops in order and where a bus is now; null when the answer has no usable stops. */
export function parseDetail(raw: unknown, lineId: string, dir: 0 | 1, at: number): UbLineDir | null {
  const list = (raw as { station_list?: unknown } | null)?.station_list;
  if (!Array.isArray(list)) return null;
  const busAt: string[] = [];
  const stops = list
    .flatMap((x) => {
      if (!x || typeof x !== "object") return [];
      const o = x as Record<string, unknown>;
      const id = text(o.station_id, 40), lat = num(o.latitude), lng = num(o.longitude), seq = num(o.station_seq);
      if (!okId(id) || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return [];
      if (o.exist_bus === "Y") busAt.push(id);
      return [{ id, name: text(o.station_name) || id, lat, lng, seq: Number.isFinite(seq) ? seq : 0 }];
    })
    .sort((a, b) => a.seq - b.seq);
  return stops.length ? { lineId, dir, stops, busAt: [...new Set(busAt)], at } : null;
}

// ---- the request queue ----------------------------------------------------------------------------

let gapMs = 350;
let nextSlot = 0;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** POST <path> through the queue (one call every gapMs at most), 5 s limit, never cached by fetch. */
async function post(path: string): Promise<unknown> {
  const now = Date.now();
  const wait = Math.max(0, nextSlot - now);
  nextSlot = Math.max(now, nextSlot) + gapMs;
  if (wait) await sleep(wait);
  const res = await fetch(`${BASE}/${path}`, {
    method: "POST",
    redirect: "error",
    headers: { "User-Agent": UA, Accept: "application/json", "Content-Type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`u-money ${path} ${res.status}`);
  return res.json();
}

// ---- caches --------------------------------------------------------------------------------------

let lines: { at: number; value: UbLine[] } | null = null;
let linesFailedAt = 0;
let linesPending: Promise<UbLine[]> | null = null;
const details = new Map<string, UbLineDir>();
const detailPending = new Map<string, Promise<UbLineDir | null>>();
const detailFailedAt = new Map<string, number>();
let crawler: Promise<void> | null = null;

/** Tests only: empty every cache and set the queue gap. */
export function _reset(opts: { gapMs?: number } = {}): void {
  lines = null;
  linesFailedAt = 0;
  linesPending = null;
  details.clear();
  detailPending.clear();
  detailFailedAt.clear();
  crawler = null;
  nextSlot = 0;
  gapMs = opts.gapMs ?? 350;
}

/** Every line (24 h); the last list on failure, [] when there never was one. */
export function getLines(): Promise<UbLine[]> {
  if (lines && Date.now() - lines.at < DAY_MS) return Promise.resolve(lines.value);
  if (Date.now() - linesFailedAt < BACKOFF_MS) return Promise.resolve(lines?.value ?? []);
  linesPending ??= post("bus_lines")
    .then((raw) => {
      const value = parseLines(raw);
      if (!value.length) throw new Error("u-money: no lines");
      lines = { at: Date.now(), value };
      return value;
    })
    .catch(() => ((linesFailedAt = Date.now()), lines?.value ?? []))
    .finally(() => (linesPending = null));
  return linesPending;
}

const key = (lineId: string, dir: 0 | 1) => `${lineId}/${dir}`;

/**
 * One direction of a line, no older than maxAgeMs (stops 24 h; pass LIVE_TTL_MS for live presence).
 * On failure the cached copy (however old), else null.
 */
export function lineDir(lineId: string, dir: 0 | 1, maxAgeMs = DAY_MS): Promise<UbLineDir | null> {
  const k = key(lineId, dir);
  const hit = details.get(k);
  if (hit && Date.now() - hit.at < maxAgeMs) return Promise.resolve(hit);
  if (Date.now() - (detailFailedAt.get(k) ?? 0) < BACKOFF_MS) return Promise.resolve(hit ?? null);
  let p = detailPending.get(k);
  if (!p) {
    p = post(`bus_line_detail/${encodeURIComponent(lineId)}/${dir}`)
      .then((raw) => {
        const d = parseDetail(raw, lineId, dir, Date.now());
        if (!d) throw new Error("u-money: no stops");
        details.set(k, d);
        return d;
      })
      .catch(() => (detailFailedAt.set(k, Date.now()), details.get(k) ?? null))
      .finally(() => detailPending.delete(k));
    detailPending.set(k, p);
  }
  return p;
}

/** How many line directions are known (for "still learning the network" notes). */
export const known = () => ({ dirs: details.size, lines: lines?.value.length ?? 0 });

/**
 * The slow crawl: every line direction whose stops are not cached, one at a time through the queue.
 * One crawler at a time; it stops at the first failure (the next visitor starts it again).
 * Waits at most budgetMs for it, and leaves it running.
 */
export async function crawl(budgetMs: number): Promise<void> {
  crawler ??= (async () => {
    for (const l of await getLines()) {
      for (const dir of [0, 1] as const) {
        const hit = details.get(key(l.id, dir));
        if (hit && Date.now() - hit.at < DAY_MS) continue;
        if (!(await lineDir(l.id, dir))) return;
      }
    }
  })()
    .catch(() => undefined)
    .finally(() => (crawler = null));
  const c = crawler;
  await Promise.race([c, sleep(Math.max(0, budgetMs))]);
}

/** Every known stop once (deduplicated by station id), each knowing which lines serve it. */
export function allStops(): UbStop[] {
  const by = new Map<string, UbStop>();
  for (const d of details.values()) {
    for (const s of d.stops) {
      const cur = by.get(s.id);
      if (!cur) by.set(s.id, { id: s.id, name: s.name, lat: s.lat, lng: s.lng, lineIds: [d.lineId] });
      else if (!cur.lineIds.includes(d.lineId)) cur.lineIds.push(d.lineId);
    }
  }
  return [...by.values()];
}

// ---- queries ------------------------------------------------------------------------------------

/** The n known stops nearest a point (giving the crawl up to budgetMs to learn more first). */
export async function nearestStops(lat: number, lng: number, n: number, budgetMs = 1500): Promise<(UbStop & { distanceM: number })[]> {
  await crawl(budgetMs);
  return allStops()
    .map((s) => ({ ...s, distanceM: Math.round(haversineKm({ lat, lng }, s) * 1000) }))
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, Math.max(0, n));
}

/** The line directions passing these stops, nearest stop first, at most `max` of them. */
function dirsServing(stops: { id: string }[], max: number): UbLineDir[] {
  const out: UbLineDir[] = [];
  for (const s of stops) {
    for (const d of details.values()) {
      if (out.length >= max) return out;
      if (!out.includes(d) && d.stops.some((x) => x.id === s.id)) out.push(d);
    }
  }
  return out;
}

/** Live presence for these line directions (each refreshed at most every 60 s); failures keep the last copy. */
async function refresh(dirs: UbLineDir[]): Promise<UbLineDir[]> {
  const got = await Promise.all(dirs.map((d) => lineDir(d.lineId, d.dir, LIVE_TTL_MS)));
  return got.filter((d): d is UbLineDir => !!d && Date.now() - d.at < 3 * LIVE_TTL_MS);
}

/** Buses of every line serving `stop` that are at it or up to 3 stops before it, closest first. */
export function busesApproaching(stopId: string, dirs: UbLineDir[], byId: Map<string, UbLine>): UbBusNear[] {
  const out: UbBusNear[] = [];
  for (const d of dirs) {
    const i = d.stops.findIndex((s) => s.id === stopId);
    if (i < 0) continue;
    for (let k = 0; k <= 3 && i - k >= 0; k++) {
      const s = d.stops[i - k];
      if (d.busAt.includes(s.id)) {
        const l = byId.get(d.lineId);
        out.push({ line: l?.short ?? d.lineId, lineName: l?.name ?? "", atStop: s.name, stopsAway: k });
        break;
      }
    }
  }
  return out.sort((a, b) => a.stopsAway - b.stopsAway);
}

export interface UbNearStop extends UbStop { distanceM: number; lines: string[]; buses: UbBusNear[] }

/**
 * The stops nearest a point, the lines serving each and the buses at or near each now.
 * Live presence is asked only for the lines of these stops (at most `maxDirs` line directions).
 */
export async function nearby(lat: number, lng: number, n = 6, maxDirs = 8): Promise<{ stops: UbNearStop[]; liveAt: number | null }> {
  const stops = await nearestStops(lat, lng, n);
  if (!stops.length) return { stops: [], liveAt: null };
  const ls = await getLines();
  const byId = new Map(ls.map((l) => [l.id, l]));
  const live = await refresh(dirsServing(stops, maxDirs));
  return {
    stops: stops.map((s) => ({
      ...s,
      lines: s.lineIds.map((id) => byId.get(id)?.short ?? id),
      buses: busesApproaching(s.id, live, byId),
    })),
    liveAt: live.length ? Math.min(...live.map((d) => d.at)) : null,
  };
}

const norm = (s: string) => s.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "");

/** A line by what the person said: "Д:1", "Д1", "1" (exact short first, then the number alone). */
export async function findLine(query: string): Promise<UbLine | null> {
  const q = norm(query);
  if (!q) return null;
  const ls = await getLines();
  return ls.find((l) => norm(l.short) === q) ?? ls.find((l) => (l.short.match(/\d+\w*/)?.[0] ?? "").toLowerCase() === q) ?? null;
}

/** Both directions of a line with live presence: its stops in order and the stops a bus is at or near. */
export async function lineNow(lineId: string): Promise<{ line: UbLine | null; dirs: UbLineDir[] }> {
  const ls = await getLines();
  const got = await Promise.all([lineDir(lineId, 0, LIVE_TTL_MS), lineDir(lineId, 1, LIVE_TTL_MS)]);
  return { line: ls.find((l) => l.id === lineId) ?? null, dirs: got.filter((d): d is UbLineDir => !!d) };
}

// ---- the map feed (the same shape as Erdenet's /api/transit) ------------------------------------

const COLOR = "#7fe3ff";

/**
 * Stops near a point, the paths of the lines serving the nearest ones (drawn by joining their stops
 * in order: they follow the stops, not the streets), and a marker AT each stop where a bus is now.
 */
export async function mapFeed(lat: number, lng: number) {
  const stops = await nearestStops(lat, lng, 40);
  const ls = await getLines();
  const byId = new Map(ls.map((l) => [l.id, l]));
  const live = await refresh(dirsServing(stops.slice(0, 6), 8));
  const routes = [...new Set(stops.flatMap((s) => s.lineIds))].map((id) => {
    const l = byId.get(id);
    return { id, name: l?.name ?? id, short: l?.short ?? id, color: COLOR };
  });
  const paths = live.map((d) => ({ name: byId.get(d.lineId)?.short ?? d.lineId, routeIds: [d.lineId], color: COLOR, coords: d.stops.map((s) => [s.lat, s.lng] as [number, number]) }));
  const now = Date.now();
  const vehicles = live.flatMap((d) =>
    d.stops
      .filter((s) => d.busAt.includes(s.id))
      .map((s) => {
        const l = byId.get(d.lineId);
        const ageS = Math.max(0, Math.round((now - d.at) / 1000));
        // Not a GPS fix: the stop's own position, no speed, no heading.
        return { id: `${d.lineId}-${d.dir}-${s.id}`, name: s.name, lat: s.lat, lng: s.lng, speedKph: null, heading: null, updatedAt: new Date(d.at).toISOString(), routeId: d.lineId, ageS, stale: ageS > 2 * LIVE_TTL_MS / 1000, routeName: l?.name ?? null, routeShort: l?.short ?? null, routeColor: COLOR, atStop: true as const };
      }),
  );
  const stations = stops.map(({ id, name, lat: a, lng: b, lineIds }) => ({ id, name, lat: a, lng: b, routeIds: lineIds }));
  const updatedAt = live.length ? new Date(Math.min(...live.map((d) => d.at))).toISOString() : null;
  return { stations, paths, routes, vehicles, updatedAt, credit: UB_CREDIT };
}
