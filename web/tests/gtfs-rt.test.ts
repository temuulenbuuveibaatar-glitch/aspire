import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readVehiclePositions } from "@/lib/gtfs-rt";
import { GTFS_RT_FEEDS, type GtfsRtFeed } from "@/lib/gtfs-rt-feeds";

// Recorded binaries (2026-11-21 15:42 UTC): HSL Helsinki's VehiclePositions, and Toei Bus via ODPT, which
// at that hour (00:42 in Tokyo, no buses running) answered with a header and no entities.
const fixture = (name: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/gtfs-rt/${name}`, import.meta.url))));
const HSL = fixture("hsl-vehicle-positions.pb");
const TOEI = fixture("toei-vehicle-positions.pb");

// ---- a tiny protobuf writer, for edge cases the recorded feeds do not show ----
const varint = (n: number) => {
  const out: number[] = [];
  while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
  out.push(n);
  return out;
};
const key = (field: number, wire: number) => varint(field * 8 + wire);
const str = (field: number, s: string) => { const b = [...new TextEncoder().encode(s)]; return [...key(field, 2), ...varint(b.length), ...b]; };
const msg = (field: number, body: number[]) => [...key(field, 2), ...varint(body.length), ...body];
const f32 = (field: number, v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); return [...key(field, 5), ...b]; };
const u64 = (field: number, v: number) => [...key(field, 0), ...varint(v)];
const f64 = (field: number, v: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); return [...key(field, 1), ...b]; };

const vehicleEntity = (id: string, o: { lat?: number; lng?: number; ts?: number; deleted?: boolean; extra?: number[] }) =>
  msg(2, [
    ...str(1, id),
    ...(o.deleted ? u64(2, 1) : []),
    ...msg(4, [
      ...msg(1, [...str(1, `trip-${id}`), ...str(5, "R7")]),
      ...msg(2, [...f32(1, o.lat ?? 60.17), ...f32(2, o.lng ?? 24.94), ...f32(3, 90), ...f64(4, 1234.5), ...f32(5, 10)]),
      ...(o.ts ? u64(5, o.ts) : []),
      ...msg(8, [...str(1, `veh-${id}`), ...str(2, `L${id}`), ...str(3, "ABC-123")]),
      ...(o.extra ?? []),
    ]),
  ]);

describe("readVehiclePositions", () => {
  it("reads a recorded feed", () => {
    const f = readVehiclePositions(HSL);
    expect(f.timestamp).toBeGreaterThan(1_795_000_000);
    expect(f.vehicles.length).toBeGreaterThan(100);
    for (const v of f.vehicles.slice(0, 50)) {
      expect(v.lat).toBeGreaterThan(59.5);
      expect(v.lat).toBeLessThan(61);
      expect(v.lng).toBeGreaterThan(23);
      expect(v.lng).toBeLessThan(26);
      expect(v.vehicleId).not.toBe("");
    }
    // Every recorded fix carries its own time, within minutes of the feed's.
    const timed = f.vehicles.filter((v) => v.timestamp != null);
    expect(timed.length).toBe(f.vehicles.length);
    expect(Math.abs(timed[0].timestamp! - f.timestamp!)).toBeLessThan(3600);
  });

  it("reads an empty recorded feed (header only)", () => {
    const f = readVehiclePositions(TOEI);
    expect(f.vehicles).toEqual([]);
    expect(f.timestamp).toBeGreaterThan(1_795_000_000);
  });

  it("reads every field it needs and skips the rest", () => {
    const buf = new Uint8Array([
      ...msg(1, [...str(1, "2.0"), ...u64(3, 1_795_275_000)]),
      ...vehicleEntity("1", { ts: 1_795_274_990, extra: [...u64(3, 7), ...str(7, "stop-9"), ...u64(9, 2)] }),
    ]);
    const f = readVehiclePositions(buf);
    expect(f.timestamp).toBe(1_795_275_000);
    expect(f.vehicles).toHaveLength(1);
    const v = f.vehicles[0];
    expect(v).toMatchObject({ entityId: "1", vehicleId: "veh-1", label: "L1", routeId: "R7", tripId: "trip-1", bearing: 90, timestamp: 1_795_274_990 });
    expect(v.lat).toBeCloseTo(60.17, 4);
    expect(v.lng).toBeCloseTo(24.94, 4);
    expect(v.speedKph).toBeCloseTo(36, 3);
  });

  it("leaves out deleted entities and vehicles with no fix; keeps an unknown time as unknown", () => {
    const buf = new Uint8Array([
      ...vehicleEntity("a", { deleted: true, ts: 1 }),
      ...vehicleEntity("b", { lat: 0, lng: 0, ts: 1_795_275_000 }),
      ...vehicleEntity("c", {}),
      ...msg(2, [...str(1, "alert-only"), ...msg(5, str(1, "x"))]),
    ]);
    const f = readVehiclePositions(buf);
    expect(f.vehicles.map((v) => v.entityId)).toEqual(["c"]);
    expect(f.vehicles[0].timestamp).toBeNull();
  });

  it("throws on a truncated or malformed message", () => {
    const good = new Uint8Array(vehicleEntity("1", { ts: 5 }));
    expect(() => readVehiclePositions(good.subarray(0, good.length - 3))).toThrow();
    expect(() => readVehiclePositions(new Uint8Array([0x0b]))).toThrow(); // wire type 3 (group)
  });
});

describe("feed list", () => {
  it("holds only https feeds with a stated licence, and Toei Bus", () => {
    expect(GTFS_RT_FEEDS.length).toBeGreaterThan(100);
    for (const f of GTFS_RT_FEEDS) {
      expect(f.url.startsWith("https://")).toBe(true);
      expect(f.licence).toMatch(/^https?:\/\//);
      expect(f.bbox[0]).toBeLessThanOrEqual(f.bbox[2]);
      expect(f.bbox[1]).toBeLessThanOrEqual(f.bbox[3]);
    }
    // Feeds that project positions between fixes are not GPS: none is listed.
    expect(GTFS_RT_FEEDS.some((f) => f.url.includes("busone.app"))).toBe(false);
    expect(GTFS_RT_FEEDS.find((f) => f.id === "odpt-toei-bus")).toMatchObject({ provider: "Toei Bus via ODPT", url: "https://api-public.odpt.org/api/v4/gtfs/realtime/ToeiBus" });
  });
});

// ---- the live module ----
type Live = typeof import("@/lib/gtfs-rt-live");
let L: Live;
let calls: string[];
let fail = false;
const HELSINKI = { lat: 60.1699, lng: 24.9384 };
const HSL_TS = readVehiclePositions(HSL).timestamp!;

describe("live GPS", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(HSL_TS * 1000 + 5_000));
    vi.resetModules();
    L = await import("@/lib/gtfs-rt-live");
    L._reset();
    calls = [];
    fail = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(String(url));
        if (fail) return new Response("down", { status: 503 });
        if (String(url).includes("realtime.hsl.fi")) return new Response(HSL, { headers: { "Content-Type": "application/x-protobuf" } });
        if (String(url).includes("odpt.org")) return new Response(TOEI);
        return new Response(new Uint8Array(0));
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("picks feeds by point in bbox, most local first", () => {
    const toy: GtfsRtFeed[] = [
      { id: "wide", provider: "W", url: "https://w", bbox: [59, 23, 61, 26], licence: "https://l" },
      { id: "city", provider: "C", url: "https://c", bbox: [60.1, 24.8, 60.3, 25.1], licence: "https://l" },
      { id: "far", provider: "F", url: "https://f", bbox: [10, 10, 11, 11], licence: "https://l" },
    ];
    expect(L.feedsAt(HELSINKI.lat, HELSINKI.lng, toy).map((f) => f.id)).toEqual(["city", "wide"]);
    expect(L.feedsAt(HELSINKI.lat, HELSINKI.lng).map((f) => f.provider)).toContain("Helsingin seudun liikenne");
    expect(L.feedsAt(35.68, 139.76).map((f) => f.id)).toContain("odpt-toei-bus");
    expect(L.feedsAt(-89, 0)).toEqual([]);
  });

  it("labels fixes as GPS, credits the provider, and shares each feed for 30 s", async () => {
    const f = await L.mapFeed(HELSINKI.lat, HELSINKI.lng);
    expect(f.covered).toBe(true);
    expect(f.position).toBe("gps");
    expect(f.vehicles.length).toBeGreaterThan(0);
    for (const v of f.vehicles) {
      expect(v.position).toBe("gps");
      expect(v.credit).toBe("Helsingin seudun liikenne");
      expect(v.ageS).toBeLessThanOrEqual(L.MAX_FIX_AGE_S);
      // route_id is not a line name: no line is claimed.
      expect(v.routeId).toBeNull();
      expect(Math.abs(v.lat - HELSINKI.lat)).toBeLessThanOrEqual(0.0135);
    }
    expect(f.credit).toContain("Helsingin seudun liikenne");
    const hslCalls = calls.filter((u) => u.includes("hsl.fi")).length;
    expect(hslCalls).toBe(1);
    vi.setSystemTime(new Date(Date.now() + 20_000));
    await L.mapFeed(HELSINKI.lat + 0.001, HELSINKI.lng);
    expect(calls.filter((u) => u.includes("hsl.fi")).length).toBe(1);
    vi.setSystemTime(new Date(Date.now() + 11_000));
    await L.mapFeed(HELSINKI.lat, HELSINKI.lng);
    expect(calls.filter((u) => u.includes("hsl.fi")).length).toBe(2);
  });

  it("drops fixes older than 3 minutes", async () => {
    vi.setSystemTime(new Date(HSL_TS * 1000 + 10 * 60_000));
    const f = await L.mapFeed(HELSINKI.lat, HELSINKI.lng);
    expect(f.vehicles).toEqual([]);
    expect(f.covered).toBe(true);
  });

  it("says so where no open feed covers the place, and asks nobody", async () => {
    const f = await L.mapFeed(47.92, 106.92);
    expect(f).toMatchObject({ covered: false, vehicles: [] });
    expect(calls).toEqual([]);
  });

  it("shows nothing when a feed is down", async () => {
    fail = true;
    const f = await L.mapFeed(HELSINKI.lat, HELSINKI.lng);
    expect(f.vehicles).toEqual([]);
  });

  it("reads Toei's empty night feed as no vehicles", async () => {
    const f = await L.mapFeed(35.68, 139.76);
    expect(f.covered).toBe(true);
    expect(f.vehicles).toEqual([]);
    expect(calls.some((u) => u.includes("odpt.org/api/v4/gtfs/realtime/ToeiBus"))).toBe(true);
  });
});
