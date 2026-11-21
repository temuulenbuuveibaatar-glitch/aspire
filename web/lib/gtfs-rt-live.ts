// Real GPS from open GTFS-realtime VehiclePositions feeds (lib/gtfs-rt-feeds.ts), for the map. Server only.
//
// The feeds for a place are those whose bbox holds the point. Each feed is fetched at most every 30 s,
// server side, and shared by every visitor (one call per feed at a time; 10 s rest after a failure); 8 s
// timeout, at most 12 MB, the project's own User-Agent. A fix older than 3 minutes, or with no time of its
// own, is dropped: what is left are real GPS fixes, told as "live GPS" and credited to the provider by name.
// The feed's route_id is not a line name (that is in the operator's static GTFS, not downloaded here), so
// no line is claimed. Failure: nothing (never an invented position).
import "server-only";
import { GTFS_RT_FEEDS, type GtfsRtFeed } from "@/lib/gtfs-rt-feeds";
import { readVehiclePositions, type RtVehicle } from "@/lib/gtfs-rt";
import { UA } from "@/lib/site";

export const FEED_TTL_MS = 30_000;
/** A fix older than this is not shown. */
export const MAX_FIX_AGE_S = 180;
const TIMEOUT_MS = 8_000;
const BACKOFF_MS = 10_000;
const MAX_BYTES = 12 * 1024 * 1024;
/** Feeds asked for one place at most (the most local first). */
const MAX_FEEDS = 3;
const MARGIN = 0.02;

/** The feeds whose bbox holds the point, smallest area first. */
export function feedsAt(lat: number, lng: number, feeds: GtfsRtFeed[] = GTFS_RT_FEEDS): GtfsRtFeed[] {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  const area = (f: GtfsRtFeed) => (f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1]);
  return feeds
    .filter((f) => lat >= f.bbox[0] - MARGIN && lat <= f.bbox[2] + MARGIN && lng >= f.bbox[1] - MARGIN && lng <= f.bbox[3] + MARGIN)
    .sort((a, b) => area(a) - area(b))
    .slice(0, MAX_FEEDS);
}

interface Slot { at: number; vehicles: RtVehicle[] }
const hits = new Map<string, Slot>();
const pending = new Map<string, Promise<Slot | null>>();
const failedAt = new Map<string, number>();

/** Tests only. */
export function _reset(): void {
  hits.clear();
  pending.clear();
  failedAt.clear();
}

async function load(feed: GtfsRtFeed): Promise<Slot> {
  const res = await fetch(feed.url, {
    redirect: "follow",
    headers: { "User-Agent": UA, Accept: "application/x-protobuf, application/octet-stream" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`gtfs-rt ${feed.id} ${res.status}`);
  // A redirect away from TLS is refused (res.url is the final address).
  if (res.url && !res.url.startsWith("https://")) throw new Error(`gtfs-rt ${feed.id}: left https`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error(`gtfs-rt ${feed.id}: too large`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error(`gtfs-rt ${feed.id}: too large`);
  return { at: Date.now(), vehicles: readVehiclePositions(buf).vehicles };
}

/** A feed's vehicles no older than 30 s; on failure the last copy (its fixes still age out), else null. */
export function feedNow(feed: GtfsRtFeed): Promise<Slot | null> {
  const hit = hits.get(feed.id);
  if (hit && Date.now() - hit.at < FEED_TTL_MS) return Promise.resolve(hit);
  if (Date.now() - (failedAt.get(feed.id) ?? 0) < BACKOFF_MS) return Promise.resolve(hit ?? null);
  let p = pending.get(feed.id);
  if (!p) {
    p = load(feed)
      .then((s) => (hits.set(feed.id, s), s))
      .catch((e) => {
        console.error("gtfs-rt:", e instanceof Error ? e.message : "error");
        failedAt.set(feed.id, Date.now());
        return hits.get(feed.id) ?? null;
      })
      .finally(() => pending.delete(feed.id));
    pending.set(feed.id, p);
  }
  return p;
}

export interface GpsVehicle extends RtVehicle { feed: GtfsRtFeed; ageS: number }

/**
 * Fresh GPS fixes in a box of about 3 x 3 km around a point, from every feed covering it (at most 200).
 * covered: false when no open feed covers the point at all.
 */
export async function vehiclesNear(lat: number, lng: number): Promise<{ covered: boolean; vehicles: GpsVehicle[] }> {
  const feeds = feedsAt(lat, lng);
  if (!feeds.length) return { covered: false, vehicles: [] };
  const slots = await Promise.all(feeds.map((f) => feedNow(f).catch(() => null)));
  const nowS = Date.now() / 1000;
  const dLat = 0.0135, dLng = 0.0135 / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const vehicles = feeds.flatMap((feed, i) =>
    (slots[i]?.vehicles ?? []).flatMap((v) => {
      if (v.timestamp == null) return [];
      const ageS = Math.round(nowS - v.timestamp);
      // Too old, or claiming a time well in the future (a wrong clock): not shown.
      if (ageS > MAX_FIX_AGE_S || ageS < -60) return [];
      if (Math.abs(v.lat - lat) > dLat || Math.abs(v.lng - lng) > dLng) return [];
      return [{ ...v, feed, ageS: Math.max(0, ageS) }];
    }),
  );
  return { covered: true, vehicles: vehicles.slice(0, 200) };
}

/** The map feed (the same shape as /api/transit's other cities): GPS vehicles only, no stops or paths. */
export async function mapFeed(lat: number, lng: number) {
  const { covered, vehicles } = await vehiclesNear(lat, lng);
  const now = Date.now();
  const providers = [...new Set(vehicles.map((v) => v.feed.provider))];
  const credit = (providers.length ? providers : feedsAt(lat, lng).map((f) => f.provider)).join(", ");
  return {
    stations: [],
    paths: [],
    routes: [],
    vehicles: vehicles.map((v) => ({
      id: `${v.feed.id}:${v.vehicleId}`.slice(0, 120),
      name: v.label ?? v.vehicleId,
      lat: v.lat,
      lng: v.lng,
      speedKph: v.speedKph,
      heading: v.bearing,
      updatedAt: new Date(now - v.ageS * 1000).toISOString(),
      routeId: null,
      ageS: v.ageS,
      stale: v.ageS > 60,
      routeName: null,
      routeShort: null,
      routeColor: null,
      position: "gps" as const,
      credit: v.feed.provider,
    })),
    updatedAt: vehicles.length ? new Date(now - Math.min(...vehicles.map((v) => v.ageS)) * 1000).toISOString() : null,
    credit,
    covered,
    position: "gps" as const,
  };
}
