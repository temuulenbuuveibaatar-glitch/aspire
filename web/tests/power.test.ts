import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  alpha3,
  energyChartsUrl,
  eiaUrl,
  nsoNewest,
  parseOwidCsv,
  pickEcLoad,
  pickEiaHour,
  powerFor,
  resetPowerCache,
  setNsoSpacingForTests,
  usAreaFor,
} from "@/lib/power";

// Every fixture is a trimmed copy of a real response recorded on 21 Nov 2026 around 13:36 UTC.
const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/power/${name}`, import.meta.url)), "utf8");
const json = (name: string) => JSON.parse(fixture(name));
const NOW = new Date("2026-11-21T13:36:00Z");

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** Routes each request to its recorded fixture; `override` replaces a route for one test. */
function stubFeeds(override: Partial<Record<"owid" | "nso" | "eia" | "ec", Handler>> = {}) {
  const calls: Array<{ url: string; init?: RequestInit; at: number }> = [];
  const routes: Record<"owid" | "nso" | "eia" | "ec", Handler> = {
    owid: (url) => new Response(fixture(url.includes("demand_per_capita") ? "owid-percap.csv" : "owid-demand.csv"), { headers: { "content-type": "text/csv" } }),
    nso: (url) => Response.json(json(url.includes("DT_NSO_1100_009V1") ? "nso-annual.json" : "nso-monthly.json")),
    eia: () => Response.json(json("eia-demand.json")),
    ec: (url) => (url.includes("country=de") ? Response.json(json("energy-charts-de.json")) : new Response("not recorded", { status: 404 })),
    ...override,
  };
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init, at: Date.now() });
    if (url.startsWith("https://ourworldindata.org/")) return routes.owid(url, init);
    if (url.startsWith("https://data.1212.mn/")) return routes.nso(url, init);
    if (url.startsWith("https://www.eia.gov/")) return routes.eia(url, init);
    if (url.startsWith("https://api.energy-charts.info/")) return routes.ec(url, init);
    throw new Error(`unexpected request ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

beforeEach(() => {
  resetPowerCache();
  setNsoSpacingForTests(0);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setNsoSpacingForTests(1_100);
});

describe("Our World in Data, yearly national", () => {
  it("reads the real data year from original_year when a row carries an older value", () => {
    const rows = parseOwidCsv(fixture("owid-demand.csv"), "total_demand__twh");
    expect(rows.get("PAN")).toEqual({ value: 13.29, year: "2024" });
    expect(rows.get("MNG")).toEqual({ value: 12.41, year: "2025" });
    expect(rows.get("OWID_KOS")).toEqual({ value: 7.4, year: "2025" });
    expect(() => parseOwidCsv("entity,code,year\nX,XXX,2025", "total_demand__twh")).toThrow();
  });

  it("maps ISO alpha-2 to OWID codes, Kosovo included", () => {
    expect(alpha3("mn")).toBe("MNG");
    expect(alpha3("XK")).toBe("OWID_KOS");
    expect(alpha3("ZZ")).toBeNull();
  });

  it("a country with no live feed gets its whole-country yearly figure, never a city figure", async () => {
    const calls = stubFeeds();
    const r = await powerFor({ country: "JP", city: "Tokyo" }, NOW);
    expect(r).toMatchObject({
      value: 1029.86,
      unit: "TWh",
      scope: "yearly-national",
      measure: "use",
      area: "Japan, whole country",
      country: "JP",
      forCity: "Tokyo",
      period: "2025",
      timestamp: null,
      ageMinutes: null,
      calculatedAverageMw: Math.round((1029.86 * 1_000_000) / 8760),
      licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
    });
    expect(r!.attribution).toMatch(/Our World in Data.*CC BY 4\.0/);
    expect(r!.note).toMatch(/not a figure for Tokyo/);
    expect(r!.also).toHaveLength(1);
    expect(r!.also[0]).toMatchObject({ value: 8366, unit: "kWh per person", scope: "yearly-national", period: "2025" });
    // Japan has no live source in this set, so only the two OWID files are asked for.
    expect(calls.every((c) => c.url.startsWith("https://ourworldindata.org/"))).toBe(true);
  });

  it("prints the carried-forward year for Panama", async () => {
    stubFeeds();
    const r = await powerFor({ country: "PA", city: "Panama City" }, NOW);
    expect(r).toMatchObject({ value: 13.29, period: "2024" });
    expect(r!.also[0]).toMatchObject({ unit: "kWh per person", period: "2024" });
  });

  it("caches the files: a second question does not fetch again", async () => {
    const calls = stubFeeds();
    await powerFor({ country: "JP" }, NOW);
    const n = calls.length;
    await powerFor({ country: "FR" }, NOW).catch(() => null);
    expect(calls.filter((c) => c.url.startsWith("https://ourworldindata.org/"))).toHaveLength(n);
  });

  it("returns null for an unknown country and for a country with no row", async () => {
    stubFeeds();
    expect(await powerFor({ country: null }, NOW)).toBeNull();
    expect(await powerFor({ country: "HK", city: "Hong Kong" }, NOW)).toBeNull();
  });

  it("a failed OWID fetch is quiet: null, not an error", async () => {
    stubFeeds({ owid: () => new Response("down", { status: 503 }) });
    expect(await powerFor({ country: "JP" }, NOW)).toBeNull();
  });
});

describe("Mongolia, National Statistics Office", () => {
  it("reads the newest year's consumption and the newest month's production from json-stat2", () => {
    expect(nsoNewest(json("nso-annual.json"), "Үзүүлэлтүүд", /^\s*Consumption\s*$/i, "Он", /^\d{4}$/)).toEqual({ value: 10222.02, period: "2025" });
    expect(nsoNewest(json("nso-monthly.json"), "Гол нэр төрлийн бүтээгдэхүүн", /^\s*Electricity\s*\/mln\.kW\.h\/\s*$/i, "Сар", /^\d{4}-\d{2}$/)).toEqual({ value: 808.1, period: "2026-10" });
    // A table whose row is not consumption gives nothing rather than a wrong number.
    expect(nsoNewest(json("nso-annual.json"), "Үзүүлэлтүүд", /^Imports$/i, "Он", /^\d{4}$/)).toBeNull();
  });

  it("Erdenet gets Mongolia's yearly consumption, with monthly production kept as a separate reading", async () => {
    stubFeeds();
    const r = await powerFor({ country: "MN", city: "Erdenet", lat: 49.03, lng: 104.08 }, NOW);
    expect(r).toMatchObject({
      value: 10222.02,
      unit: "million kWh",
      scope: "yearly-national",
      measure: "use",
      area: "Mongolia, whole country",
      period: "2025",
      calculatedAverageMw: 1167,
      source: "National Statistics Office of Mongolia",
    });
    expect(r!.note).toMatch(/No figure is published for Erdenet alone/);
    expect(r!.attribution).toMatch(/1212\.mn, CC BY 4\.0/);
    const month = r!.also.find((a) => a.measure === "production");
    expect(month).toMatchObject({ value: 808.1, unit: "million kWh", scope: "monthly-national", period: "2026-10" });
    expect(month!.note).toMatch(/leaves out imports/);
    expect(month!.note).toMatch(/never add the months up/);
    // OWID's per person figure rides along; its yearly total (defined differently) does not.
    expect(r!.also.find((a) => a.unit === "kWh per person")).toMatchObject({ value: 3528, period: "2025" });
    expect(r!.also.some((a) => a.unit === "TWh")).toBe(false);
  });

  it("posts UTF-8 JSON with the Cyrillic variable codes, one request at a time and spaced", async () => {
    setNsoSpacingForTests(60);
    const calls = stubFeeds();
    await powerFor({ country: "MN", city: "Ulaanbaatar" }, NOW);
    const nso = calls.filter((c) => c.url.startsWith("https://data.1212.mn/"));
    expect(nso).toHaveLength(2);
    for (const c of nso) {
      expect(c.init?.method).toBe("POST");
      expect((c.init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json; charset=utf-8");
      const body = new TextDecoder().decode(c.init?.body as Uint8Array);
      expect(body).toMatch(/json-stat2/);
    }
    expect(new TextDecoder().decode(nso.find((c) => c.url.includes("009V1"))!.init!.body as Uint8Array)).toContain("Үзүүлэлтүүд");
    expect(new TextDecoder().decode(nso.find((c) => c.url.includes("006V2"))!.init!.body as Uint8Array)).toContain("Гол нэр төрлийн бүтээгдэхүүн");
    expect(Math.abs(nso[1].at - nso[0].at)).toBeGreaterThanOrEqual(55);
  });

  it("without NSO, Mongolia falls back to the OWID yearly total", async () => {
    stubFeeds({ nso: () => new Response("busy", { status: 503 }) });
    const r = await powerFor({ country: "MN", city: "Darkhan" }, NOW);
    expect(r).toMatchObject({ value: 12.41, unit: "TWh", scope: "yearly-national", area: "Mongolia, whole country", period: "2025" });
  });
});

describe("United States, EIA Grid Monitor", () => {
  const series = (id: string) => json("eia-demand.json")[0].data.find((s: { RESPONDENT_ID: string }) => s.RESPONDENT_ID === id);

  it("skips the newest hour: Los Angeles read 146 MW at 12:00, the 11:00 hour is used", () => {
    expect(pickEiaHour(series("LDWP"))).toEqual({ mw: 1707, stamp: "2026-11-21T11:00:00.000Z" });
  });

  it("an EIA-imputed hour is not a reading (MISO's 12:00), and the newest real hour is skipped too", () => {
    expect(pickEiaHour(series("MISO"))).toEqual({ mw: 64235, stamp: "2026-11-21T10:00:00.000Z" });
  });

  it("rejects zeros, raw values that differ from the published one, and big jumps", () => {
    const s = structuredClone(series("SCL"));
    const n = s.VALUES.DATES.length;
    s.VALUES.DATA[n - 2] = 0;
    s.VALUES.DATA_REPORTED[n - 2] = 0;
    // 11:00 is now zero, so the next candidate is 10:00 (1083 against 1137 the hour before).
    expect(pickEiaHour(s)).toEqual({ mw: 1083, stamp: "2026-11-21T10:00:00.000Z" });
    const jump = structuredClone(series("SCL"));
    jump.VALUES.DATA[n - 3] = 3000;
    jump.VALUES.DATA_REPORTED[n - 3] = 3000;
    // 11:00 now differs from 10:00 by far more than 35 percent, and 10:00 from 09:00 too.
    expect(pickEiaHour(jump)).toEqual({ mw: 1137, stamp: "2026-11-21T09:00:00.000Z" });
    const raw = structuredClone(series("SCL"));
    raw.VALUES.DATA_REPORTED[n - 2] = 605030;
    expect(pickEiaHour(raw)?.stamp).toBe("2026-11-21T10:00:00.000Z");
  });

  it("maps cities by name and state, and falls back when unsure", () => {
    expect(usAreaFor("Los Angeles", "California")).toBe("LDWP");
    expect(usAreaFor("Seattle", "Washington")).toBe("SCL");
    expect(usAreaFor("Houston", "Texas")).toBe("ERCO");
    expect(usAreaFor("El Paso", "Texas")).toBeNull();
    expect(usAreaFor("San Francisco", "California")).toBe("CISO");
    expect(usAreaFor("Sacramento", "California")).toBeNull();
    expect(usAreaFor("Boston", "Massachusetts")).toBe("ISNE");
    expect(usAreaFor("Buffalo", "New York")).toBe("NYIS");
    expect(usAreaFor("Chicago", "Illinois")).toBe("PJM");
    expect(usAreaFor("Springfield", "Illinois")).toBeNull();
    expect(usAreaFor("Seattle", null)).toBeNull();
  });

  it("asks for every area in one request with a day of UTC hours", () => {
    const u = new URL(eiaUrl(NOW));
    expect(u.searchParams.get("type[0]")).toBe("D");
    expect(u.searchParams.getAll("respondent[0]")).toEqual(["LDWP"]);
    expect(u.searchParams.get("start")).toBe("11202026 13:00:00");
    expect(u.searchParams.get("end")).toBe("11212026 14:00:00");
  });

  it("Seattle gets Seattle City Light's service area, named as the utility, with its age", async () => {
    stubFeeds();
    const r = await powerFor({ country: "US", city: "Seattle", region: "Washington", lat: 47.61, lng: -122.33 }, NOW);
    expect(r).toMatchObject({
      value: 1022,
      unit: "MW",
      scope: "utility-area",
      areaCode: "SCL",
      timestamp: "2026-11-21T11:00:00.000Z",
      intervalMinutes: 60,
      ageMinutes: 156,
      period: null,
      source: "U.S. Energy Information Administration",
      licenceUrl: "https://www.eia.gov/about/copyrights_reuse.php",
    });
    expect(r!.area).toMatch(/^Seattle City Light service area .*not exactly the city limits/);
    expect(r!.note).toMatch(/not a figure for Seattle alone/);
    // The country's yearly figure comes along as its own reading.
    expect(r!.also[0]).toMatchObject({ value: 4535.81, unit: "TWh", scope: "yearly-national", area: "United States, whole country" });
  });

  it("Houston gets the ERCOT grid, labelled as a grid zone", async () => {
    stubFeeds();
    const r = await powerFor({ country: "US", city: "Houston", region: "Texas" }, NOW);
    expect(r).toMatchObject({ value: 43810, scope: "grid-zone", area: "ERCOT grid (most of Texas)", timestamp: "2026-11-21T11:00:00.000Z" });
  });

  it("El Paso is not in ERCOT: the US yearly figure, and the grid feed is not asked", async () => {
    const calls = stubFeeds();
    const r = await powerFor({ country: "US", city: "El Paso", region: "Texas" }, NOW);
    expect(r).toMatchObject({ scope: "yearly-national", unit: "TWh" });
    expect(calls.some((c) => c.url.includes("eia.gov"))).toBe(false);
  });

  it("a stale live reading falls back to the yearly figure", async () => {
    stubFeeds();
    const r = await powerFor({ country: "US", city: "Boston", region: "Massachusetts" }, new Date("2026-11-23T13:36:00Z"));
    expect(r).toMatchObject({ scope: "yearly-national", value: 4535.81 });
  });

  it("a failed or timed out EIA request falls back quietly", async () => {
    stubFeeds({ eia: () => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")) });
    const r = await powerFor({ country: "US", city: "Seattle", region: "Washington" }, NOW);
    expect(r).toMatchObject({ scope: "yearly-national", country: "US" });
  });
});

describe("Europe, Energy-Charts", () => {
  it("takes the last load row, then one row back", () => {
    expect(pickEcLoad(json("energy-charts-de.json"))).toEqual({ mw: 56149, start: "2026-11-21T11:15:00.000Z", intervalMinutes: 15 });
  });

  it("treats missing load as no data", () => {
    const d = json("energy-charts-de.json");
    for (const row of d.data) row.values.load = null;
    expect(pickEcLoad(d)).toBeNull();
    expect(pickEcLoad({ ...json("energy-charts-de.json"), unit: "GW" })).toBeNull();
  });

  it("asks for a window of at least eight hours", () => {
    const u = new URL(energyChartsUrl("DE", NOW));
    expect(u.searchParams.get("country")).toBe("de");
    const hours = (Date.parse(u.searchParams.get("end")!) - Date.parse(u.searchParams.get("start")!)) / 3_600_000;
    expect(hours).toBeGreaterThanOrEqual(8);
  });

  it("Berlin gets Germany's national grid load, never a Berlin figure", async () => {
    stubFeeds();
    const r = await powerFor({ country: "DE", city: "Berlin" }, NOW);
    expect(r).toMatchObject({
      value: 56149,
      unit: "MW",
      scope: "national-grid",
      area: "Germany, national public grid",
      timestamp: "2026-11-21T11:15:00.000Z",
      intervalMinutes: 15,
      ageMinutes: 141,
      source: "Energy-Charts.info (Fraunhofer ISE)",
    });
    expect(r!.note).toMatch(/No separate figure is published for Berlin/);
    expect(r!.also[0]).toMatchObject({ value: 520.27, unit: "TWh", area: "Germany, whole country" });
  });

  it("never asks more than twice a minute: the third country gets its yearly figure", async () => {
    const calls = stubFeeds();
    await powerFor({ country: "DE" }, NOW);
    const nl = await powerFor({ country: "NL" }, NOW);
    const fr = await powerFor({ country: "FR" }, NOW);
    expect(calls.filter((c) => c.url.startsWith("https://api.energy-charts.info/"))).toHaveLength(2);
    // The Netherlands answered 404 (not recorded), France was over the budget: both yearly.
    expect(nl).toMatchObject({ scope: "yearly-national", value: 121.11 });
    expect(fr).toMatchObject({ scope: "yearly-national", value: 476.66 });
  });
});
