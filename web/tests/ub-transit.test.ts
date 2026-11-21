import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import linesRaw from "./fixtures/ub/bus_lines.json";
import line0Raw from "./fixtures/ub/line-11100870-0.json";

// Trimmed real samples of https://api.u-money.mn/travel/bus_lines and bus_line_detail/11100870/0
// (2026-11-21; the stop 100000380 was marked exist_bus "Y" for the test). The other directions are
// derived from that sample so stops are shared between lines.
vi.mock("server-only", () => ({}));

type Mod = typeof import("@/lib/ub-transit");
let U: Mod;
let calls: string[];
let fail = false;

const stations = line0Raw.station_list;
const derived: Record<string, unknown> = {
  "11100870/0": line0Raw,
  "11100870/1": { station_list: [...stations].reverse().map((s, i) => ({ ...s, station_seq: i + 1, exist_bus: "N" })) },
  // Line Д:2 shares stops 100000380 and 100000153 with Д:1; a bus one stop before 100000153.
  "11100871/0": { station_list: [{ station_name: "Шинэ буудал", station_id: "900000001", latitude: 47.93, longitude: 107.03, station_seq: 1, exist_bus: "N" }, { ...stations[3], station_seq: 2, exist_bus: "Y" }, { ...stations[4], station_seq: 3, exist_bus: "N" }] },
  "11100871/1": { station_list: [] },
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-21T15:00:00Z"));
  vi.resetModules();
  U = await import("@/lib/ub-transit");
  U._reset({ gapMs: 0 });
  calls = [];
  fail = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(String(url));
      expect(init?.method).toBe("POST");
      expect(String((init?.headers as Record<string, string>)["User-Agent"])).not.toMatch(/aspire/i);
      if (fail) return new Response("down", { status: 502 });
      const u = String(url);
      if (u.endsWith("/bus_lines")) return Response.json(linesRaw);
      const m = u.match(/bus_line_detail\/(\d+)\/(\d)$/);
      return Response.json(m ? (derived[`${m[1]}/${m[2]}`] ?? { station_list: [] }) : {});
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

describe("parsing", () => {
  it("splits a line's short name from its ends", () => {
    const ls = U.parseLines(linesRaw);
    expect(ls).toContainEqual({ id: "11100870", short: "Д:1", name: "Shar khad final station-Chuluun ovoo" });
    expect(U.parseLines([{ id: "1", name: "Д:10 (-Officer station)" }])[0]).toEqual({ id: "1", short: "Д:10", name: "Officer station" });
    expect(U.parseLines([{ id: "bad id!", name: "x" }, null, "x", { id: "2" }])).toEqual([]);
    expect(U.parseLines({ nope: true })).toEqual([]);
  });

  it("reads stops in order and the stops with a bus", () => {
    const d = U.parseDetail(line0Raw, "11100870", 0, 1)!;
    expect(d.stops).toHaveLength(6);
    expect(d.stops[0]).toMatchObject({ id: "000000437", name: "ШАР ХАДНЫ ЭЦЭС", lat: 47.9345, lng: 107.00549, seq: 1 });
    expect(d.busAt).toEqual(["100000380"]);
    expect(U.parseDetail({ station_list: [{ station_id: "1", latitude: "x", longitude: 1 }] }, "1", 0, 1)).toBeNull();
    expect(U.parseDetail(null, "1", 0, 1)).toBeNull();
  });

  it("knows Ulaanbaatar's box", () => {
    expect(U.isUlaanbaatar(47.9184, 106.9177)).toBe(true);
    expect(U.isUlaanbaatar(49.0333, 104.0833)).toBe(false); // Erdenet
  });
});

describe("stops", () => {
  it("deduplicates stops by station id across lines, each knowing its lines", async () => {
    await U.crawl(5_000);
    const all = U.allStops();
    const ids = all.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(all.find((s) => s.id === "100000380")?.lineIds.sort()).toEqual(["11100870", "11100871"]);
    expect(all.find((s) => s.id === "000000437")?.lineIds).toEqual(["11100870"]);
    expect(all).toHaveLength(7);
  });

  it("finds the nearest stops with the lines serving them and the buses at or near them", async () => {
    const { stops } = await U.nearby(47.9194, 107.0233, 3);
    expect(stops[0]).toMatchObject({ id: "100000153", lines: expect.arrayContaining(["Д:1", "Д:2"]) });
    // Both lines have a bus one stop before (at Хангамж 3-р зогсоол).
    expect(stops[0].buses).toContainEqual({ line: "Д:1", lineName: "Shar khad final station-Chuluun ovoo", atStop: "Хангамж 3-р зогсоол", stopsAway: 1 });
    const at = stops.find((s) => s.id === "100000380")!;
    expect(at.buses.length).toBe(2);
    expect(at.buses.every((b) => b.stopsAway === 0)).toBe(true);
  });

  it("finds a line by what the person says", async () => {
    expect((await U.findLine("Д:1"))?.id).toBe("11100870");
    expect((await U.findLine("2"))?.id).toBe("11100871");
    expect(await U.findLine("99")).toBeNull();
  });

  it("draws buses AT stops only, and paths through the stops in order", async () => {
    const f = await U.mapFeed(47.9194, 107.0233);
    expect(f.credit).toBe("U Money");
    expect(f.vehicles.length).toBeGreaterThan(0);
    for (const v of f.vehicles) {
      expect(f.stations.some((s) => s.lat === v.lat && s.lng === v.lng)).toBe(true);
      expect(v).toMatchObject({ speedKph: null, heading: null, atStop: true });
    }
    const p = f.paths.find((x) => x.routeIds[0] === "11100870")!;
    expect(p.coords[0]).toEqual([47.9345, 107.00549]);
  });
});

describe("caching", () => {
  it("asks for the line list once a day and each line's presence at most once a minute", async () => {
    await U.nearby(47.9194, 107.0233, 2);
    const first = calls.length;
    expect(calls.filter((c) => c.endsWith("/bus_lines"))).toHaveLength(1);
    await U.nearby(47.9194, 107.0233, 2);
    expect(calls.length).toBe(first); // within 60 s: all from cache
    advance(61_000);
    await U.nearby(47.9194, 107.0233, 2);
    const again = calls.slice(first);
    expect(again.some((c) => c.endsWith("/bus_lines"))).toBe(false);
    expect(again.length).toBeGreaterThan(0);
    expect(again.every((c) => c.includes("bus_line_detail"))).toBe(true);
    // Each line direction at most once in that refresh.
    expect(new Set(again).size).toBe(again.length);
  });

  it("never fetches more than once per line direction during a crawl", async () => {
    await U.crawl(5_000);
    const detail = calls.filter((c) => c.includes("bus_line_detail"));
    expect(new Set(detail).size).toBe(detail.length);
    expect(detail).toHaveLength(4);
  });
});

describe("failure", () => {
  it("returns nothing (never an error, never an invented bus) when the source is down from the start", async () => {
    fail = true;
    expect(await U.getLines()).toEqual([]);
    expect(await U.nearby(47.9194, 107.0233)).toEqual({ stops: [], liveAt: null });
    const f = await U.mapFeed(47.9194, 107.0233);
    expect(f.vehicles).toEqual([]);
    expect(f.stations).toEqual([]);
  });

  it("keeps the cached stops when the source goes down later, and stops showing old buses", async () => {
    await U.nearby(47.9194, 107.0233, 2);
    fail = true;
    advance(61_000);
    const { stops } = await U.nearby(47.9194, 107.0233, 2);
    expect(stops.length).toBe(2);
    // Presence older than 3 minutes is dropped, never kept as if current.
    advance(3 * 60_000);
    const later = await U.nearby(47.9194, 107.0233, 2);
    expect(later.stops.length).toBe(2);
    expect(later.stops.every((s) => s.buses.length === 0)).toBe(true);
  });

  it("leaves the server alone for a while after a failure", async () => {
    fail = true;
    await U.getLines();
    const n = calls.length;
    await U.getLines();
    expect(calls.length).toBe(n);
  });
});

describe("get_next_bus in Ulaanbaatar", () => {
  it("answers from U Money with lines and buses at or near stops, credited", async () => {
    vi.stubEnv("GOOGLE_MAPS_API_KEY", "");
    const { nextBus } = await import("@/lib/tools/local");
    const { _reset } = await import("@/lib/ub-transit");
    _reset({ gapMs: 0 });
    const ctx = { now: new Date(), lang: "en" as const, timeZone: "Asia/Ulaanbaatar", actions: [], device: { memory: {}, reminders: [], location: { lat: 47.9194, lng: 107.0233 } } };
    const near = (await nextBus.run({ stop: "", route: "", to: "", bus: "" }, ctx)) as { nearStops: { stop: string; lines: string[]; busesAtOrNear: unknown[] }[]; credit: string };
    expect(near.credit).toBe("Data: U Money");
    expect(near.nearStops[0]).toMatchObject({ stop: "Хангамж 4-р зогсоол", lines: expect.arrayContaining(["Д:1", "Д:2"]) });
    const line = (await nextBus.run({ stop: "", route: "Д:1", to: "", bus: "" }, ctx)) as { line: string; directions: { busesAtOrNear: string[] }[] };
    expect(line.line).toBe("Д:1");
    expect(line.directions[0].busesAtOrNear).toEqual(["Хангамж 3-р зогсоол"]);
    vi.unstubAllEnvs();
  });
});
