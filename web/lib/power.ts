// How much electricity the place a person asks about is using, from public feeds only, said
// honestly. The order is: live load for the utility or grid the city really sits in (US grids and
// the Los Angeles and Seattle city utilities via the EIA Grid Monitor, European national grids via
// Energy-Charts), then the country's yearly figure (Our World in Data for every country, the
// National Statistics Office for Mongolia). No figure is ever scaled down to a city, and a grid or
// national number is never presented as the city's own: every reading names the area it covers.
// Each source is cached per server instance (like lib/ambient.ts), failures are remembered briefly
// so a down or rate-limited feed is not hammered, and any failure falls back quietly to the next
// source. Sources, parse rules and licences come from the Nov 2026 research in power-sources.md.
import { UA } from "@/lib/site";

// ---- the reading ---------------------------------------------------------------------------------

/**
 * What area a number really covers. "city" is reserved for a city-wide feed (none in this first
 * set). "monthly-national" is the Mongolian monthly production table: national and not yearly.
 */
export type PowerScope = "city" | "utility-area" | "grid-zone" | "national-grid" | "yearly-national" | "monthly-national";

export type PowerUnit = "MW" | "TWh" | "million kWh" | "kWh per person";

export interface PowerReading {
  value: number;
  unit: PowerUnit;
  scope: PowerScope;
  /** "use" is demand, load or consumption; "production" is electricity generated (Mongolia monthly). */
  measure: "use" | "production";
  /** The area the number covers, in English words. Never just the city name unless scope is "city". */
  area: string;
  /** ISO 3166-1 alpha-2 country of the area, so a card can name it in any language. */
  country: string;
  /** The source's own code for the area (EIA respondent id such as "LDWP"), or null. */
  areaCode: string | null;
  /** The city that was asked about, so the card can say no separate figure is published for it. */
  forCity: string | null;
  /** Yearly and monthly figures: "2025" or "2026-10". Live figures: null. */
  period: string | null;
  /** Live figures: ISO time (UTC) the source stamps the value with. Yearly and monthly: null. */
  timestamp: string | null;
  /** Live figures: what the stamp means, in English. */
  timestampMeaning: string | null;
  /** Live figures: the length of the averaging interval in minutes. */
  intervalMinutes: number | null;
  /** Live figures: minutes between the stamp and now. */
  ageMinutes: number | null;
  /** Yearly totals only: the total divided by 8,760 hours. Must be shown as a calculated yearly average. */
  calculatedAverageMw: number | null;
  /** Short source name to show, e.g. "U.S. Energy Information Administration". */
  source: string;
  /** The full credit line the licence asks for. */
  attribution: string;
  licenceUrl: string;
  /** A page where a person can see the source's own chart or table. */
  sourceUrl: string;
  /** One plain English sentence for the assistant on what the number is and is not. */
  note: string;
  /** Separate readings that may be shown beside this one. They are never added to or compared with it. */
  also: PowerReading[];
}

/** The place, as the existing place lookup knows it. `region` is the state or province in English. */
export interface PowerPlace {
  /** ISO 3166-1 alpha-2, e.g. "MN". */
  country: string | null;
  city?: string | null;
  region?: string | null;
  lat?: number | null;
  lng?: number | null;
}

const CC_BY = "https://creativecommons.org/licenses/by/4.0/";
const HOURS_PER_YEAR = 8760;
/** A live reading older than this is no longer worth showing as live; the yearly figure is used. */
const MAX_LIVE_AGE_MIN = 12 * 60;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ---- small per-instance cache, the same idea as lib/ambient.ts memo() --------------------------------

const memos = new Map<string, { at: number; ttl: number; value: Promise<unknown> }>();

/**
 * Cached for `ttl`; a failure is kept for `failTtl` (as a rejected promise) so a broken or
 * rate-limited feed is not asked again on every question. Concurrent callers share one request.
 */
function memo<T>(key: string, ttl: number, failTtl: number, fn: () => Promise<T>): Promise<T> {
  const hit = memos.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value as Promise<T>;
  const entry = { at: Date.now(), ttl, value: fn() as Promise<unknown> };
  entry.value.catch(() => {
    entry.ttl = failTtl;
  });
  memos.delete(key);
  memos.set(key, entry);
  if (memos.size > 200) memos.delete(memos.keys().next().value!);
  return entry.value as Promise<T>;
}

/** Tests only: forget every cached answer and limiter. */
export function resetPowerCache(): void {
  memos.clear();
  ecCalls.length = 0;
  nsoLast = 0;
  nsoChain = Promise.resolve();
}

async function fetchOk(url: string, init: RequestInit = {}, timeoutMs = 8_000): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    redirect: "error",
    cache: "no-store",
    headers: { "User-Agent": UA, ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} returned ${res.status}`);
  return res;
}

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;

/** The English country name for an alpha-2 code ("MN" to "Mongolia"); the code itself if unknown. */
export function countryName(cc: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(cc) ?? cc;
  } catch {
    return cc;
  }
}

// ---- 1. Our World in Data: yearly national demand, every country ----------------------------------

const OWID_TOTAL_URL =
  "https://ourworldindata.org/grapher/electricity-mix.csv?frequency=annual&metric=demand&source=total&v=1&csvType=filtered&useColumnShortNames=true";
const OWID_PER_PERSON_URL =
  "https://ourworldindata.org/grapher/electricity-mix.csv?frequency=annual&metric=demand_per_capita&source=total&v=1&csvType=filtered&useColumnShortNames=true";

/** ISO alpha-2 to the alpha-3 codes OWID files use; OWID writes Kosovo as OWID_KOS. */
const ALPHA3: Record<string, string> = Object.fromEntries(
  (
    "AD:AND AE:ARE AF:AFG AG:ATG AI:AIA AL:ALB AM:ARM AO:AGO AR:ARG AS:ASM AT:AUT AU:AUS AW:ABW AX:ALA AZ:AZE " +
    "BA:BIH BB:BRB BD:BGD BE:BEL BF:BFA BG:BGR BH:BHR BI:BDI BJ:BEN BL:BLM BM:BMU BN:BRN BO:BOL BQ:BES BR:BRA " +
    "BS:BHS BT:BTN BW:BWA BY:BLR BZ:BLZ CA:CAN CC:CCK CD:COD CF:CAF CG:COG CH:CHE CI:CIV CK:COK CL:CHL CM:CMR " +
    "CN:CHN CO:COL CR:CRI CU:CUB CV:CPV CW:CUW CX:CXR CY:CYP CZ:CZE DE:DEU DJ:DJI DK:DNK DM:DMA DO:DOM DZ:DZA " +
    "EC:ECU EE:EST EG:EGY EH:ESH ER:ERI ES:ESP ET:ETH FI:FIN FJ:FJI FK:FLK FM:FSM FO:FRO FR:FRA GA:GAB GB:GBR " +
    "GD:GRD GE:GEO GF:GUF GG:GGY GH:GHA GI:GIB GL:GRL GM:GMB GN:GIN GP:GLP GQ:GNQ GR:GRC GT:GTM GU:GUM GW:GNB " +
    "GY:GUY HK:HKG HN:HND HR:HRV HT:HTI HU:HUN ID:IDN IE:IRL IL:ISR IM:IMN IN:IND IQ:IRQ IR:IRN IS:ISL IT:ITA " +
    "JE:JEY JM:JAM JO:JOR JP:JPN KE:KEN KG:KGZ KH:KHM KI:KIR KM:COM KN:KNA KP:PRK KR:KOR KW:KWT KY:CYM KZ:KAZ " +
    "LA:LAO LB:LBN LC:LCA LI:LIE LK:LKA LR:LBR LS:LSO LT:LTU LU:LUX LV:LVA LY:LBY MA:MAR MC:MCO MD:MDA ME:MNE " +
    "MF:MAF MG:MDG MH:MHL MK:MKD ML:MLI MM:MMR MN:MNG MO:MAC MP:MNP MQ:MTQ MR:MRT MS:MSR MT:MLT MU:MUS MV:MDV " +
    "MW:MWI MX:MEX MY:MYS MZ:MOZ NA:NAM NC:NCL NE:NER NF:NFK NG:NGA NI:NIC NL:NLD NO:NOR NP:NPL NR:NRU NU:NIU " +
    "NZ:NZL OM:OMN PA:PAN PE:PER PF:PYF PG:PNG PH:PHL PK:PAK PL:POL PM:SPM PR:PRI PS:PSE PT:PRT PW:PLW PY:PRY " +
    "QA:QAT RE:REU RO:ROU RS:SRB RU:RUS RW:RWA SA:SAU SB:SLB SC:SYC SD:SDN SE:SWE SG:SGP SH:SHN SI:SVN SK:SVK " +
    "SL:SLE SM:SMR SN:SEN SO:SOM SR:SUR SS:SSD ST:STP SV:SLV SX:SXM SY:SYR SZ:SWZ TC:TCA TD:TCD TG:TGO TH:THA " +
    "TJ:TJK TL:TLS TM:TKM TN:TUN TO:TON TR:TUR TT:TTO TV:TUV TW:TWN TZ:TZA UA:UKR UG:UGA US:USA UY:URY UZ:UZB " +
    "VA:VAT VC:VCT VE:VEN VG:VGB VI:VIR VN:VNM VU:VUT WF:WLF WS:WSM XK:OWID_KOS YE:YEM YT:MYT ZA:ZAF ZM:ZMB ZW:ZWE"
  )
    .split(" ")
    .map((p) => p.split(":") as [string, string]),
);

export const alpha3 = (cc: string): string | null => ALPHA3[cc.toUpperCase()] ?? null;

/** One CSV line, honouring double quotes (an entity name could one day hold a comma). */
function csvCells(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

export interface OwidRow {
  value: number;
  /** The real data year: original_year when the row carries an older value forward, else year. */
  year: string;
}

/**
 * OWID chart CSV to rows by alpha-3 code. The value column is found by name, and the true year
 * comes from the original_year column when it is filled (about half the rows carry 2024 or older).
 */
export function parseOwidCsv(text: string, valueColumn: string): Map<string, OwidRow> {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  const head = csvCells(lines[0] ?? "");
  const code = head.indexOf("code");
  const year = head.indexOf("year");
  const val = head.indexOf(valueColumn);
  const orig = head.indexOf(`${valueColumn}__original_year`);
  if (code < 0 || year < 0 || val < 0) throw new Error(`OWID CSV has no ${valueColumn} column`);
  const rows = new Map<string, OwidRow>();
  for (const line of lines.slice(1)) {
    const c = csvCells(line);
    const v = Number(c[val]);
    const y = (orig >= 0 && /^\d{4}$/.test(c[orig] ?? "") ? c[orig] : c[year]) ?? "";
    if (!c[code] || !c[val] || !Number.isFinite(v) || !/^\d{4}$/.test(y)) continue;
    rows.set(c[code], { value: v, year: y });
  }
  return rows;
}

const owidTable = (url: string, column: string) =>
  memo(`owid:${column}`, 7 * DAY, 15 * MINUTE, async () => parseOwidCsv(await (await fetchOk(url)).text(), column));

const OWID_SOURCE = "Our World in Data, based on Ember";

async function owidReadings(cc: string, city: string | null): Promise<PowerReading[]> {
  const a3 = alpha3(cc);
  if (!a3) return [];
  const [total, perPerson] = await Promise.allSettled([
    owidTable(OWID_TOTAL_URL, "total_demand__twh"),
    owidTable(OWID_PER_PERSON_URL, "per_capita_total_demand__kwh"),
  ]);
  const name = countryName(cc);
  const notCity = city ? ` It is not a figure for ${city}.` : "";
  const out: PowerReading[] = [];
  const t = total.status === "fulfilled" ? total.value.get(a3) : undefined;
  if (t) {
    out.push({
      ...base(cc, city),
      value: t.value,
      unit: "TWh",
      scope: "yearly-national",
      area: `${name}, whole country`,
      period: t.year,
      calculatedAverageMw: Math.round((t.value * 1_000_000) / HOURS_PER_YEAR),
      source: OWID_SOURCE,
      attribution: "Ember (2026), with major processing by Our World in Data. Licensed CC BY 4.0.",
      licenceUrl: CC_BY,
      sourceUrl: "https://ourworldindata.org/grapher/electricity-demand",
      note: `Electricity demand of the whole of ${name} in the year ${t.year}.${notCity}`,
    });
  }
  const p = perPerson.status === "fulfilled" ? perPerson.value.get(a3) : undefined;
  if (p) {
    out.push({
      ...base(cc, city),
      value: round(p.value, 0),
      unit: "kWh per person",
      scope: "yearly-national",
      area: `${name}, whole country, per person`,
      period: p.year,
      source: OWID_SOURCE,
      attribution: "Ember (2026); Population based on various sources (2024), with major processing by Our World in Data. Licensed CC BY 4.0.",
      licenceUrl: CC_BY,
      sourceUrl: "https://ourworldindata.org/grapher/per-capita-electricity-demand",
      note: `National electricity demand per person in ${name} in the year ${p.year}, an average over the whole country.${notCity}`,
    });
  }
  return out;
}

function base(cc: string, city: string | null): Omit<PowerReading, "value" | "unit" | "scope" | "area" | "source" | "attribution" | "licenceUrl" | "sourceUrl" | "note"> {
  return {
    measure: "use",
    country: cc,
    areaCode: null,
    forCity: city,
    period: null,
    timestamp: null,
    timestampMeaning: null,
    intervalMinutes: null,
    ageMinutes: null,
    calculatedAverageMw: null,
    also: [],
  };
}

// ---- 2. Mongolia: National Statistics Office (data.1212.mn PxWeb) ---------------------------------

const NSO_ANNUAL_URL = "https://data.1212.mn/api/v1/en/NSO/Industry,%20service/Industry/DT_NSO_1100_009V1.px";
const NSO_MONTHLY_URL = "https://data.1212.mn/api/v1/en/NSO/Industry,%20service/Industry/DT_NSO_1100_006V2.px";
// The variable codes are Mongolian Cyrillic even on the /en/ path, so the body must go out as UTF-8.
// Indicator 4 is consumption; year codes are positional (newest first), so the year is read from the label.
const NSO_ANNUAL_BODY = {
  query: [
    { code: "Үзүүлэлтүүд", selection: { filter: "item", values: ["4"] } },
    { code: "Он", selection: { filter: "item", values: ["0", "1"] } },
  ],
  response: { format: "json-stat2" },
};
// Commodity 0 is electricity in million kWh; "top" 13 gives the newest 13 months, newest first.
const NSO_MONTHLY_BODY = {
  query: [
    { code: "Гол нэр төрлийн бүтээгдэхүүн", selection: { filter: "item", values: ["0"] } },
    { code: "Сар", selection: { filter: "top", values: ["13"] } },
  ],
  response: { format: "json-stat2" },
};
const NSO_SOURCE = "National Statistics Office of Mongolia";
const NSO_ATTRIBUTION = "Source: National Statistics Office of Mongolia, www.1212.mn, CC BY 4.0.";

// NSO's terms allow at most one API request per second per IP, so requests are queued and spaced.
let nsoSpacingMs = 1_100;
let nsoLast = 0;
let nsoChain: Promise<unknown> = Promise.resolve();

/** Tests only: shorten the NSO spacing so tests do not wait a second per request. */
export function setNsoSpacingForTests(ms: number): void {
  nsoSpacingMs = ms;
}

function nsoPost(url: string, body: unknown): Promise<unknown> {
  const job = nsoChain.then(async () => {
    const wait = nsoLast + nsoSpacingMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    nsoLast = Date.now();
    const res = await fetchOk(url, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: new TextEncoder().encode(JSON.stringify(body)),
    });
    return res.json();
  });
  nsoChain = job.catch(() => undefined);
  return job;
}

interface JsonStat {
  id?: string[];
  size?: number[];
  value?: Array<number | null>;
  dimension?: Record<string, { category?: { index?: Record<string, number>; label?: Record<string, string>; unit?: Record<string, { base?: string }> } }>;
}

export interface NsoFigure {
  value: number;
  /** "2025" for the yearly table, "2026-10" for the monthly one. */
  period: string;
}

/**
 * The newest period's value from a two-dimension json-stat2 answer. `value` is a flat row-major
 * array, so index = rowPosition * numberOfPeriods + periodPosition; the period is read from its
 * label (codes shift every month), and the row is checked by its label.
 */
export function nsoNewest(d: JsonStat, rowDim: string, rowLabel: RegExp, periodDim: string, periodFormat: RegExp): NsoFigure | null {
  const ids = d.id ?? [];
  if (ids.length !== 2 || ids[0] !== rowDim || ids[1] !== periodDim || !Array.isArray(d.value)) return null;
  const rows = d.dimension?.[rowDim]?.category;
  const periods = d.dimension?.[periodDim]?.category;
  if (!rows?.index || !rows.label || !periods?.index || !periods.label) return null;
  const rowCode = Object.keys(rows.label).find((k) => rowLabel.test(rows.label![k]));
  if (rowCode === undefined) return null;
  const rowPos = rows.index[rowCode];
  const nPeriods = Object.keys(periods.index).length;
  let best: NsoFigure | null = null;
  for (const [code, pos] of Object.entries(periods.index)) {
    const label = periods.label[code]?.trim() ?? "";
    if (!periodFormat.test(label)) continue;
    const v = d.value[rowPos * nPeriods + pos];
    if (!fin(v)) continue;
    if (!best || label > best.period) best = { value: v, period: label };
  }
  return best;
}

const nsoAnnual = () =>
  memo("nso:annual", DAY, 30 * MINUTE, async () => {
    const d = (await nsoPost(NSO_ANNUAL_URL, NSO_ANNUAL_BODY)) as JsonStat;
    // The unit comes with the table; anything but million kWh means the table changed shape.
    const unit = d.dimension?.ContentsCode?.category?.unit?.EliminatedValue?.base ?? "";
    if (!/million kilowatt hours/i.test(unit)) throw new Error("NSO yearly table changed its unit");
    const f = nsoNewest(d, "Үзүүлэлтүүд", /^\s*Consumption\s*$/i, "Он", /^\d{4}$/);
    if (!f) throw new Error("NSO yearly table has no consumption figure");
    return f;
  });

const nsoMonthly = () =>
  memo("nso:monthly", DAY, 30 * MINUTE, async () => {
    const d = (await nsoPost(NSO_MONTHLY_URL, NSO_MONTHLY_BODY)) as JsonStat;
    // The unit is only in the row label ("Electricity /mln.kW.h/"); the json-stat unit says "Other".
    const f = nsoNewest(d, "Гол нэр төрлийн бүтээгдэхүүн", /^\s*Electricity\s*\/mln\.kW\.h\/\s*$/i, "Сар", /^\d{4}-\d{2}$/);
    if (!f) throw new Error("NSO monthly table has no electricity figure");
    return f;
  });

/** Mongolia's yearly consumption and, separately, the newest monthly production. Never combined. */
async function nsoReadings(city: string | null): Promise<PowerReading[]> {
  // Queued one after the other by nsoPost, so the two requests stay a second apart.
  const [year, month] = await Promise.allSettled([nsoAnnual(), nsoMonthly()]);
  const notCity = city ? ` No figure is published for ${city} alone.` : "";
  const out: PowerReading[] = [];
  if (year.status === "fulfilled") {
    const y = year.value;
    out.push({
      ...base("MN", city),
      value: round(y.value, 2),
      unit: "million kWh",
      scope: "yearly-national",
      area: "Mongolia, whole country",
      period: y.period,
      calculatedAverageMw: Math.round((y.value * 1_000) / HOURS_PER_YEAR),
      source: NSO_SOURCE,
      attribution: NSO_ATTRIBUTION,
      licenceUrl: CC_BY,
      sourceUrl: "https://www.1212.mn",
      note: `Electricity consumed in the whole of Mongolia in the year ${y.period}, from the yearly electricity balance.${notCity}`,
    });
  }
  if (month.status === "fulfilled") {
    const m = month.value;
    out.push({
      ...base("MN", city),
      measure: "production",
      value: round(m.value, 1),
      unit: "million kWh",
      scope: "monthly-national",
      area: "Mongolia, whole country",
      period: m.period,
      source: NSO_SOURCE,
      attribution: NSO_ATTRIBUTION,
      licenceUrl: CC_BY,
      sourceUrl: "https://www.1212.mn",
      note: `Electricity produced in Mongolia in the month ${m.period}, from the monthly industrial production report. It is production, not use, and leaves out imports. It comes from a different table than the yearly figure, so never add the months up or compare them with the year.${notCity}`,
    });
  }
  return out;
}

// ---- 3. United States: EIA Hourly Electric Grid Monitor ---------------------------------------------

interface EiaArea {
  scope: "utility-area" | "grid-zone";
  area: string;
}

/** The areas fetched in one request, with the footprint each really covers. */
const EIA_AREAS: Record<string, EiaArea> = {
  LDWP: { scope: "utility-area", area: "Los Angeles Department of Water and Power service area (the utility's customers, not exactly the city limits)" },
  SCL: { scope: "utility-area", area: "Seattle City Light service area (the utility's customers, not exactly the city limits)" },
  NYIS: { scope: "grid-zone", area: "New York State grid (NYISO)" },
  ISNE: { scope: "grid-zone", area: "New England grid (ISO New England, six states)" },
  ERCO: { scope: "grid-zone", area: "ERCOT grid (most of Texas)" },
  CISO: { scope: "grid-zone", area: "California grid (CAISO, most of California)" },
  PJM: { scope: "grid-zone", area: "PJM grid (13 states and Washington DC)" },
  MISO: { scope: "grid-zone", area: "MISO grid (the Midwest and part of the South)" },
  SWPP: { scope: "grid-zone", area: "Southwest Power Pool grid (the Great Plains)" },
};

const norm = (s: string | null | undefined) =>
  (s ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\./g, "")
    .replace(/\s+/g, " ")
    .trim();

// Hand-kept geography (not from the feeds), reviewed against the research's mapping rules. A city
// must match by name and state; anything uncertain falls through to the yearly national figure.
const US_CITY_AREA: Array<[city: string, state: string, code: string]> = [
  ["los angeles", "california", "LDWP"],
  ["seattle", "washington", "SCL"],
  ["chicago", "illinois", "PJM"],
  ["philadelphia", "pennsylvania", "PJM"],
  ["pittsburgh", "pennsylvania", "PJM"],
  ["washington", "district of columbia", "PJM"],
  ["baltimore", "maryland", "PJM"],
  ["newark", "new jersey", "PJM"],
  ["columbus", "ohio", "PJM"],
  ["cleveland", "ohio", "PJM"],
  ["cincinnati", "ohio", "PJM"],
  ["detroit", "michigan", "MISO"],
  ["minneapolis", "minnesota", "MISO"],
  ["indianapolis", "indiana", "MISO"],
  ["milwaukee", "wisconsin", "MISO"],
  ["st louis", "missouri", "MISO"],
  ["saint louis", "missouri", "MISO"],
  ["new orleans", "louisiana", "MISO"],
  ["kansas city", "missouri", "SWPP"],
  ["kansas city", "kansas", "SWPP"],
  ["oklahoma city", "oklahoma", "SWPP"],
  ["omaha", "nebraska", "SWPP"],
];

/** Whole states inside one grid, with the cities known to sit outside it. */
const US_STATE_GRID: Record<string, { code: string; outside: string[] }> = {
  "new york": { code: "NYIS", outside: [] },
  texas: { code: "ERCO", outside: ["el paso", "amarillo", "beaumont", "port arthur", "orange", "texarkana"] },
  california: {
    code: "CISO",
    outside: ["los angeles", "sacramento", "burbank", "glendale", "roseville", "redding", "modesto", "turlock", "el centro", "imperial"],
  },
  connecticut: { code: "ISNE", outside: [] },
  massachusetts: { code: "ISNE", outside: [] },
  maine: { code: "ISNE", outside: ["presque isle", "caribou", "houlton"] },
  "new hampshire": { code: "ISNE", outside: [] },
  "rhode island": { code: "ISNE", outside: [] },
  vermont: { code: "ISNE", outside: [] },
};

/** The EIA area a US city sits in, or null when it cannot be said with certainty. */
export function usAreaFor(city: string | null | undefined, state: string | null | undefined): string | null {
  const c = norm(city);
  const s = norm(state);
  if (!s) return null;
  const hit = US_CITY_AREA.find(([name, st]) => name === c && st === s);
  if (hit) return hit[2];
  const grid = US_STATE_GRID[s];
  if (!grid || (c && grid.outside.includes(c))) return null;
  return grid.code;
}

interface EiaSeries {
  RESPONDENT_ID?: string;
  RESPONDENT_NAME?: string;
  VALUES?: { DATES?: string[]; DATA?: Array<number | null>; DATA_REPORTED?: Array<number | null>; DATA_IMPUTED?: Array<unknown> };
}

export interface EiaHour {
  mw: number;
  /** ISO time (UTC) of the EIA hour stamp. */
  stamp: string;
}

/** "11/21/2026 12:00:00" (UTC) to epoch ms. */
function eiaTime(s: string): number | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(s);
  return m ? Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +m[6]) : null;
}

/**
 * The newest believable hour. An hour counts only when EIA did not fill it in (DATA_IMPUTED null),
 * the published value equals what the area reported, and it is above zero. The newest such hour
 * is skipped, because EIA rewrites it within minutes (Los Angeles read 146 MW against about 1,700).
 * Then an hour is rejected when it jumps more than 35 percent from the hour before or exactly
 * repeats it; the walk goes back at most 12 hours.
 */
export function pickEiaHour(series: EiaSeries): EiaHour | null {
  const v = series.VALUES;
  if (!v?.DATES) return null;
  const pts = v.DATES.map((d, i) => ({
    t: eiaTime(d),
    data: v.DATA?.[i],
    reported: v.DATA_REPORTED?.[i],
    imputed: v.DATA_IMPUTED?.[i],
  }))
    .filter((p): p is { t: number; data: number | null | undefined; reported: number | null | undefined; imputed: unknown } => p.t !== null)
    .sort((a, b) => a.t - b.t);
  const ok = (p: (typeof pts)[number] | undefined): p is { t: number; data: number; reported: number; imputed: unknown } =>
    !!p && p.imputed == null && fin(p.data) && p.data === p.reported && p.data > 0;
  let newest = -1;
  for (let i = pts.length - 1; i >= 0; i--) {
    if (ok(pts[i])) {
      newest = i;
      break;
    }
  }
  for (let j = newest - 1; j >= Math.max(1, newest - 12); j--) {
    const p = pts[j];
    const prev = pts[j - 1];
    if (!ok(p) || !ok(prev) || p.t - prev.t !== HOUR) continue;
    if (p.data === prev.data || Math.abs(p.data - prev.data) / prev.data > 0.35) continue;
    return { mw: p.data, stamp: new Date(p.t).toISOString() };
  }
  return null;
}

/** MMDDYYYY HH:MM:SS in UTC, the date format the Grid Monitor takes. */
const eiaDate = (d: Date) =>
  `${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}${d.getUTCFullYear()} ${String(d.getUTCHours()).padStart(2, "0")}:00:00`;

export function eiaUrl(now: Date): string {
  const p = new URLSearchParams();
  p.set("type[0]", "D");
  Object.keys(EIA_AREAS).forEach((code, i) => p.set(`respondent[${i}]`, code));
  p.set("start", eiaDate(new Date(now.getTime() - 24 * HOUR)));
  p.set("end", eiaDate(new Date(now.getTime() + HOUR)));
  p.set("frequency", "hourly");
  p.set("limit", "10000");
  p.set("offset", "0");
  return `https://www.eia.gov/electricity/930-api/region_data/series_data?${p.toString()}`;
}

/** One request for every area, cached 15 minutes; the result is keyed by respondent id. */
const eiaAll = (now: Date) =>
  memo("eia", 15 * MINUTE, 5 * MINUTE, async () => {
    const body = (await (await fetchOk(eiaUrl(now))).json()) as Array<{ data?: EiaSeries[] }>;
    const out = new Map<string, EiaHour>();
    for (const s of body?.[0]?.data ?? []) {
      const id = s.RESPONDENT_ID;
      if (!id || !(id in EIA_AREAS)) continue;
      const h = pickEiaHour(s);
      if (h) out.set(id, h);
    }
    return out;
  });

async function eiaReading(code: string, city: string | null, now: Date): Promise<PowerReading | null> {
  const h = (await eiaAll(now)).get(code);
  if (!h) return null;
  const age = Math.max(0, Math.round((now.getTime() - Date.parse(h.stamp)) / MINUTE));
  if (age > MAX_LIVE_AGE_MIN) return null;
  const a = EIA_AREAS[code];
  const notCity = city ? ` This is not a figure for ${city} alone.` : "";
  return {
    ...base("US", city),
    value: h.mw,
    unit: "MW",
    scope: a.scope,
    area: a.area,
    areaCode: code,
    timestamp: h.stamp,
    timestampMeaning: "EIA hour stamp in UTC; the value is the average demand over one hour",
    intervalMinutes: 60,
    ageMinutes: age,
    source: "U.S. Energy Information Administration",
    attribution: "Source: U.S. Energy Information Administration, Hourly Electric Grid Monitor (form EIA-930). Public domain.",
    licenceUrl: "https://www.eia.gov/about/copyrights_reuse.php",
    sourceUrl: "https://www.eia.gov/electricity/gridmonitor/",
    note: `Average electricity demand of the ${a.area} for one hour, about ${age} minutes old.${notCity}`,
  };
}

// ---- 4. Europe: Energy-Charts national public grid load ---------------------------------------------

/** Countries Energy-Charts lists (load verified for DE, IT, NL, GR; a missing load is treated as no data). */
const EC_COUNTRIES = new Set(
  "AT BA BE BG CH CY CZ DE DK EE ES FI FR GE GR HR HU IE IT LT LU LV MD ME MK NL NO PL PT RO RS SE SI SK UA XK".split(" "),
);

// The API allows 2 requests per minute per IP per endpoint, so the server never goes over that,
// whatever the number of visitors or countries: past the budget the next source is used instead.
const EC_MAX_PER_MINUTE = 2;
const ecCalls: number[] = [];

function ecBudget(): boolean {
  const now = Date.now();
  while (ecCalls.length && now - ecCalls[0] >= MINUTE) ecCalls.shift();
  if (ecCalls.length >= EC_MAX_PER_MINUTE) return false;
  ecCalls.push(now);
  return true;
}

interface EcResponse {
  unit?: string;
  interval_minutes?: number;
  data?: Array<{ timestamp?: string; values?: { load?: number | null } }>;
}

export interface EcLoad {
  mw: number;
  /** ISO time (UTC) the interval starts. */
  start: string;
  intervalMinutes: number;
}

/**
 * The last row with a load, then one row back: the newest point is often a partial sum (Italy
 * showed 23,627 MW right after 30,904). A row that drops or jumps more than 35 percent from the
 * one before is skipped too.
 */
export function pickEcLoad(d: EcResponse): EcLoad | null {
  if (d.unit !== "MW" || !Array.isArray(d.data)) return null;
  const rows = d.data
    .map((r) => ({ t: Date.parse(r.timestamp ?? ""), mw: r.values?.load }))
    .filter((r) => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);
  let last = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (fin(rows[i].mw)) {
      last = i;
      break;
    }
  }
  for (let j = last - 1; j >= Math.max(1, last - 8); j--) {
    const r = rows[j];
    const prev = rows[j - 1];
    if (!fin(r.mw) || r.mw <= 0 || !fin(prev.mw) || prev.mw <= 0) continue;
    if (Math.abs(r.mw - prev.mw) / prev.mw > 0.35) continue;
    return { mw: round(r.mw, 0), start: new Date(r.t).toISOString(), intervalMinutes: fin(d.interval_minutes) ? d.interval_minutes : 15 };
  }
  return null;
}

export function energyChartsUrl(cc: string, now: Date): string {
  // At least 8 hours: the newest load can be four or more hours behind.
  const hourIso = (t: number) => new Date(Math.floor(t / HOUR) * HOUR).toISOString().slice(0, 16) + "Z";
  const start = hourIso(now.getTime() - 10 * HOUR);
  const end = hourIso(now.getTime() + HOUR);
  return `https://api.energy-charts.info/v2/public_power?country=${cc.toLowerCase()}&start=${start}&end=${end}`;
}

const ecLoad = (cc: string, now: Date) =>
  memo(`ec:${cc}`, 15 * MINUTE, 5 * MINUTE, async () => {
    if (!ecBudget()) throw new Error("Energy-Charts request budget used for this minute");
    return pickEcLoad((await (await fetchOk(energyChartsUrl(cc, now))).json()) as EcResponse);
  });

async function ecReading(cc: string, city: string | null, now: Date): Promise<PowerReading | null> {
  const l = await ecLoad(cc, now);
  if (!l) return null;
  const age = Math.max(0, Math.round((now.getTime() - Date.parse(l.start)) / MINUTE));
  if (age > MAX_LIVE_AGE_MIN) return null;
  const name = countryName(cc);
  const notCity = city ? ` No separate figure is published for ${city}.` : "";
  return {
    ...base(cc, city),
    value: l.mw,
    unit: "MW",
    scope: "national-grid",
    area: `${name}, national public grid`,
    timestamp: l.start,
    timestampMeaning: `start of a ${l.intervalMinutes} minute interval, in UTC`,
    intervalMinutes: l.intervalMinutes,
    ageMinutes: age,
    source: "Energy-Charts.info (Fraunhofer ISE)",
    attribution: "Energy-Charts.info (Fraunhofer ISE), CC BY 4.0.",
    licenceUrl: CC_BY,
    sourceUrl: "https://energy-charts.info",
    note: `Load on the whole national public grid of ${name}, about ${age} minutes old.${notCity}`,
  };
}

// ---- the one function ----------------------------------------------------------------------------

/**
 * Mongolia: the official NSO figures first. OWID's yearly total is left out beside them because it
 * is defined differently (generation adjusted for trade), and two different totals for the same
 * year would confuse; OWID's per person figure is kept. Without NSO, OWID answers alone.
 */
async function mongolia(city: string | null): Promise<PowerReading[]> {
  const [nso, owid] = await Promise.all([quiet(nsoReadings(city)), quiet(owidReadings("MN", city))]);
  if (!nso?.length) return owid ?? [];
  return [...nso, ...(owid ?? []).filter((r) => r.unit === "kWh per person")];
}

/** Never throws: a failed source is just not there. */
const quiet = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

/**
 * The best honest reading for a place, or null when nothing is known. Live load for the utility
 * or grid the city sits in comes first, then the national grid, then the yearly national figure.
 * The yearly national readings ride along in `also` beside a live one, labelled as their own.
 */
export async function powerFor(place: PowerPlace, now: Date = new Date()): Promise<PowerReading | null> {
  const cc = (place.country ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return null;
  const city = place.city?.trim() || null;

  const yearly = quiet(cc === "MN" ? mongolia(city) : owidReadings(cc, city));

  let live: Promise<PowerReading | null> = Promise.resolve(null);
  if (cc === "US") {
    const code = usAreaFor(city, place.region);
    if (code) live = quiet(eiaReading(code, city, now));
  } else if (EC_COUNTRIES.has(cc)) {
    live = quiet(ecReading(cc, city, now));
  }

  const [l, y] = await Promise.all([live, yearly]);
  const national = y ?? [];
  if (l) return { ...l, also: national };
  const [first, ...rest] = national;
  return first ? { ...first, also: rest } : null;
}
