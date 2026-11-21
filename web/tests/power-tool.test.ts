import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPowerCache, setNsoSpacingForTests } from "@/lib/power";
import { runTool, TOOLS, type ToolStep } from "@/lib/tools";
import { resetPowerToolCache } from "@/lib/tools/power";
import type { DeviceContext, ToolContext } from "@/lib/tools/types";
import { POWER_TEXT } from "@/lib/ui-text";

// Recorded on 21 Nov 2026 around 13:36 UTC (see tests/power.test.ts).
const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/power/${name}`, import.meta.url)), "utf8");
const NOW = new Date("2026-11-21T13:36:00Z");

const ctx = (device: Partial<DeviceContext> = {}, extra: Partial<ToolContext> = {}): ToolContext => ({
  now: NOW,
  lang: "en",
  device: { memory: {}, reminders: [], ...device },
  actions: [],
  ...extra,
});
const run = async (input: unknown, c = ctx()) => {
  const steps: ToolStep[] = [];
  return { out: JSON.parse(await runTool("get_power_use", input, c, steps)), steps };
};

function stubFeeds() {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith("https://geocoding-api.open-meteo.com/")) {
        const name = new URL(url).searchParams.get("name") ?? "";
        if (/^seattle$/i.test(name)) return new Response(fixture("geocode-seattle.json"));
        if (/^erdenet$/i.test(name)) return new Response(fixture("geocode-erdenet.json"));
        return Response.json({ generationtime_ms: 0.1 });
      }
      if (url.startsWith("https://ourworldindata.org/")) return new Response(fixture(url.includes("demand_per_capita") ? "owid-percap.csv" : "owid-demand.csv"));
      if (url.startsWith("https://data.1212.mn/")) return new Response(fixture(url.includes("DT_NSO_1100_009V1") ? "nso-annual.json" : "nso-monthly.json"));
      if (url.startsWith("https://www.eia.gov/")) return new Response(fixture("eia-demand.json"));
      if (url.startsWith("https://api.energy-charts.info/")) return new Response(fixture("energy-charts-de.json"));
      throw new Error(`unexpected request ${url}`);
    }),
  );
  return urls;
}

beforeEach(() => {
  resetPowerCache();
  resetPowerToolCache();
  setNsoSpacingForTests(0);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setNsoSpacingForTests(1_100);
});

describe("get_power_use", () => {
  it("is registered, and tells the model to name the area, period and source", () => {
    const tool = TOOLS.find((t) => t.name === "get_power_use");
    expect(tool).toBeDefined();
    expect(tool!.label).toEqual({ mn: "Цахилгаан хэрэглээ", en: "Power use" });
    expect(tool!.description).toMatch(/what area the number covers/);
    expect(tool!.description).toMatch(/period or time/);
    expect(tool!.description).toMatch(/source/);
    expect(tool!.description).toMatch(/Never call a grid or national number the city's own/);
  });

  it("a named US city is found with its state and gets its utility's service area", async () => {
    stubFeeds();
    const { out, steps } = await run({ place: "Seattle" });
    expect(out.place).toBe("Seattle");
    expect(out.reading).toMatchObject({ value: 1022, unit: "MW", scope: "utility-area", areaCode: "SCL", ageMinutes: 156 });
    expect(steps).toEqual([{ tool: "get_power_use", label: "Power use", ok: true }]);
  });

  it("with no place it uses the person's city and country: Erdenet gets Mongolia's yearly figure", async () => {
    stubFeeds();
    const { out } = await run({ place: "" }, ctx({}, { city: "Erdenet", country: "MN", approxLocation: { lat: 49.03, lng: 104.08 } }));
    expect(out.reading).toMatchObject({ value: 10222.02, unit: "million kWh", scope: "yearly-national", period: "2025", forCity: "Erdenet" });
    expect(out.reading.also.map((a: { scope: string }) => a.scope)).toContain("monthly-national");
  });

  it("without any place it asks where, and an unknown name says so", async () => {
    stubFeeds();
    expect((await run({ place: "" })).out.error).toMatch(/Location unknown/);
    expect((await run({ place: "Nowhereville" })).out.error).toMatch(/Place not found: Nowhereville/);
  });

  it("the card strings exist in all five languages with the same placeholders", () => {
    const en = POWER_TEXT.en;
    for (const lang of ["mn", "zh", "en", "ru", "de"] as const) {
      const t = POWER_TEXT[lang];
      expect(Object.keys(t.scope).sort()).toEqual(Object.keys(en.scope).sort());
      for (const k of Object.keys(en.honest) as Array<keyof typeof en.honest>) {
        const marks = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
        expect(marks(t.honest[k]), `${lang} ${k}`).toEqual(marks(en.honest[k]));
      }
      expect(t.calculatedAverage).toContain("{mw}");
      expect(t.perPerson).toContain("{value}");
      expect(t.source).toContain("{source}");
      expect(JSON.stringify(t)).not.toMatch(/[–—]/);
    }
  });

  it("a failing geocoder is an error for the model, never a guess", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
    const { out } = await run({ place: "Seattle" });
    expect(out.error).toMatch(/Could not look up that place/);
  });
});
