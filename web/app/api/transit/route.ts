import { requireUser, signedOut } from "@/lib/auth";
import { arrivals, getStatic, liveVehicles } from "@/lib/erdenet-transit";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";
import { isUlaanbaatar, mapFeed } from "@/lib/ub-transit";
import { isBerlinBrandenburg, mapFeed as vbbMapFeed, VBB_CREDIT } from "@/lib/vbb-transit";
import { mapFeed as gpsMapFeed } from "@/lib/gtfs-rt-live";

// GET /api/transit         -> Erdenet's live network: { vehicles, stations, paths, routes, updatedAt }
// GET /api/transit?live=1  -> { vehicles, updatedAt } only (the client polls this every 10 s once it has the network)
// GET /api/transit?stop=<station id> -> { arrivals } (minutes estimated from live positions, stale buses left out)
// Each vehicle also carries ageS (seconds since its position), stale (ageS > 60) and routeName/routeShort/routeColor
// (null when no route matched). Feed down: 503 { error: "unavailable" }, never an empty list that looks like "no buses".
// Data: Orkhon ТКХДТ open feed, cached server-side (static 6 h, vehicles 10 s), so upstream sees at most one
// call per 10 s per instance whatever the client traffic. The per-IP limit is generous because Mongolian
// carriers put many people behind one CGNAT address; the per-user limit is the real guard.
// GET /api/transit?city=ub&lat=&lng= -> Ulaanbaatar (U Money's open tracker, lib/ub-transit): the same shape,
// for the stops near that point; each vehicle is AT a stop (atStop: true), never a GPS fix. Source down:
// whatever is cached, possibly empty lists (never an error page, never an invented position). credit: "U Money".
// GET /api/transit?city=vbb&lat=&lng= -> Berlin and Brandenburg (transport.rest, lib/vbb-transit): the same shape;
// each vehicle carries position: "approximate" (HAFAS works it out from the timetable and delays: never GPS).
// Source down: empty lists (the client keeps what it drew). credit: "VBB / BVG via transport.rest".
// GET /api/transit?city=gtfs&lat=&lng= -> real GPS from open GTFS-realtime feeds covering that point
// (lib/gtfs-rt-live): vehicles only, each with position: "gps" and its provider as credit; covered: false
// when no open feed covers the point. Fixes older than 3 minutes are dropped.

export async function GET(req: Request) {
  const limited = rateLimit(req, "transit", 240);
  if (limited) return limited;
  const user = await requireUser();
  if (!user) return signedOut();
  const perUser = rateLimitKey(`transit:${user.id}`, 20);
  if (perUser) return perUser;

  const url = new URL(req.url);
  const headers = { "Cache-Control": "private, max-age=10" };
  const stop = url.searchParams.get("stop");

  if (url.searchParams.get("city") === "ub") {
    const lat = Number(url.searchParams.get("lat")), lng = Number(url.searchParams.get("lng"));
    if (!isUlaanbaatar(lat, lng)) return Response.json({ error: "bad_position" }, { status: 400 });
    try {
      return Response.json(await mapFeed(lat, lng), { headers: { "Cache-Control": "private, max-age=30" } });
    } catch (e) {
      console.error("transit ub:", e instanceof Error ? e.message : "error");
      return Response.json({ stations: [], paths: [], routes: [], vehicles: [], updatedAt: null, credit: "U Money" }, { headers });
    }
  }

  if (url.searchParams.get("city") === "vbb") {
    const lat = Number(url.searchParams.get("lat")), lng = Number(url.searchParams.get("lng"));
    if (!isBerlinBrandenburg(lat, lng)) return Response.json({ error: "bad_position" }, { status: 400 });
    try {
      return Response.json(await vbbMapFeed(lat, lng), { headers: { "Cache-Control": "private, max-age=30" } });
    } catch (e) {
      console.error("transit vbb:", e instanceof Error ? e.message : "error");
      return Response.json({ stations: [], paths: [], routes: [], vehicles: [], updatedAt: null, credit: VBB_CREDIT, position: "approximate" }, { headers });
    }
  }

  if (url.searchParams.get("city") === "gtfs") {
    const lat = Number(url.searchParams.get("lat")), lng = Number(url.searchParams.get("lng"));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return Response.json({ error: "bad_position" }, { status: 400 });
    try {
      return Response.json(await gpsMapFeed(lat, lng), { headers: { "Cache-Control": "private, max-age=30" } });
    } catch (e) {
      console.error("transit gtfs:", e instanceof Error ? e.message : "error");
      return Response.json({ stations: [], paths: [], routes: [], vehicles: [], updatedAt: null, credit: "", covered: true, position: "gps" }, { headers });
    }
  }

  try {
    if (stop !== null) {
      if (!/^[\w-]{1,40}$/.test(stop)) return Response.json({ error: "bad_stop" }, { status: 400 });
      return Response.json({ arrivals: await arrivals(stop) }, { headers });
    }
    const vehicles = await liveVehicles();
    const updatedAt = vehicles.reduce<string | null>((max, v) => (!max || v.updatedAt > max ? v.updatedAt : max), null);
    if (url.searchParams.get("live") === "1") return Response.json({ vehicles, updatedAt }, { headers });
    const st = await getStatic();
    return Response.json({ vehicles, stations: st.stations, paths: st.paths, routes: st.routes, updatedAt }, { headers });
  } catch (e) {
    console.error("transit:", e instanceof Error ? e.message : "error");
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
}
