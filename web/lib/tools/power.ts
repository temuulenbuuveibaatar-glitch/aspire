// "How much power is the city using?" The numbers come from lib/power.ts; this tool only finds the
// place (a named city through the same Open-Meteo geocoder lib/ambient.ts uses, else where the
// person is) and hands the model a reading that already says what area and period it covers.
import { powerFor, type PowerPlace } from "@/lib/power";
import { UA } from "@/lib/site";
import { str, type Tool, type ToolContext } from "./types";
import { NO_PLACE } from "./world";

interface Found {
  name: string;
  country: string | null;
  region: string | null;
  lat: number;
  lng: number;
}

const geoCache = new Map<string, { at: number; value: Found | null }>();
const DAY_MS = 24 * 60 * 60_000;

/** Tests only. */
export function resetPowerToolCache(): void {
  geoCache.clear();
}

/**
 * A city by name: its country code and state or province, which pick the grid. A day per name;
 * a failure is not kept, so the next question tries again.
 */
async function findPlace(name: string): Promise<Found | null> {
  const key = name.toLowerCase();
  const hit = geoCache.get(key);
  if (hit && Date.now() - hit.at < DAY_MS) return hit.value;
  const res = await fetch(`https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&name=${encodeURIComponent(name)}`, {
    redirect: "error",
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`geocoding-api.open-meteo.com returned ${res.status}`);
  const r = ((await res.json()) as { results?: Array<Record<string, unknown>> }).results?.[0];
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 80) : null);
  const lat = r?.latitude, lng = r?.longitude;
  const value: Found | null =
    r && typeof lat === "number" && typeof lng === "number"
      ? {
          name: text(r.name) ?? name,
          country: typeof r.country_code === "string" && /^[A-Z]{2}$/.test(r.country_code) ? r.country_code : null,
          region: text(r.admin1),
          lat,
          lng,
        }
      : null;
  geoCache.set(key, { at: Date.now(), value });
  if (geoCache.size > 300) geoCache.delete(geoCache.keys().next().value!);
  return value;
}

/** The place to answer for: a named city, else the person's own city and country. */
async function placeFor(named: string, ctx: ToolContext): Promise<PowerPlace | null> {
  if (named) {
    const f = await findPlace(named);
    return f ? { country: f.country, city: f.name, region: f.region, lat: f.lat, lng: f.lng } : null;
  }
  const at = ctx.device.location ?? ctx.approxLocation ?? null;
  const country = ctx.country && /^[A-Z]{2}$/.test(ctx.country) ? ctx.country : null;
  const city = ctx.city?.trim() || null;
  if (!country && !city) return null;
  // The state decides the grid in the United States; the geocoder knows it when it agrees on the country.
  const f = city ? await findPlace(city).catch(() => null) : null;
  const same = f && (!country || f.country === country) ? f : null;
  return { country: country ?? same?.country ?? null, city: city ?? null, region: same?.region ?? null, lat: at?.lat ?? same?.lat ?? null, lng: at?.lng ?? same?.lng ?? null };
}

export const powerUse: Tool = {
  name: "get_power_use",
  label: { mn: "Цахилгаан хэрэглээ", en: "Power use" },
  description:
    "How much electricity a city's area is using, from public data: live grid load where one is published (US grids and the Los Angeles and Seattle city utilities, European national grids), otherwise the country's yearly figure, and for Mongolia the National Statistics Office's yearly consumption plus, separately, its monthly production. Empty place = where the person is. " +
    "Always say first what area the number covers (field area and scope: a utility's service area, a grid, or the whole country), then the number with its unit, then its period or time and age (period, timestamp, ageMinutes), then the source. " +
    "Never call a grid or national number the city's own: unless scope is 'city', say that no separate figure is published for the city. Say 'now' only when ageMinutes is under 60. " +
    "Never divide a national or grid number by population or otherwise scale it to the city. calculatedAverageMw is a calculated yearly average, say so if you use it. " +
    "Readings in 'also' are separate figures with their own area and period: never add them together or compare a monthly production figure with a yearly consumption figure.",
  parameters: {
    type: "object",
    properties: { place: { type: "string", description: "City name in English, e.g. 'Seattle' or 'Erdenet'. Empty string = where the person is." } },
    required: ["place"],
  },
  async run(input, ctx) {
    const named = str(input.place, 80);
    let place: PowerPlace | null;
    try {
      place = await placeFor(named, ctx);
    } catch {
      return { error: "Could not look up that place right now. Ask again in a moment." };
    }
    if (!place) return { error: named ? `Place not found: ${named}` : NO_PLACE };
    const reading = await powerFor(place, ctx.now);
    if (!reading) {
      return { place: place.city ?? place.country, error: "No published electricity figure was found for this place right now. Say so; do not estimate one." };
    }
    return { place: place.city ?? reading.area, reading };
  },
};
