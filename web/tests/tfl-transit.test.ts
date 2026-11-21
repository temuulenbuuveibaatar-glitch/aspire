import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import stopsRaw from "./fixtures/tfl/stops.json";
import arrivalsRaw from "./fixtures/tfl/arrivals-490013767C.json";
import { isBerlinBrandenburg, isLondon } from "@/lib/geo";

// Real samples of https://api.tfl.gov.uk (2026-11-21 15:46 UTC, Trafalgar Square): /StopPoint near the
// square (first 10 stops, fields trimmed) and /StopPoint/490013767C/Arrivals.
type Mod = typeof import("@/lib/tfl-transit");
let T: Mod;
let calls: { url: string; init?: RequestInit }[];
let fail = false;
const TRAFALGAR = { lat: 51.5081, lng: -0.1281 };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-21T15:46:20Z"));
  vi.resetModules();
  T = await import("@/lib/tfl-transit");
  T._reset();
  calls = [];
  fail = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (fail) return new Response("down", { status: 503 });
      if (String(url).includes("/Arrivals")) return Response.json(arrivalsRaw);
      if (String(url).includes("/StopPoint?")) return Response.json(stopsRaw);
      return new Response("nope", { status: 404 });
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("TfL", () => {
  it("detects London only", () => {
    expect(isLondon(TRAFALGAR.lat, TRAFALGAR.lng)).toBe(true);
    expect(isLondon(52.52, 13.405)).toBe(false);
    expect(isBerlinBrandenburg(TRAFALGAR.lat, TRAFALGAR.lng)).toBe(false);
  });

  it("parses stops with their letter and lines, and arrivals in time order", () => {
    const s = T.parseStops(stopsRaw);
    expect(s).toHaveLength(10);
    expect(s[0]).toEqual({ id: "490013767C", name: "Trafalgar Sq / Charing Cross Stn (C)", lat: 51.50826, lng: -0.12734, lines: ["176", "24", "29", "N20", "N279", "N29", "N41", "N5"] });
    const a = T.parseArrivals(arrivalsRaw);
    expect(a).toHaveLength(11);
    expect(a[0]).toMatchObject({ route: "29", headsign: "Wood Green", vehicle: "LJ13FBO" });
    expect(T.parseArrivals({ nope: 1 })).toEqual([]);
    expect(T.parseStops([{}])).toEqual([]);
  });

  it("sends only a ~500 m cell for stops, keeps them a day, and arrivals 30 s", async () => {
    const n = await T.nearby(TRAFALGAR.lat, TRAFALGAR.lng, 4, 1);
    expect(n[0].id).toBe("490013767C");
    expect(n[0].arrivals?.[0]).toMatchObject({ route: "29", minutes: 0 });
    expect(n[1].arrivals).toBeNull();
    const c = T.stopCell(TRAFALGAR.lat, TRAFALGAR.lng);
    expect(calls[0].url).toContain(`lat=${c.lat}&lon=${c.lng}`);
    expect(calls[0].url).not.toContain(String(TRAFALGAR.lat));
    expect(String((calls[0].init?.headers as Record<string, string>)["User-Agent"])).toMatch(/^Aspire\/1\.0/);
    expect(calls).toHaveLength(2);
    vi.setSystemTime(new Date(Date.now() + 20_000));
    await T.nearby(TRAFALGAR.lat, TRAFALGAR.lng, 4, 1);
    expect(calls).toHaveLength(2);
    vi.setSystemTime(new Date(Date.now() + 15_000));
    await T.nearby(TRAFALGAR.lat, TRAFALGAR.lng, 4, 1);
    expect(calls).toHaveLength(3);
    expect(calls[2].url).toContain("/StopPoint/490013767C/Arrivals");
  });

  it("recounts minutes and drops buses gone; shows nothing when TfL is down", async () => {
    vi.setSystemTime(new Date("2026-11-21T15:52:00Z"));
    const a = await T.arrivals("490013767C");
    expect(a?.[0]).toMatchObject({ route: "24", minutes: 4 });
    expect(await T.arrivals("bad id!")).toBeNull();
    T._reset();
    fail = true;
    expect(await T.arrivals("490013767C")).toBeNull();
    expect(await T.nearby(TRAFALGAR.lat, TRAFALGAR.lng)).toEqual([]);
  });
});
