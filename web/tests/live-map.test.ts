// LiveMap (MapLibre + OpenFreeMap): reading GET /api/transit, server render in every language, and the
// BusSheet that tells only what the feed says (plate, matched route, speed, heading, data age, stale).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { coordText, graphite, LiveMap, osmUrl, parseTransit } from "@/components/aspire/LiveMap";
import { age, BusSheet, compass, isStale } from "@/components/aspire/BusSheet";
import { LANGS } from "@/lib/lang";

// Shape returned by app/api/transit/route.ts (already parsed by lib/erdenet-transit).
const API = {
  vehicles: [{ id: "86715075", name: "0216 ОРХ", lat: 49.01636, lng: 104.0043283, speedKph: 22, heading: 161, updatedAt: "2026-11-21T00:55:54.000Z", routeId: "64" }],
  stations: [{ id: "s1", name: "Бүрэн бүст дэлгүүр", lat: 48.9853864192734, lng: 104.031658904291, routeIds: ["64"] }],
  paths: [{ name: "Баян Тал Эх", routeIds: ["64"], color: "#53DBD0", coords: [[49.03054, 104.05529], [49.031, 104.056]] }],
  routes: [{ id: "64", name: "Ч:3 БАЯН ТАЛ", short: "Ч:3", color: "#53DBD0" }],
  updatedAt: "2026-11-21T00:55:54.000Z",
  credit: "Орхон ТКХДТ",
};
const SYMBOLS = /[\u{2190}-\u{21FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]|\p{Extended_Pictographic}/u;

describe("parseTransit", () => {
  it("keeps the route's lists and timestamp", () => {
    const f = parseTransit(API);
    expect(f.stations[0]).toMatchObject({ id: "s1", lat: 48.9853864192734, lng: 104.031658904291 });
    expect(f.paths[0].coords[0]).toEqual([49.03054, 104.05529]);
    expect(f.vehicles[0]).toMatchObject({ routeId: "64", speedKph: 22, updatedAt: API.vehicles[0].updatedAt });
    expect(f.updatedAt).toBe(API.updatedAt);
  });

  it("rebases a bus's time on this device's clock when the server sends its age", () => {
    const now = Date.parse("2030-01-01T00:00:00Z");
    const f = parseTransit({ vehicles: [{ ...API.vehicles[0], ageS: 75 }] }, now);
    expect(f.vehicles[0].updatedAt).toBe("2029-12-31T23:58:45.000Z");
    expect(isStale(f.vehicles[0], now)).toBe(true);
  });

  it("turns junk into empty lists", () => {
    expect(parseTransit("<html>")).toEqual({ stations: [], paths: [], routes: [], vehicles: [], updatedAt: null });
    expect(parseTransit({ error: "unavailable" }).vehicles).toEqual([]);
  });
});

describe("LiveMap", () => {
  it("renders on the server with labelled controls in every language and no emojis", () => {
    for (const lang of LANGS) {
      const html = renderToString(createElement(LiveMap, { center: { lat: 49.03, lng: 104.04 }, lang, onClose: () => {} }));
      expect(html.match(/aria-label="[^"]+"/g)?.length).toBeGreaterThanOrEqual(5); // map, close, zoom in/out, locate
      expect(html).not.toMatch(SYMBOLS);
    }
    const mn = renderToString(createElement(LiveMap, { center: null, lang: "mn", erdenet: true, onClose: () => {} }));
    expect(mn).toContain('aria-label="Томруулах"');
    expect(mn).toContain('aria-label="Газрын зургийг хаах"');
    expect(mn).not.toContain("Замын хөдөлгөөн"); // no traffic toggle: OpenStreetMap has no live traffic
  });

  it("uses no Google Maps JS or browser key, and loads maplibre only when mounted", () => {
    const src = readFileSync(fileURLToPath(new URL("../components/aspire/LiveMap.tsx", import.meta.url)), "utf8");
    expect(src).not.toMatch(/maps\.googleapis|GOOGLE_MAPS_BROWSER_KEY|google-maps-loader/);
    expect(src).toContain('import("maplibre-gl")');
    expect(src).not.toMatch(/^import (?!type )[^"]*from "maplibre-gl"/m); // only `import type` statically
    expect(src).toContain("tiles.openfreemap.org/styles/fiord"); // legible streets ("dark" read as blank)
    // The same tile host, recoloured as the style arrives (never a second style request, never another host).
    expect(src).toMatch(/map\.setStyle\(STYLE_URL, \{\s*transformStyle:/);
    expect(src.match(/https:\/\/[a-z.]*openfreemap\.org/g)?.every((u) => /^https:\/\/(tiles\.)?openfreemap\.org$/.test(u))).toBe(true);
    expect(src).toContain("position: \"absolute\", inset: 0"); // maplibre CSS would otherwise make the map 0 px tall
    expect(src).toContain("OpenStreetMap</a>");
  });

  it("the 'you are here' radar ring animates transform and opacity of a plain element, never a circle in the SVG", () => {
    // A SMIL animation of the radius forced a layout on every frame for as long as the map was mounted;
    // a CSS animation of the circle still cost one on every frame the page drew (measured in Chrome).
    const src = readFileSync(fileURLToPath(new URL("../components/aspire/LiveMap.tsx", import.meta.url)), "utf8");
    const css = readFileSync(fileURLToPath(new URL("../components/aspire/mapsheets.css", import.meta.url)), "utf8");
    expect(src).not.toContain("attributeName=");
    expect(src).not.toMatch(/<animates/); // no SMIL tag in any marker
    expect(src).toContain(`const ring = still ? "" : '<span class="ms-radar"></span>';`);
    expect(src).not.toMatch(/<circle[^>]*animation:/);
    expect(src).not.toMatch(/<style>|@keyframes/); // the one animation lives in the stylesheet
    // One slow ring: 4 s, transform and opacity only, unseen at rest, held still off screen and under a sheet.
    expect(css).toContain("@keyframes ms-radar{from{transform:scale(.2);opacity:.8}to{transform:scale(1);opacity:0}}");
    expect(css.match(/animation: ms-radar [^;]*;/g)).toEqual(["animation: ms-radar 4s linear infinite;"]);
    expect(css).toMatch(/\.ms-radar \{[^}]*border-radius: 50%;\s*opacity: 0;\s*pointer-events: none;\s*\}/);
    expect(css).toMatch(/\.ms-map\[data-seen="false"\] \.ms-radar,\s*:root\[data-sheet="open"\] \.ms-radar \{\s*animation-play-state: paused;\s*\}/);
    expect(css).not.toMatch(/ms-radar[^{}]*\{[^}]*(width|height|top|left|margin)[^}]*\}\s*to/); // keyframes move nothing that lays out
  });

  it("recolours the provider's style to graphite and keeps its sources, filters and widths", () => {
    // The shape of the OpenFreeMap style (OpenMapTiles layer names), cut down to one layer of each kind.
    const style = {
      version: 8 as const,
      sources: { openmaptiles: { type: "vector" as const, url: "https://tiles.openfreemap.org/planet" } },
      glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      layers: [
        { id: "background", type: "background" as const, paint: { "background-color": "#45516E" } },
        { id: "water", type: "fill" as const, source: "openmaptiles", "source-layer": "water", paint: { "fill-color": "#38435C", "fill-opacity": 0.5 } },
        { id: "park", type: "fill" as const, source: "openmaptiles", "source-layer": "park", paint: { "fill-color": "hsl(204,17%,35%)", "fill-opacity": 0.3 } },
        { id: "building", type: "fill" as const, source: "openmaptiles", "source-layer": "building", paint: { "fill-color": "hsla(232,47%,18%,0.65)" } },
        { id: "waterway", type: "line" as const, source: "openmaptiles", "source-layer": "waterway", paint: { "line-color": "hsl(232,23%,28%)" } },
        { id: "highway_minor", type: "line" as const, source: "openmaptiles", "source-layer": "transportation", filter: ["==", ["get", "class"], "minor"] as ["==", ["get", string], string], paint: { "line-color": "hsl(224,22%,45%)", "line-width": 3 } },
        { id: "highway_major_casing", type: "line" as const, source: "openmaptiles", "source-layer": "transportation", paint: { "line-color": "hsl(224,22%,45%)" } },
        { id: "highway_major_inner", type: "line" as const, source: "openmaptiles", "source-layer": "transportation", paint: { "line-color": "#3C4357" } },
        { id: "highway_path", type: "line" as const, source: "openmaptiles", "source-layer": "transportation", paint: { "line-color": "hsl(211,29%,38%)" } },
        { id: "boundary_state", type: "line" as const, source: "openmaptiles", "source-layer": "boundary", paint: { "line-color": "hsla(195,47%,62%,0.26)" } },
        { id: "highway_name_other", type: "symbol" as const, source: "openmaptiles", "source-layer": "transportation_name", layout: { "text-field": "{name}" }, paint: { "text-color": "hsl(223,31%,61%)", "text-halo-color": "hsl(232,9%,23%)" } },
        { id: "place_city", type: "symbol" as const, source: "openmaptiles", "source-layer": "place", layout: { "text-field": "{name}" }, paint: { "text-color": "hsl(195,25%,76%)" } },
      ],
    };
    const out = graphite(style);
    const paint = (id: string) => (out.layers.find((l) => l.id === id) as { paint: Record<string, unknown> }).paint;
    expect(paint("background")).toEqual({ "background-color": "#0d0d0d" }); // land
    expect(paint("water")).toEqual({ "fill-color": "#050505" });
    expect(paint("waterway")["line-color"]).toBe("#050505");
    expect(paint("park")).toEqual({ "fill-color": "#111111", "fill-opacity": 0.3 });
    expect(paint("building")["fill-color"]).toBe("#181818");
    // Roads: off-white at a low alpha, main roads strongest, paths faintest; the width is the provider's.
    expect(paint("highway_major_inner")["line-color"]).toBe("rgba(221,221,221,0.58)");
    expect(paint("highway_minor")).toEqual({ "line-color": "rgba(221,221,221,0.3)", "line-width": 3 });
    expect(paint("highway_path")["line-color"]).toBe("rgba(221,221,221,0.2)");
    expect(paint("highway_major_casing")["line-color"]).toBe("#050505");
    expect(paint("boundary_state")["line-color"]).toBe("rgba(221,221,221,0.3)");
    // Labels: muted, on a black halo.
    expect(paint("highway_name_other")).toMatchObject({ "text-color": "#8f8f8f", "text-halo-color": "#050505" });
    expect(paint("place_city")).toMatchObject({ "text-color": "#a8a8a8", "text-halo-color": "#050505" });
    // No colour of the provider's is left, and nothing but paint changed.
    expect(JSON.stringify(out)).not.toMatch(/hsl|#45516E|#38435C|#3C4357/i);
    expect(out.sources).toBe(style.sources);
    expect(out.layers.map((l) => l.id)).toEqual(style.layers.map((l) => l.id));
    expect((out.layers[5] as { filter?: unknown }).filter).toEqual(style.layers[5].filter);
    expect(style.layers[0].paint["background-color"]).toBe("#45516E"); // the input is not changed
  });

  it("writes the centre as a fixed-width mono line", () => {
    expect(coordText(49.03331, 104.08329, 15)).toBe("49.0333°N 104.0833°E Z15.0");
    expect(coordText(-33.8688, -70.6693, 12.34)).toBe("33.8688°S 70.6693°W Z12.3");
  });

  it("a typed city is its centre, not the person: wider view, no 'you are here' mark, no distances", () => {
    const src = readFileSync(fileURLToPath(new URL("../components/aspire/LiveMap.tsx", import.meta.url)), "utf8");
    expect(src).toContain('const precise = locatedBy == null || locatedBy === "device";');
    expect(src).toContain("const me = gps ?? (precise ? center : null);");
    expect(src).toContain("const zoomFor = precise ? ZOOM_PERSON : ZOOM_PLACE;");
    expect(src).toMatch(/const ZOOM_PERSON = 15;\s*const ZOOM_PLACE = 12;/);
    expect(src).toMatch(/useMarkers\(gm, \(ml\) => \{\s*if \(!me\) return \[\];/);
    expect(src).toContain("{me && <span");
  });

  it("links the fallback to OpenStreetMap at the person's position", () => {
    expect(osmUrl({ lat: 49.03, lng: 104.04 })).toBe("https://www.openstreetmap.org/?mlat=49.03000&mlon=104.04000#map=16/49.03000/104.04000");
    expect(osmUrl(null)).toBe("https://www.openstreetmap.org/");
  });
});

describe("BusSheet", () => {
  const bus = API.vehicles[0];
  const route = API.routes[0];

  it("turns a heading into a compass word in every language", () => {
    expect(compass(0, "en")).toBe("north");
    expect(compass(161, "en")).toBe("south");
    expect(compass(359, "en")).toBe("north");
    expect(compass(225, "ru")).toBe("на юго-запад");
    for (const lang of LANGS) expect(compass(90, lang)).toBeTruthy();
  });

  it("says how old a position is and marks it stale after 60 s", () => {
    const t = Date.parse(bus.updatedAt);
    expect(age(bus.updatedAt, t + 12_000, "en")).toBe("12 s ago");
    expect(age(bus.updatedAt, t + 185_000, "en")).toBe("3 min ago");
    expect(age(bus.updatedAt, t + 3 * 3600_000, "en")).toBe("3 h ago");
    expect(isStale(bus, t + 59_000)).toBe(false);
    expect(isStale(bus, t + 61_000)).toBe(true);
    expect(isStale({ updatedAt: "garbage" }, t)).toBe(true);
    expect(age("garbage", t, "en")).toBe("unknown");
  });

  it("shows plate, matched route, speed, heading, the stale warning and the credit, and nothing invented", () => {
    for (const lang of LANGS) {
      const html = renderToString(createElement(BusSheet, { bus: { ...bus, updatedAt: "2020-01-01T00:00:00.000Z" }, route, lang })).replace(/<!-- -->/g, "");
      expect(html).toContain("0216 ОРХ");
      expect(html).toMatch(/>Ч:3<\/span><span>БАЯН ТАЛ</); // short code once, then the destination

      expect(html).toMatch(/22 (km\/h|км\/ц|公里\/小时|км\/ч)/);
      expect(html).toContain("161°");
      expect(html).toContain("Орхон ТКХДТ");
      expect(html).toContain('role="status"'); // years old: stale warning
      expect(html).not.toMatch(SYMBOLS);
      expect(html).not.toMatch(/\bETA\b|arriv/i);
    }
    const unknown = renderToString(createElement(BusSheet, { bus: { ...bus, routeId: null }, route: null, lang: "en" }));
    expect(unknown).toContain("Not identified");
    // Missing speed: "unknown", not 0; a stopped bus shows no direction of travel.
    const blank = renderToString(createElement(BusSheet, { bus: { ...bus, speedKph: null, heading: null }, route, lang: "en" })).replace(/<!-- -->/g, "");
    expect(blank).toContain(">unknown<");
    expect(blank).not.toContain("0 km/h");
    expect(blank).not.toContain("Heading");
    const parked = renderToString(createElement(BusSheet, { bus: { ...bus, speedKph: 0 }, route, lang: "en" })).replace(/<!-- -->/g, "");
    expect(parked).toContain("0 km/h");
    expect(parked).not.toContain("161°");
    const down = renderToString(createElement(BusSheet, { bus: { ...bus, updatedAt: new Date().toISOString() }, route, lang: "en", feedDown: true }));
    expect(down).toContain("live feed is not answering");
  });
});
