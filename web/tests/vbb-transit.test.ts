import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import nearbyRaw from "./fixtures/vbb/nearby.json";
import radarRaw from "./fixtures/vbb/radar.json";
import depsRaw from "./fixtures/vbb/departures-900100005.json";
import { isBerlinBrandenburg, isErdenet, isUlaanbaatar } from "@/lib/geo";

// Real samples of https://v6.vbb.transport.rest (2026-11-21 16:31 Berlin time, around Alexanderplatz):
// /locations/nearby, /radar (each movement's stopovers trimmed to one) and /stops/900100005/departures.
type Mod = typeof import("@/lib/vbb-transit");
let V: Mod;
let calls: { url: string; init?: RequestInit }[];
let fail: "none" | "vbb" | "all" = "none";

const ALEX = { lat: 52.5219, lng: 13.4132 };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-21T15:30:30Z"));
  vi.resetModules();
  V = await import("@/lib/vbb-transit");
  V._reset();
  calls = [];
  fail = "none";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, init });
      if (fail === "all" || (fail === "vbb" && u.startsWith("https://v6.vbb."))) return new Response("down", { status: 503 });
      if (u.includes("/locations/nearby")) return Response.json(nearbyRaw);
      if (u.includes("/radar")) return Response.json(radarRaw);
      if (u.includes("/departures")) return Response.json(depsRaw);
      return new Response("nope", { status: 404 });
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

describe("detection", () => {
  it("covers Berlin and Brandenburg only", () => {
    expect(isBerlinBrandenburg(52.52, 13.405)).toBe(true); // Berlin
    expect(isBerlinBrandenburg(52.39, 13.06)).toBe(true); // Potsdam
    expect(isBerlinBrandenburg(51.76, 14.33)).toBe(true); // Cottbus
    expect(isBerlinBrandenburg(53.55, 9.99)).toBe(false); // Hamburg
    expect(isBerlinBrandenburg(47.92, 106.92)).toBe(false); // Ulaanbaatar
    expect(isUlaanbaatar(52.52, 13.405) || isErdenet(52.52, 13.405)).toBe(false);
  });
});

describe("parsing", () => {
  it("reads stops with their lines", () => {
    const s = V.parseStops(nearbyRaw);
    expect(s).toHaveLength(6);
    expect(s[0]).toEqual({ id: "900100005", name: "U Alexanderplatz (Berlin) [Tram]", lat: 52.522083, lng: 13.414593, lines: ["M4", "M5", "M6"] });
    // Repeated line names (S3 four times) are listed once.
    expect(s[2].lines.filter((l) => l === "S3")).toHaveLength(1);
    expect(V.parseStops([{ type: "stop", id: "bad id!", name: "x", location: { latitude: 1, longitude: 1 } }, { type: "poi", id: "1", name: "x", location: { latitude: 1, longitude: 1 } }, null])).toEqual([]);
    expect(V.parseStops({ nope: 1 })).toEqual([]);
  });

  it("reads radar movements and leaves out any without a trip id or position", () => {
    const m = V.parseRadar(radarRaw);
    expect(m).toHaveLength(29);
    expect(m[0]).toMatchObject({ id: "1|72107|23|86|21112026", line: "U8", product: "subway", direction: "Paracelsus-Bad", lat: 52.516762, lng: 13.41774 });
    const broken = { movements: [{ ...radarRaw.movements[0], tripId: undefined }, { ...radarRaw.movements[1], location: { latitude: "x" } }, radarRaw.movements[2]] };
    expect(V.parseRadar(broken).map((x) => x.line)).toEqual(["U5"]);
  });

  it("marks a departure live only when the API gives a real-time delay", () => {
    const d = V.parseDepartures(depsRaw);
    expect(d).toHaveLength(12);
    expect(d[0]).toMatchObject({ route: "300", headsign: "Tiergarten, Philharmonie", live: true, delayMin: 3 });
    // delay null: the timetable only.
    expect(d.find((x) => x.headsign === "Hellersdorf, Riesaer Str.")).toMatchObject({ live: false, delayMin: null });
    const cancelled = { departures: [{ ...depsRaw.departures[0], cancelled: true, when: null }] };
    expect(V.parseDepartures(cancelled)).toEqual([]);
  });
});

describe("requests", () => {
  it("sends only a ~500 m cell and the project's User-Agent, and keeps stops for a day", async () => {
    const s = await V.nearestStops(ALEX.lat, ALEX.lng, 3);
    expect(s.map((x) => x.id)).toEqual(["900100005", "900100024", "900100003"]);
    expect(s[0].distanceM).toBeGreaterThan(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).not.toContain(String(ALEX.lat));
    const cell = V.stopCell(ALEX.lat, ALEX.lng);
    expect(calls[0].url).toContain(`latitude=${cell.lat}&longitude=${cell.lng}`);
    expect(String((calls[0].init?.headers as Record<string, string>)["User-Agent"])).toMatch(/^Aspire\/1\.0 \(\+https:/);
    // Another point in the same cell, hours later: no new call.
    advance(5 * 3600_000);
    await V.nearestStops(ALEX.lat + 0.0005, ALEX.lng, 3);
    expect(calls).toHaveLength(1);
    advance(20 * 3600_000);
    await V.nearestStops(ALEX.lat, ALEX.lng, 3);
    expect(calls).toHaveLength(2);
  });

  it("caps the radar box to a few km and shares it for 30 s", async () => {
    const r = await V.radar(ALEX.lat, ALEX.lng);
    expect(r?.movements).toHaveLength(29);
    const q = new URL(calls[0].url).searchParams;
    expect(Number(q.get("north")) - Number(q.get("south"))).toBeLessThanOrEqual(0.03);
    expect(Number(q.get("east")) - Number(q.get("west"))).toBeLessThanOrEqual(0.05);
    expect(q.get("duration")).toBe("0");
    expect(q.get("frames")).toBe("1");
    await V.radar(ALEX.lat + 0.001, ALEX.lng + 0.001);
    expect(calls).toHaveLength(1);
    advance(31_000);
    await V.radar(ALEX.lat, ALEX.lng);
    expect(calls).toHaveLength(2);
  });

  it("falls back to the BVG mirror when the VBB host fails", async () => {
    fail = "vbb";
    const r = await V.radar(ALEX.lat, ALEX.lng);
    expect(r?.movements.length).toBe(29);
    expect(calls.map((c) => new URL(c.url).host)).toEqual(["v6.vbb.transport.rest", "v6.bvg.transport.rest"]);
  });

  it("on failure keeps a radar picture under 2 minutes old, then shows nothing", async () => {
    await V.radar(ALEX.lat, ALEX.lng);
    fail = "all";
    advance(40_000);
    expect((await V.radar(ALEX.lat, ALEX.lng))?.movements).toHaveLength(29);
    advance(90_000);
    expect(await V.radar(ALEX.lat, ALEX.lng)).toBeNull();
  });

  it("never sends more than 60 calls a minute", async () => {
    for (let i = 0; i < 80; i++) await V.departures(`9001000${String(i).padStart(2, "0")}`);
    expect(calls.length).toBe(60);
    advance(61_000);
    await V.departures("900100099");
    expect(calls.length).toBe(61);
  });
});

describe("answers", () => {
  it("counts departure minutes from now and drops those gone", async () => {
    const d = await V.departures("900100005");
    expect(d?.[0]).toMatchObject({ route: "300", minutes: 0, live: true });
    advance(5 * 60_000);
    const later = await V.departures("900100005");
    // 16:31 and 16:32 have gone; the 30 s copy is refreshed (same sample) and recounted.
    expect(later?.[0].minutes).toBeGreaterThanOrEqual(0);
    expect(later?.some((x) => x.headsign === "Tiergarten, Philharmonie")).toBe(false);
    expect(await V.departures("bad id!")).toBeNull();
    fail = "all";
    advance(5 * 60_000);
    expect(await V.departures("900100005")).toBeNull();
  });

  it("gives the map approximate positions, never speed or heading, and the credit", async () => {
    const f = await V.mapFeed(ALEX.lat, ALEX.lng);
    expect(f.credit).toBe("VBB / BVG via transport.rest");
    expect(f.position).toBe("approximate");
    expect(f.vehicles).toHaveLength(29);
    for (const v of f.vehicles) {
      expect(v.position).toBe("approximate");
      expect(v.speedKph).toBeNull();
      expect(v.heading).toBeNull();
    }
    expect(f.stations[0]).toMatchObject({ id: "900100005", routeIds: ["M4", "M5", "M6"] });
    expect(f.routes.map((r) => r.id)).toEqual(expect.arrayContaining(["M4", "U8", "300"]));
  });

  it("shows nothing new when the API is down", async () => {
    fail = "all";
    const f = await V.mapFeed(ALEX.lat, ALEX.lng);
    expect(f).toMatchObject({ stations: [], vehicles: [], updatedAt: null });
    expect(await V.nearby(ALEX.lat, ALEX.lng)).toEqual([]);
  });

  it("gives the nearest stops with departures at the nearest two", async () => {
    const n = await V.nearby(ALEX.lat, ALEX.lng, 4, 2);
    expect(n).toHaveLength(4);
    expect(n[0].departures?.length).toBeGreaterThan(0);
    expect(n[2].departures).toBeNull();
  });
});

describe("transit card", () => {
  it("labels Berlin departures live or scheduled and London's live, with each credit", async () => {
    const { departuresFromAmbient, transitCredit } = await import("@/components/v6/TransitCard");
    const at = "2026-11-21T15:30:30Z";
    const stop = { name: "U Alexanderplatz", distanceM: 90, lines: [{ route: "M4", minutes: 2, live: true }, { route: "M6", minutes: 5, live: false }] };
    const d = departuresFromAmbient({ stops: [stop], nextBus: null, stopsSource: "vbb" }, at);
    expect(d.map((x) => x.kind)).toEqual(["live", "scheduled"]);
    expect(d[0].source).toBe("VBB / BVG via transport.rest");
    const l = departuresFromAmbient({ stops: [{ ...stop, lines: [{ route: "29", minutes: 1, live: true }] }], nextBus: null, stopsSource: "tfl" }, at);
    expect(l[0]).toMatchObject({ kind: "live", source: "Powered by TfL Open Data" });
    expect(transitCredit("u-money")).toBe("U Money");
  });
});
