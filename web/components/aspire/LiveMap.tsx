"use client";

// The live map: MapLibre GL with OpenFreeMap vector tiles (OpenStreetMap data, no key, full map in every
// country), the person, stops and taxis; in Erdenet also the city's live buses and route paths from
// /api/transit (proxy of Орхон ТКХДТ's public feed). maplibre-gl itself is fetched only when the map mounts.
// Without WebGL or tiles: a list of the nearest stops plus an OpenStreetMap link.
//
// The map is an instrument: the provider's style recoloured to graphite (near-black land, black water,
// off-white roads, muted labels), routes and buses in the one orange, the person as a crosshair with a
// slow radar ring, square hairline controls, a telemetry tag and the centre's coordinates in mono.

import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState, type CSSProperties, type DependencyList } from "react";
import type { GeoJSONSource, Map as MlMap, Marker, StyleSpecification } from "maplibre-gl";
import { LocateFixed, Minus, Phone, Plus, X } from "lucide-react";
import type { Lang } from "@/lib/lang";
import type { Arrival, Path, Route, Station, Vehicle } from "@/lib/erdenet-transit";
import { Brackets, Live } from "@/components/v6/hud";
import { useStill } from "@/lib/display-prefs";
import { ERDENET_CENTER, ERDENET_CREDIT, haversineKm, type LatLng, UB_CREDIT } from "@/lib/geo";
import { cn } from "@/lib/utils";
import { age, BusSheet, isStale } from "./BusSheet";

type Key = "buses" | "title" | "zoomIn" | "zoomOut" | "locate" | "close" | "closeSheet" | "unavailable" | "open" | "you" | "stop" | "taxi" | "bus" | "stale" | "call" | "approx" | "min" | "noBus" | "live" | "down" | "nearest" | "wheel" | "touch" | "loading" | "data" | "atStop" | "approxPos" | "liveGps" | "vehicle" | "vehicles";
const T: Record<Lang, Record<Key, string>> = {
  en: { buses: "buses", title: "Live map", zoomIn: "Zoom in", zoomOut: "Zoom out", locate: "My location", close: "Close map", closeSheet: "Close", unavailable: "The live map is not available on this device right now.", open: "Open in OpenStreetMap", you: "You are here", stop: "Stop", taxi: "Taxi", bus: "Bus", stale: "position over a minute old", call: "Call", approx: "approx.", min: "min", noBus: "No bus is heading here right now.", live: "buses live", down: "live bus feed not answering", nearest: "Nearest stops", wheel: "Use {k} + scroll to zoom the map", touch: "Use two fingers to move the map", loading: "Loading map", data: "Data", atStop: "Shown at the stop it is at or near, not an exact position.", approxPos: "Approximate position from BVG/VBB data.", liveGps: "Live GPS", vehicle: "Vehicle", vehicles: "vehicles" },
  mn: { buses: "автобус", title: "Шууд газрын зураг", zoomIn: "Томруулах", zoomOut: "Жижигрүүлэх", locate: "Миний байршил", close: "Газрын зургийг хаах", closeSheet: "Хаах", unavailable: "Энэ төхөөрөмж дээр шууд газрын зураг одоогоор ажиллахгүй байна.", open: "OpenStreetMap-д нээх", you: "Та энд байна", stop: "Буудал", taxi: "Такси", bus: "Автобус", stale: "байршил нэг минутаас хуучин", call: "Залгах", approx: "ойролцоогоор", min: "мин", noBus: "Одоогоор энэ буудал руу явж буй автобус алга.", live: "автобус шууд", down: "автобусны шууд мэдээлэл ирэхгүй байна", nearest: "Ойрын буудлууд", wheel: "Газрын зургийг томруулахдаа {k} + гүйлгэлт ашиглана уу", touch: "Газрын зургийг хоёр хуруугаар хөдөлгөнө үү", loading: "Газрын зураг ачаалж байна", data: "Мэдээлэл", atStop: "Яг байршил биш: автобусыг байгаа эсвэл ойрхон буудал дээр нь харуулав.", approxPos: "BVG/VBB-ийн мэдээллээр тооцсон ойролцоо байршил.", liveGps: "Шууд GPS", vehicle: "Тээврийн хэрэгсэл", vehicles: "тээврийн хэрэгсэл" },
  zh: { buses: "辆公交车", title: "实时地图", zoomIn: "放大", zoomOut: "缩小", locate: "我的位置", close: "关闭地图", closeSheet: "关闭", unavailable: "此设备暂时无法显示实时地图。", open: "在 OpenStreetMap 中打开", you: "您在这里", stop: "车站", taxi: "出租车", bus: "公交车", stale: "位置已超过一分钟", call: "拨打", approx: "约", min: "分钟", noBus: "目前没有公交车开往此站。", live: "辆公交车实时", down: "公交实时数据没有响应", nearest: "附近车站", wheel: "按住 {k} 并滚动以缩放地图", touch: "请用两根手指移动地图", loading: "正在加载地图", data: "数据", atStop: "显示在其所在或附近的车站，并非精确位置。", approxPos: "根据 BVG/VBB 数据推算的大致位置。", liveGps: "实时 GPS", vehicle: "车辆", vehicles: "辆车" },
  ru: { buses: "автобусов", title: "Живая карта", zoomIn: "Приблизить", zoomOut: "Отдалить", locate: "Моё местоположение", close: "Закрыть карту", closeSheet: "Закрыть", unavailable: "Живая карта сейчас недоступна на этом устройстве.", open: "Открыть в OpenStreetMap", you: "Вы здесь", stop: "Остановка", taxi: "Такси", bus: "Автобус", stale: "позиции больше минуты", call: "Позвонить", approx: "примерно", min: "мин", noBus: "Сейчас к этой остановке не едет ни один автобус.", live: "автобусов онлайн", down: "онлайн-данные автобусов не отвечают", nearest: "Ближайшие остановки", wheel: "Чтобы изменить масштаб, используйте {k} + прокрутку", touch: "Перемещайте карту двумя пальцами", loading: "Загрузка карты", data: "Данные", atStop: "Показан на остановке, у которой он находится, а не точное положение.", approxPos: "Приблизительное положение по данным BVG/VBB.", liveGps: "GPS в реальном времени", vehicle: "Транспорт", vehicles: "ед. транспорта" },
  de: { buses: "Busse", title: "Live-Karte", zoomIn: "Vergrößern", zoomOut: "Verkleinern", locate: "Mein Standort", close: "Karte schließen", closeSheet: "Schließen", unavailable: "Die Live-Karte ist auf diesem Gerät gerade nicht verfügbar.", open: "In OpenStreetMap öffnen", you: "Sie sind hier", stop: "Haltestelle", taxi: "Taxi", bus: "Bus", stale: "Position älter als eine Minute", call: "Anrufen", approx: "ca.", min: "Min.", noBus: "Gerade fährt kein Bus zu dieser Haltestelle.", live: "Busse live", down: "Live-Busdaten antworten nicht", nearest: "Nächste Haltestellen", wheel: "Zum Zoomen {k} + Scrollen verwenden", touch: "Die Karte mit zwei Fingern bewegen", loading: "Karte wird geladen", data: "Daten", atStop: "An der Haltestelle gezeigt, an oder nahe der er ist, keine genaue Position.", approxPos: "Ungefähre Position aus BVG/VBB-Daten.", liveGps: "Live-GPS", vehicle: "Fahrzeug", vehicles: "Fahrzeuge" },
};

// Literal colours: the map's canvas and its markers cannot read CSS variables. They are the app's tokens.
const ACCENT = "#fc4f00";
const INK = "#dddddd";
const STALE = "#8f8f8f";
const OUTLINE = "#050505";
const LAND = "#0d0d0d";
const WATER = "#050505";
/** Off-white at a low alpha: how every road is drawn. */
const ink = (alpha: number) => `rgba(221,221,221,${alpha})`;
// "fiord" for its layers: it draws every street ("dark" left most of them out and read as a broken
// map). Its colours are replaced by graphite() before the first frame.
const DEFAULT_STYLE = "https://tiles.openfreemap.org/styles/fiord";
const STYLE_URL = /^https:\/\/[^\s]+$/.test(process.env.NEXT_PUBLIC_MAP_STYLE_URL ?? "") ? process.env.NEXT_PUBLIC_MAP_STYLE_URL! : DEFAULT_STYLE;
// Same string as OpenFreeMap's tiles carry, so MapLibre shows it once; kept for any configured style.
const ATTRIBUTION = '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>';
const LABEL_LANG: Record<Lang, string> = { mn: "mn", zh: "zh", en: "en", ru: "ru", de: "de" };

/* ---------- Graphite: the provider's style in the app's colours ---------- */

type AnyLayer = { id: string; type: string; "source-layer"?: string; paint?: Record<string, unknown> };

/** How strongly a road is drawn, by what its layer says it is. Main roads read first, paths last. */
function roadAlpha(key: string): number {
  if (/motorway|trunk|major|primary|runway/.test(key)) return 0.58;
  if (/secondary|tertiary/.test(key)) return 0.42;
  if (/path|track|pier|rail|transit|service|taxiway|ferry/.test(key)) return 0.2;
  return 0.3;
}

/**
 * The same style with every colour replaced: land #0d0d0d, water #050505, roads off-white at a low
 * alpha, labels muted with a black halo. Only paint colours change; sources, tiles, filters, widths
 * and the zoom ranges stay the provider's, so the map shows exactly what it showed before. Layers
 * are told apart by their type and by the words in their id and source layer (OpenMapTiles names),
 * which also covers any other style set through NEXT_PUBLIC_MAP_STYLE_URL.
 */
export function graphite(style: StyleSpecification): StyleSpecification {
  const layers = (style.layers as AnyLayer[]).map((l) => {
    const key = `${l.id} ${l["source-layer"] ?? ""}`.toLowerCase();
    const paint: Record<string, unknown> = { ...l.paint };
    const water = /water|ocean|sea|lake|river/.test(key);
    if (l.type === "background") paint["background-color"] = LAND;
    else if (l.type === "fill") {
      // A pattern would win over the colour and bring the provider's own colours back.
      delete paint["fill-pattern"];
      delete paint["fill-outline-color"];
      paint["fill-color"] = water ? WATER : /building/.test(key) ? "#181818" : /road|pier|transportation|aeroway/.test(key) ? "#141414" : "#111111";
      if (water) delete paint["fill-opacity"];
    } else if (l.type === "line") {
      delete paint["line-pattern"];
      delete paint["line-gradient"];
      paint["line-color"] = water
        ? WATER
        : /boundary|admin/.test(key)
          ? ink(0.3)
          : /casing/.test(key)
            ? OUTLINE
            : /park|landuse|landcover/.test(key)
              ? ink(0.08)
              : ink(roadAlpha(key));
    } else if (l.type === "symbol") {
      paint["text-color"] = /place|country|state|continent|city/.test(key) ? "#a8a8a8" : "#8f8f8f";
      paint["text-halo-color"] = OUTLINE;
      paint["text-halo-width"] = 1;
      paint["text-halo-blur"] = 0;
      paint["icon-opacity"] = 0.55;
    } else if (l.type === "fill-extrusion") paint["fill-extrusion-color"] = "#181818";
    else if (l.type === "circle") paint["circle-color"] = ink(0.5);
    else if (l.type === "raster") {
      paint["raster-saturation"] = -1;
      paint["raster-brightness-max"] = 0.35;
    }
    return { ...l, paint };
  });
  return { ...style, layers } as StyleSpecification;
}

/** "49.0333°N 104.0833°E Z15.0": the map centre, for the readout. */
export function coordText(lat: number, lng: number, zoom: number): string {
  return `${Math.abs(lat).toFixed(4)}°${lat >= 0 ? "N" : "S"} ${Math.abs(lng).toFixed(4)}°${lng >= 0 ? "E" : "W"} Z${zoom.toFixed(1)}`;
}

/* ---------- Erdenet feed: GET /api/transit (already validated server-side by lib/erdenet-transit) ---------- */

interface TransitFeed { stations: Station[]; paths: Path[]; routes: Route[]; vehicles: Vehicle[]; updatedAt: string | null }
const arr = <X,>(x: unknown): X[] => (Array.isArray(x) ? (x as X[]) : []);
/** When the server sends ageS (seconds since the bus's own fix), updatedAt is rebased on this device's clock, so
 *  "updated N s ago" and the stale mark stay true even if the phone's clock is off. */
export function parseTransit(json: unknown, now = Date.now()): TransitFeed {
  const o = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const vehicles = arr<Vehicle & { ageS?: unknown }>(o.vehicles).map((v) =>
    typeof v.ageS === "number" && v.ageS >= 0 ? { ...v, updatedAt: new Date(now - v.ageS * 1000).toISOString() } : v);
  return { stations: arr(o.stations), paths: arr(o.paths), routes: arr(o.routes), vehicles, updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : null };
}

/** maplibre-gl, bundled; the UMD build may come through as `default` only. */
const loadMaplibre = (): Promise<Ml> =>
  import("maplibre-gl").then((mod) => ((mod as unknown as { default?: Ml }).default ?? mod) as Ml);

/** Starts fetching maplibre-gl ahead of the first map (idle time, or a finger landing on a Map button). */
export const prefetchMap = () => loadMaplibre().catch(() => null);

export function osmUrl(at: LatLng | null): string {
  return at ? `https://www.openstreetmap.org/?mlat=${at.lat.toFixed(5)}&mlon=${at.lng.toFixed(5)}#map=16/${at.lat.toFixed(5)}/${at.lng.toFixed(5)}` : "https://www.openstreetmap.org/";
}

const webgl = () => {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
};

/* ---------- Component ---------- */

type Sel =
  | { kind: "stop"; id?: string; name: string; routes: string[] }
  | { kind: "taxi"; name: string; phone: string | null }
  | { kind: "bus"; name: string; last: Vehicle }; // last: shown (ageing) if the feed stops reporting this bus

interface LiveMapProps {
  center: LatLng | null;
  lang: Lang;
  stops?: { name: string; lat: number; lng: number }[];
  taxis?: { name: string; lat: number; lng: number; phone: string | null }[];
  erdenet?: boolean;
  /** Ulaanbaatar: U Money's open tracker (/api/transit?city=ub). Buses are shown AT stops, never as a GPS fix. */
  ub?: boolean;
  /** Berlin and Brandenburg: transport.rest (/api/transit?city=vbb). Vehicles there are approximate positions, never GPS. */
  berlin?: boolean;
  /** Elsewhere: real GPS from open GTFS-realtime feeds, where one covers the map (/api/transit?city=gtfs). */
  openGps?: boolean;
  /**
   * Where `center` came from. A typed city (or the network's guess) is the place's centre, not the
   * person: the map then opens wide enough to show the town and draws no "you are here" mark until
   * the person asks for their own position. Left out: `center` is taken as the person's position.
   */
  locatedBy?: "device" | "city" | "network" | null;
  className?: string;
  onClose?: () => void;
  fullscreen?: boolean;
}

/** Street level around a person; the whole town around a place's centre (which may sit on open ground). */
const ZOOM_PERSON = 15;
const ZOOM_PLACE = 12;

type Ml = typeof import("maplibre-gl");
type Gm = { ml: Ml; map: MlMap };

const btn = "ms-ctl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const glass = "ms-glass";
const top = "top-[max(0.75rem,env(safe-area-inset-top))]";
const pinCls = "grid size-12 cursor-pointer place-items-center focus-visible:outline-2 focus-visible:outline-accent";
const tel = (p: string | null) => (p && /^\+?[\d\s()-]{3,20}$/.test(p) ? p.replace(/[^\d+]/g, "") : null);

/** A marker element: a 48 px button (when tappable) around a static SVG. Text goes in via attributes only. */
function pin(label: string, svg: string, onTap?: () => void): HTMLElement {
  const el = document.createElement(onTap ? "button" : "div");
  el.className = pinCls;
  el.setAttribute("aria-label", label);
  if (!onTap) el.setAttribute("role", "img");
  else {
    el.setAttribute("type", "button");
    el.addEventListener("click", (e) => { e.stopPropagation(); onTap(); });
  }
  el.innerHTML = svg;
  return el;
}
const ARROW = '<svg width="22" height="22" viewBox="-11 -11 22 22" aria-hidden="true"><path d="M0 -10L7 7L0 3L-7 7Z" fill="currentColor" stroke="#050505" stroke-width="1.5"/></svg>';
/** A bus standing still, or with no heading in the feed: a dot, so no direction is claimed. */
const STOPPED = '<svg width="16" height="16" viewBox="-8 -8 16 16" aria-hidden="true"><circle r="6" fill="currentColor" stroke="#050505" stroke-width="1.5"/></svg>';

/** Adds markers while the map exists and removes them when deps change or on unmount. */
function useMarkers(gm: Gm | null, make: (ml: Ml) => Marker[], deps: DependencyList) {
  useEffect(() => {
    if (!gm) return;
    const ms = make(gm.ml);
    ms.forEach((m) => m.addTo(gm.map));
    return () => ms.forEach((m) => m.remove());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gm, ...deps]);
}

/** Street and place labels in the person's language where OpenStreetMap has it, else the local name. */
function localize(map: MlMap, lang: Lang) {
  const field = ["coalesce", ["get", `name:${LABEL_LANG[lang]}`], ["get", "name"]];
  for (const l of map.getStyle()?.layers ?? []) {
    if (l.type === "symbol" && /name/.test(JSON.stringify(map.getLayoutProperty(l.id, "text-field") ?? ""))) map.setLayoutProperty(l.id, "text-field", field);
  }
}

export function LiveMap({ center, lang, stops = [], taxis = [], erdenet = false, ub = false, berlin = false, openGps = false, locatedBy, className, onClose, fullscreen = false }: LiveMapProps) {
  const t = T[lang] ?? T.en;
  const box = useRef<HTMLDivElement>(null);
  const mapEl = useRef<HTMLDivElement>(null);
  const sheetClose = useRef<HTMLButtonElement>(null);
  const [gm, setGm] = useState<Gm | null>(null);
  const [failed, setFailed] = useState(false);
  const [feed, setFeed] = useState<TransitFeed | null>(null);
  // Who to credit for an open city's feed (the server names it with each answer).
  const [feedCredit, setFeedCredit] = useState("");
  const [feedDown, setFeedDown] = useState(false);
  // Time of the last poll, ok or not: re-judges staleness even when the feed sends nothing new.
  const [polled, setPolled] = useState(0);
  const [sel, setSel] = useState<Sel | null>(null);
  const [eta, setEta] = useState<Arrival[] | "down" | null>(null);
  // Announced once per opened stop (later polls would re-read the whole list every 10 s).
  const [etaNote, setEtaNote] = useState("");
  const announced = useRef<string | undefined>(undefined);
  const [gps, setGps] = useState<LatLng | null>(null); // fresh fix from the "my location" button
  const here = gps ?? center;
  // Whether `center` is the person. A typed city's centre is not: no mark is drawn there.
  const precise = locatedBy == null || locatedBy === "device";
  const me = gps ?? (precise ? center : null);
  const zoomFor = precise ? ZOOM_PERSON : ZOOM_PLACE;
  const coordEl = useRef<HTMLSpanElement>(null);
  const hairX = useRef<HTMLSpanElement>(null);
  const hairY = useRef<HTMLSpanElement>(null);
  // The person moved the map themselves: nothing reframes it for them after that.
  const touched = useRef(false);
  const framed = useRef(false);
  const still = useStill();
  const open = (s: Sel) => {
    setEta(null); setEtaNote(""); announced.current = undefined; setSel(s);
    // Keep the tapped bus in view above the sheet (which covers up to 60% of the map).
    if (s.kind === "bus" && gm) gm.map.easeTo({ center: [s.last.lng, s.last.lat], padding: { top: 0, left: 0, right: 0, bottom: (box.current?.clientHeight ?? 0) * 0.6 }, duration: still ? 0 : 500 });
  };
  /** How an open city's vehicle position is known, in words: GPS only when the feed is GPS. */
  const howKnown = (v: Vehicle): string => {
    const p = (v as { position?: unknown }).position;
    const by = (v as { credit?: unknown }).credit;
    return p === "gps" ? `${t.liveGps}${typeof by === "string" && by ? `: ${by}` : ""}` : p === "approximate" ? t.approxPos : "";
  };
  // Map event handlers are bound once; they read the latest feed and opener through these.
  const feedRef = useRef(feed);
  const openRef = useRef(open);
  const gmRef = useRef(gm);
  const hereRef = useRef(here);
  useEffect(() => { feedRef.current = feed; openRef.current = open; gmRef.current = gm; hereRef.current = here; });
  const centredAt = useRef<LatLng | null>(null);

  // Load once; the map lives as long as this component. Centring is the effect below.
  useEffect(() => {
    let off = false;
    let map: MlMap | null = null;
    if (!webgl()) { setFailed(true); return; }
    loadMaplibre().then((ml) => {
      if (off || !mapEl.current) return;
      const start = center ?? (erdenet ? ERDENET_CENTER : null);
      const wheel = (k: string) => t.wheel.replace("{k}", k);
      map = new ml.Map({
        container: mapEl.current,
        center: start ? [start.lng, start.lat] : [0, 20],
        zoom: start ? (center ? zoomFor : 13) : 2,
        // Inline (tablets too): two fingers pan, so a one-finger swipe still scrolls the page.
        cooperativeGestures: !fullscreen,
        attributionControl: { compact: false, customAttribution: ATTRIBUTION },
        locale: { "Map.Title": t.title, "CooperativeGesturesHandler.WindowsHelpText": wheel("Ctrl"), "CooperativeGesturesHandler.MacHelpText": wheel("Cmd"), "CooperativeGesturesHandler.MobileHelpText": t.touch },
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        maxPitch: 0,
        // Vector tiles at 3x cost a lot of fill on phones; 2x looks the same.
        pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      });
      // The style is set here, not in the options, so that it can be recoloured as it arrives: the
      // provider's own colours are never painted. If the recolouring ever fails the style is used as it is.
      map.setStyle(STYLE_URL, {
        transformStyle: (_previous, next) => {
          try {
            return graphite(next);
          } catch {
            return next;
          }
        },
      });
      map.touchZoomRotate.disableRotation();
      for (const ev of ["dragstart", "wheel", "touchstart"] as const) map.on(ev, () => { touched.current = true; });
      if (start && center) centredAt.current = center;
      let loaded = false;
      // The style itself unreachable before first paint (tile errors carry a sourceId and are survivable).
      map.on("error", (e) => { if (!loaded && !off && !(e as { sourceId?: string }).sourceId) setFailed(true); });
      map.on("load", () => {
        loaded = true;
        if (off || !map) return;
        map.addSource("paths", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
        map.addSource("stations", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
        map.addLayer({ id: "paths", type: "line", source: "paths", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ACCENT, "line-width": 3, "line-opacity": 0.8 } });
        // Stops shrink as the view widens: a whole town on a phone screen would otherwise be one white blob.
        map.addLayer({
          id: "stations",
          type: "circle",
          source: "stations",
          paint: {
            "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 1.5, 12, 2.5, 14, 4.5],
            "circle-color": INK,
            "circle-stroke-color": OUTLINE,
            "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 10, 0.5, 12, 1, 14, 2],
          },
        });
        // An invisible 44 px target around each stop: the 10 px dot alone is too small for a finger.
        map.addLayer({ id: "stations-hit", type: "circle", source: "stations", paint: { "circle-radius": 22, "circle-opacity": 0, "circle-stroke-width": 0 } });
        map.on("click", "stations-hit", (e) => {
          const s = feedRef.current?.stations.find((x) => x.id === e.features?.[0]?.properties?.id);
          if (s) openRef.current({ kind: "stop", id: s.id, name: s.name, routes: s.routeIds.flatMap((id) => feedRef.current?.routes.find((r) => r.id === id)?.short ?? []) });
        });
        map.on("mouseenter", "stations-hit", () => { if (map) map.getCanvas().style.cursor = "pointer"; });
        map.on("mouseleave", "stations-hit", () => { if (map) map.getCanvas().style.cursor = ""; });
        setGm({ ml, map });
      });
    }).catch(() => { if (!off) setFailed(true); });
    return () => { off = true; map?.remove(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { if (gm) localize(gm.map, lang); }, [gm, lang]);

  // Centre on the person once the position is known, and again only when it moves more than 1 km
  // (city changed), so periodic position updates do not yank the map while it is being panned.
  useEffect(() => {
    if (!gm || !center || (centredAt.current && haversineKm(centredAt.current, center) < 1)) return;
    centredAt.current = center;
    framed.current = false;
    gm.map.easeTo({ center: [center.lng, center.lat], zoom: zoomFor, duration: still ? 0 : 800 });
  }, [gm, center, still, zoomFor]);

  // The centre's coordinates and the zoom, written straight into the readout as the map moves: no
  // React state, so a pan or a fly renders nothing.
  useEffect(() => {
    if (!gm) return;
    const write = () => {
      // While the pointer aims at a spot the readout is that spot's; the centre returns when it leaves.
      if (box.current?.dataset.aim) return;
      const c = gm.map.getCenter().wrap();
      if (coordEl.current) coordEl.current.textContent = coordText(c.lat, c.lng, gm.map.getZoom());
    };
    write();
    gm.map.on("move", write);
    return () => { gm.map.off("move", write); };
  }, [gm]);

  // The pointer's crosshair: two hairlines moved by transform from the map's own mouse events (it
  // already knows the pointer's place in the box, so nothing is measured here), and the readout shows
  // the coordinates under the pointer instead of the centre's. Mouse only, never in still mode, and
  // unseen while the map is being dragged.
  useEffect(() => {
    const el = box.current;
    if (!gm || !el || still || !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    const { map } = gm;
    let dragging = false;
    const aim = (e: { point: { x: number; y: number }; lngLat: { lat: number; lng: number } }) => {
      if (dragging) return;
      if (hairX.current) hairX.current.style.transform = `translate3d(${Math.round(e.point.x)}px,0,0)`;
      if (hairY.current) hairY.current.style.transform = `translate3d(0,${Math.round(e.point.y)}px,0)`;
      if (coordEl.current) coordEl.current.textContent = coordText(e.lngLat.lat, e.lngLat.lng, map.getZoom());
      el.dataset.aim = "on";
    };
    const rest = () => {
      delete el.dataset.aim;
      const c = map.getCenter().wrap();
      if (coordEl.current) coordEl.current.textContent = coordText(c.lat, c.lng, map.getZoom());
    };
    const grab = () => { dragging = true; delete el.dataset.aim; };
    const drop = () => { dragging = false; };
    map.on("mousemove", aim);
    map.on("mouseout", rest);
    map.on("dragstart", grab);
    map.on("dragend", drop);
    return () => {
      map.off("mousemove", aim);
      map.off("mouseout", rest);
      map.off("dragstart", grab);
      map.off("dragend", drop);
      delete el.dataset.aim;
    };
  }, [gm, still]);

  // Whether the map is on screen, as an attribute: the radar ring's animation holds still while it is not.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => { el.dataset.seen = String(e.isIntersecting); });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // Erdenet buses: poll every 10 s, only while the map is on screen and the tab is visible. The network
  // (stations, paths, routes) comes once; later polls ask for vehicles only (?live=1).
  // Ulaanbaatar: the stops, lines and buses near the map's centre, every 30 s (the server refreshes each
  // line at most once a minute). Whole picture each time: which lines are near can change.
  const ubAt = ub && center ? `${center.lat.toFixed(3)},${center.lng.toFixed(3)}` : null;
  useEffect(() => {
    if (!ubAt) return;
    const [lat, lng] = ubAt.split(",");
    let off = false, timer = 0;
    let ctl: AbortController | null = null;
    const tick = async () => {
      clearTimeout(timer);
      if (off) return;
      if (document.visibilityState === "visible") {
        ctl = new AbortController();
        try {
          const r = await fetch(`/api/transit?city=ub&lat=${lat}&lng=${lng}`, { signal: ctl.signal, cache: "no-store" });
          if (r.ok) {
            const f = parseTransit(await r.json());
            // Source quiet: keep what is drawn (never an empty map that reads as "no buses").
            setFeed((prev) => (f.stations.length || !prev ? f : prev));
            setFeedDown(!f.stations.length);
          }
        } catch {
          if (!ctl.signal.aborted) setFeedDown(true);
        }
        if (!off) setPolled(Date.now());
      }
      if (!off) timer = window.setTimeout(tick, 30_000);
    };
    tick();
    return () => { off = true; clearTimeout(timer); ctl?.abort(); };
  }, [ubAt]);

  // Berlin and Brandenburg (transport.rest): the stops and vehicles around the map's centre; elsewhere the
  // GPS vehicles of the open GTFS-realtime feeds covering it. Every 30 s and after the map is moved (the
  // server shares each answer for 30 s). Each vehicle says how its position is known (position:
  // "approximate" or "gps"), which its sheet and the screen reader are told. Where no open feed covers the
  // map (covered: false), nothing is drawn and the map is asked again only after it is moved.
  const openCity = erdenet || ub ? null : berlin ? "vbb" : openGps ? "gtfs" : null;
  useEffect(() => {
    if (!openCity) return;
    let off = false, timer = 0, last = 0, idle = false;
    let ctl: AbortController | null = null;
    const tick = async () => {
      clearTimeout(timer);
      if (off) return;
      const c = gmRef.current?.map.getCenter().wrap();
      const at = c ? { lat: c.lat, lng: c.lng } : hereRef.current;
      if (at && document.visibilityState === "visible") {
        last = Date.now();
        ctl?.abort();
        const mine = (ctl = new AbortController());
        try {
          const r = await fetch(`/api/transit?city=${openCity}&lat=${at.lat.toFixed(3)}&lng=${at.lng.toFixed(3)}`, { signal: mine.signal, cache: "no-store" });
          if (r.ok) {
            const j = await r.json();
            const f = parseTransit(j);
            if (j?.covered === false) {
              idle = true;
              setFeed(null);
              setFeedCredit("");
            } else {
              idle = false;
              // Source quiet: keep what is drawn (never an empty map that reads as "nothing runs here").
              setFeed((prev) => (f.stations.length || f.vehicles.length || !prev ? f : prev));
              if (typeof j?.credit === "string") setFeedCredit(j.credit.slice(0, 200));
            }
          }
        } catch {
          // Aborted by a newer poll, or the network: the last picture stays, and each vehicle still ages.
        }
        if (!off) setPolled(Date.now());
      }
      if (!off && !idle) timer = window.setTimeout(tick, 30_000);
    };
    const moved = () => { if (Date.now() - last > 8_000) tick(); };
    gm?.map.on("moveend", moved);
    tick();
    return () => { off = true; clearTimeout(timer); ctl?.abort(); gm?.map.off("moveend", moved); };
  }, [openCity, gm]);

  useEffect(() => {
    if (!erdenet) return;
    let off = false, busy = false, inView = true, timer = 0, haveStatic = false;
    let ctl: AbortController | null = null;
    const tick = async () => {
      clearTimeout(timer);
      if (off || busy || !inView || document.visibilityState !== "visible") return;
      busy = true;
      ctl = new AbortController();
      try {
        const r = await fetch(haveStatic ? "/api/transit?live=1" : "/api/transit", { signal: ctl.signal, cache: "no-store" });
        if (r.ok) {
          const f = parseTransit(await r.json());
          if (f.stations.length) haveStatic = true;
          // Static layers are drawn once: keep the first stations/paths.
          setFeed((prev) => (prev?.stations.length ? { ...prev, vehicles: f.vehicles, updatedAt: f.updatedAt } : f));
          setFeedDown(false);
        } else if (r.status >= 500) setFeedDown(true);
        // 429 (our own rate limit) or 401: the city's feed is not down; keep the last picture (each bus still ages).
      } catch {
        if (!ctl.signal.aborted) setFeedDown(true); // keep the last picture, but say the feed is down
      }
      busy = false;
      if (!off) setPolled(Date.now());
      if (!off) timer = window.setTimeout(tick, 10_000);
    };
    const io = new IntersectionObserver(([e]) => { const was = inView; inView = e.isIntersecting; if (inView && !was) tick(); });
    if (box.current) io.observe(box.current);
    document.addEventListener("visibilitychange", tick);
    tick();
    return () => { off = true; clearTimeout(timer); ctl?.abort(); io.disconnect(); document.removeEventListener("visibilitychange", tick); };
  }, [erdenet]);

  // Route paths and stations: GeoJSON layers (paths are [lat, lng] from the feed).
  useEffect(() => {
    if (!gm || !feed) return;
    (gm.map.getSource("paths") as GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: feed.paths.map((p) => ({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: p.coords.map(([lat, lng]) => [lng, lat]) } })),
    });
    (gm.map.getSource("stations") as GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: feed.stations.map((s) => ({ type: "Feature", properties: { id: s.id }, geometry: { type: "Point", coordinates: [s.lng, s.lat] } })),
    });
  }, [gm, feed?.paths, feed?.stations]); // eslint-disable-line react-hooks/exhaustive-deps

  // Around a place's centre (a typed city) the town's stops say where the town really is: frame them
  // once, unless the person has already moved the map. A centre taken from a gazetteer can sit on
  // open ground, which at street level showed as an empty map.
  useEffect(() => {
    const pts = feed?.stations ?? [];
    if (!gm || precise || gps || framed.current || touched.current || pts.length < 2) return;
    framed.current = true;
    const lats = pts.map((p) => p.lat), lngs = pts.map((p) => p.lng);
    gm.map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], { padding: 48, maxZoom: 14, duration: still ? 0 : 800 });
  }, [gm, feed?.stations, precise, gps, still, center?.lat, center?.lng]);

  // Next buses at the open stop: the server estimates along the route path; refreshed with each poll.
  const stopId = sel?.kind === "stop" && !ub && !openCity ? sel.id : undefined;
  useEffect(() => {
    if (!stopId) return;
    const ctl = new AbortController();
    fetch(`/api/transit?stop=${encodeURIComponent(stopId)}`, { signal: ctl.signal, cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j) => {
        const list = arr<Arrival>(j?.arrivals);
        setEta(list);
        if (announced.current !== stopId) {
          announced.current = stopId;
          setEtaNote(list.length ? `${list[0].route} ${list[0].minutes} ${t.min} (${t.approx})` : t.noBus);
        }
      })
      .catch(() => { if (!ctl.signal.aborted) setEta("down"); }); // never let silence read as "no bus"
    return () => ctl.abort();
    // Refetched with every poll (not only when a bus reports), so estimates never sit on screen unrefreshed.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t only words the one-time announcement
  }, [stopId, polled]);
  // A dead feed replaces the estimates with "not answering" at once.
  useEffect(() => { if (feedDown && stopId) setEta("down"); }, [feedDown, stopId]);

  const routeNames = (ids: string[]) => ids.flatMap((id) => feed?.routes.find((r) => r.id === id)?.short ?? []);
  // A stop is an off-white dot; a taxi rank is a hollow off-white square. Shape tells them apart, not colour.
  const dot = (square = false) =>
    square
      ? `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="1" y="1" width="14" height="14" fill="${OUTLINE}"/><rect x="3" y="3" width="10" height="10" fill="${OUTLINE}" stroke="${INK}" stroke-width="2"/></svg>`
      : `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="${INK}" stroke="${OUTLINE}" stroke-width="2.5"/></svg>`;

  useMarkers(gm, (ml) => [
    ...stops.map((s) => new ml.Marker({ element: pin(`${t.stop}: ${s.name}`, dot(), () => openRef.current({ kind: "stop", name: s.name, routes: [] })) }).setLngLat([s.lng, s.lat])),
    ...taxis.map((x) => new ml.Marker({ element: pin(`${t.taxi}: ${x.name}`, dot(true), () => openRef.current({ kind: "taxi", name: x.name, phone: tel(x.phone) })) }).setLngLat([x.lng, x.lat])),
  ], [JSON.stringify(stops), JSON.stringify(taxis), t]); // content, not identity: parents often pass fresh arrays

  useMarkers(gm, (ml) => {
    if (!me) return [];
    // The person is a crosshair: an orange ring and centre, off-white ticks, on a dark underlay so it
    // reads over roads. Behind it one slow radar ring (4 s), which is a plain element animated on
    // transform and opacity only (mapsheets.css): no layout. As SMIL <animate> tags on a circle's
    // radius the pulse forced a layout on every frame for as long as the map was mounted, and a CSS
    // animation of a circle inside the SVG still cost one on every frame the page drew. At rest the
    // ring is unseen, so nothing shows if the animation is ever switched off under it; it holds still
    // while the map is off screen. Reduced motion and Calm mode get a faint fixed ring instead.
    const ring = still ? "" : '<span class="ms-radar"></span>';
    const halo = still ? `<circle r="19" fill="none" stroke="${ACCENT}" stroke-width="1" opacity=".45"/>` : "";
    const ticks = "M0-20V-12M0 12V20M-20 0H-12M12 0H20";
    const svg = `${ring}<svg width="44" height="44" viewBox="-22 -22 44 44" aria-hidden="true">${halo}<path d="${ticks}" stroke="${OUTLINE}" stroke-width="4" stroke-linecap="square"/><circle r="9" fill="none" stroke="${OUTLINE}" stroke-width="4"/><path d="${ticks}" stroke="${INK}" stroke-width="1.5"/><circle r="9" fill="none" stroke="${ACCENT}" stroke-width="1.5"/><rect x="-2.5" y="-2.5" width="5" height="5" fill="${ACCENT}" stroke="${OUTLINE}" stroke-width="1"/></svg>`;
    const el = pin(t.you, svg);
    el.style.pointerEvents = "none";
    return [new ml.Marker({ element: el }).setLngLat([me.lng, me.lat])];
  }, [me?.lat, me?.lng, still, t.you]);

  // Buses persist between polls so they can ease to the new position (1 s) instead of blinking. Orange; grey and dim when stale.
  const buses = useRef(new Map<string, { m: Marker; at: LatLng }>());
  useEffect(() => {
    if (!gm || !feed) return;
    const now = Date.now(), seen = new Set<string>(), moves: [Marker, LatLng, LatLng][] = [];
    for (const v of feed.vehicles) {
      seen.add(v.id);
      const to = { lat: v.lat, lng: v.lng };
      const stale = isStale(v, now);
      const route = feed.routes.find((r) => r.id === v.routeId);
      let cur = buses.current.get(v.id);
      if (!cur) {
        const el = pin("", ARROW, () => openRef.current({ kind: "bus", name: v.name || v.id, last: feedRef.current?.vehicles.find((x) => x.id === v.id) ?? v }));
        cur = { m: new gm.ml.Marker({ element: el, rotationAlignment: "map" }).setLngLat([v.lng, v.lat]).addTo(gm.map), at: to };
        buses.current.set(v.id, cur);
      } else moves.push([cur.m, cur.at, to]);
      cur.at = to;
      const el = cur.m.getElement();
      el.setAttribute("aria-label", [openCity ? t.vehicle : t.bus, v.name, route?.short, howKnown(v), stale ? t.stale : ""].filter(Boolean).join(", "));
      el.style.color = stale ? STALE : ACCENT;
      el.style.opacity = stale ? "0.45" : "1";
      const dir = v.heading != null && v.speedKph != null && v.speedKph >= 3 ? v.heading : null;
      const shape = dir == null ? "dot" : "arrow";
      if (el.dataset.shape !== shape) { el.innerHTML = dir == null ? STOPPED : ARROW; el.dataset.shape = shape; }
      cur.m.setRotation(dir ?? 0);
    }
    for (const [id, b] of buses.current) if (!seen.has(id)) { b.m.remove(); buses.current.delete(id); }
    const set = (m: Marker, p: LatLng) => m.setLngLat([p.lng, p.lat]);
    if (still) { moves.forEach(([m, , to]) => set(m, to)); return; }
    const t0 = performance.now();
    let raf = requestAnimationFrame(function step(now) {
      const u = Math.min(1, (now - t0) / 1000);
      const k = 1 - (1 - u) ** 4; // quick away, soft landing: the app's entrance easing
      moves.forEach(([m, a, b]) => set(m, { lat: a.lat + (b.lat - a.lat) * k, lng: a.lng + (b.lng - a.lng) * k }));
      if (u < 1) raf = requestAnimationFrame(step);
    });
    return () => { cancelAnimationFrame(raf); moves.forEach(([m, , to]) => set(m, to)); };
  }, [gm, feed, polled, still, t]);
  useEffect(() => {
    const all = buses.current;
    return () => { all.forEach((b) => b.m.remove()); all.clear(); };
  }, []);

  useEffect(() => { if (sel) sheetClose.current?.focus(); }, [sel]);
  useEffect(() => { if (fullscreen) box.current?.focus(); }, [fullscreen]);

  const zoom = (d: number) => gm && (d > 0 ? gm.map.zoomIn() : gm.map.zoomOut());
  const locate = () => {
    const go = (at: LatLng | null) => at && gm?.map.easeTo({ center: [at.lng, at.lat], duration: still ? 0 : 800 });
    if (!navigator.geolocation) return go(here);
    navigator.geolocation.getCurrentPosition(
      (p) => { const at = { lat: p.coords.latitude, lng: p.coords.longitude }; setGps(at); go(at); },
      () => go(here),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    );
  };
  const closeSheet = () => { setSel(null); box.current?.focus(); };
  const live = feed ? feed.vehicles.filter((v) => !isStale(v, Date.now())).length : 0;
  const bus = sel?.kind === "bus" ? (feed?.vehicles.find((v) => v.id === sel.last.id) ?? sel.last) : undefined;
  const nearest = here
    ? [...stops.map((s) => ({ ...s, id: undefined, routeIds: [] as string[] })), ...(feed?.stations ?? [])].sort((a, b) => haversineKm(here, a) - haversineKm(here, b)).slice(0, 5)
    : [];

  return (
    <div
      ref={box}
      tabIndex={-1}
      role={fullscreen ? "dialog" : "region"}
      aria-modal={fullscreen || undefined}
      aria-label={t.title}
      onKeyDown={(e) => { if (e.key === "Escape") { if (sel) closeSheet(); else if (fullscreen) onClose?.(); } }}
      data-frame={fullscreen ? undefined : ""}
      className={cn("ms-map relative overflow-hidden text-base text-ink outline-none", fullscreen && "fixed inset-0 z-50", className)}
      // The corner marks sit just inside the edge, clear of the controls.
      style={{ "--hud-bracket-inset": "0.25rem", "--hud-bracket-size": "0.5rem", "--hud-bracket-color": "rgb(221 221 221 / 0.5)" } as CSSProperties}
    >
      <div
        ref={mapEl}
        data-ready={gm ? "true" : "false"}
        className={cn(
          "ms-map-canvas absolute inset-0",
          // The required attribution clear of the home indicator and the notch.
          "[&_.maplibregl-ctrl-bottom-right]:mb-[env(safe-area-inset-bottom)] [&_.maplibregl-ctrl-bottom-right]:mr-[env(safe-area-inset-right)] [&_.maplibregl-ctrl-bottom-left]:mb-[env(safe-area-inset-bottom)] [&_.maplibregl-ctrl-bottom-left]:ml-[env(safe-area-inset-left)]",
          failed && "hidden",
        )}
        // Inline: maplibre's own CSS sets .maplibregl-map { position: relative }, which beats the class and
        // left the map 0 px tall (blank map).
        style={{ position: "absolute", inset: 0 }}
      />
      {!gm && !failed && (
        <p role="status" data-muted className="hud-readout pointer-events-none absolute inset-0 grid place-items-center">{t.loading}</p>
      )}
      {!fullscreen && !failed && <Brackets />}
      {!failed && (
        <>
          <span ref={hairX} aria-hidden data-axis="x" className="ms-hair" />
          <span ref={hairY} aria-hidden data-axis="y" className="ms-hair" />
        </>
      )}

      {/* The text alternative to the canvas: always there for screen readers, shown when the map failed. */}
      <div className={failed ? "flex h-full flex-col justify-center gap-3 overflow-auto px-4 pb-4 pt-16" : "contents"}>
        {failed && <p className="text-body">{t.unavailable}</p>}
        {nearest.length > 0 && (
          <ul aria-label={t.nearest} className={failed ? undefined : "sr-only focus-within:not-sr-only focus-within:absolute focus-within:inset-x-3 focus-within:bottom-3 focus-within:z-20 focus-within:rounded-md focus-within:bg-bg focus-within:p-3"}>
            {nearest.map((s) => (
              <li key={s.id ?? `${s.name}${s.lat}`}>
                <button type="button" onClick={() => open({ kind: "stop", id: s.id, name: s.name, routes: routeNames(s.routeIds) })} className="flex min-h-12 w-full items-center justify-between gap-3 text-left focus-visible:outline-2 focus-visible:outline-accent">
                  <span lang={(erdenet || ub) && s.id ? "mn" : undefined}>{s.name}</span>
                  {/* A distance only from the person's own position: a typed city's centre is not where they are. */}
                  {me && <span className="font-mono tabular-nums text-ink-muted">{Math.round(haversineKm(me, s) * 1000)} m</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        {failed && (
          <a href={osmUrl(here)} target="_blank" rel="noopener noreferrer" className="hud-btn min-h-12 w-fit">
            {t.open}
          </a>
        )}
      </div>

      {onClose && (
        <button type="button" onClick={onClose} aria-label={t.close} className={cn(btn, top, "absolute left-[max(0.75rem,env(safe-area-inset-left))] z-10")}>
          <X aria-hidden className="size-5" />
        </button>
      )}

      {!failed && (
        <div className={cn(top, "ms-ctl-stack absolute right-[max(0.75rem,env(safe-area-inset-right))] z-10")}>
          <button type="button" className={btn} onClick={() => zoom(1)} aria-label={t.zoomIn} disabled={!gm}><Plus aria-hidden className="size-5" /></button>
          <button type="button" className={btn} onClick={() => zoom(-1)} aria-label={t.zoomOut} disabled={!gm}><Minus aria-hidden className="size-5" /></button>
          <button type="button" className={btn} onClick={locate} aria-label={t.locate} disabled={!gm}><LocateFixed aria-hidden className="size-5" /></button>
        </div>
      )}

      {ub && !erdenet && feed && (
        // U Money's credit. Each bus is drawn AT the stop it is at or near: said once, here.
        <p className={cn(glass, onClose ? "top-[calc(max(0.75rem,env(safe-area-inset-top))+3.75rem)]" : top, "hud-readout pointer-events-none absolute left-[max(0.75rem,env(safe-area-inset-left))] z-10 flex max-w-[calc(100%-5.5rem)] flex-wrap items-center gap-x-2 px-2 py-1")}>
          <span>{t.data}: {UB_CREDIT}</span>
          <span aria-hidden>· {live} {t.buses}</span>
          <span className="sr-only">{live} {t.live}. {t.atStop}</span>
        </p>
      )}
      {openCity && feed && feedCredit && (
        // The source's credit and the count. How each position is known is said in its sheet and its label.
        <p className={cn(glass, onClose ? "top-[calc(max(0.75rem,env(safe-area-inset-top))+3.75rem)]" : top, "hud-readout pointer-events-none absolute left-[max(0.75rem,env(safe-area-inset-left))] z-10 flex max-w-[calc(100%-5.5rem)] flex-wrap items-center gap-x-2 px-2 py-1")}>
          <span>{t.data}: {feedCredit}</span>
          <span>· {live} {t.vehicles}</span>
        </p>
      )}
      {erdenet && (feed || feedDown) && (
        // The operator and the count. The green dot says the figure is a live one; the whole phrase is
        // still there for screen readers.
        <p className={cn(glass, onClose ? "top-[calc(max(0.75rem,env(safe-area-inset-top))+3.75rem)]" : top, "hud-readout pointer-events-none absolute left-[max(0.75rem,env(safe-area-inset-left))] z-10 flex max-w-[calc(100%-5.5rem)] flex-wrap items-center gap-x-2 px-2 py-1")}>
          {!feedDown && <Live />}
          <span lang="mn">{ERDENET_CREDIT}</span>
          {feedDown ? (
            <span className="text-signal">· {t.down}</span>
          ) : (
            <>
              <span aria-hidden>· {live} {t.buses}</span>
              <span className="sr-only">{live} {t.live}</span>
            </>
          )}
        </p>
      )}

      {/* The map centre and the zoom. Script writes the text as the map moves; it repeats what the map
          shows, so it is kept out of what is read aloud. Raised clear of the credit line. */}
      {gm && !failed && (
        <span
          ref={coordEl}
          aria-hidden
          className={cn(glass, "ms-coords left-[max(0.75rem,env(safe-area-inset-left))] bottom-[calc(max(0.75rem,env(safe-area-inset-bottom))+1.5rem)]")}
        />
      )}

      {sel && (
        <div role="dialog" aria-label={sel.name} className="ms-card absolute left-[max(0.75rem,env(safe-area-inset-left))] right-[max(0.75rem,env(safe-area-inset-right))] bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-20 max-h-[60%] overflow-auto p-4">
          <p className="sr-only" aria-live="polite" lang={erdenet ? "mn" : undefined}>{etaNote}</p>
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="hud-label">
                <span aria-hidden className="hud-slash">{"//"}</span>
                <span className="hud-label-text">{sel.kind === "taxi" ? t.taxi : sel.kind === "bus" ? (openCity ? t.vehicle : t.bus) : t.stop}</span>
              </p>
              <h3 lang={!openCity && (sel.kind === "bus" || (sel.kind === "stop" && sel.id)) ? "mn" : undefined} className={cn("text-lead", sel.kind === "bus" && "font-mono")}>{sel.name}</h3>
              {sel.kind === "stop" && sel.routes.length > 0 && <p lang={erdenet ? "mn" : undefined} className="font-mono text-accent">{sel.routes.join("  ")}</p>}
            </div>
            <button ref={sheetClose} type="button" onClick={closeSheet} aria-label={t.closeSheet} className={btn}><X aria-hidden className="size-5" /></button>
          </div>
          {bus && ub && <p className="mt-1 text-ink-muted">{t.atStop}</p>}
          {bus && openCity && <p className="mt-1 text-ink-muted">{howKnown(bus)}</p>}
          {bus && <BusSheet bus={bus} route={feed?.routes.find((r) => r.id === bus.routeId) ?? null} lang={lang} feedDown={feedDown} showPlate={false} {...(openCity ? { credit: feedCredit, matched: false } : ub ? { credit: UB_CREDIT, matched: false } : {})} />}
          {sel.kind === "taxi" && sel.phone && (
            <a href={`tel:${sel.phone}`} data-primary className="hud-btn mt-3 min-h-12 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
              <Phone aria-hidden className="size-5" /> {t.call} <span className="font-mono tabular-nums">{sel.phone}</span>
            </a>
          )}
          {sel.kind === "stop" && eta && (
            eta === "down" ? <p className="mt-3 text-signal first-letter:uppercase">{t.down}</p> : eta.length ? (
              <ul className="mt-3">
                {eta.map((a) => (
                  <li key={`${a.bus}${a.route}`} className="ms-card-row">
                    <span className="flex items-center gap-2 font-mono"><span lang={erdenet ? "mn" : undefined}>{a.route}</span> <span className="text-ink-muted">{a.bus}</span>{a.ageS > 30 && <span className="text-ink-muted">· {age(new Date(polled - a.ageS * 1000).toISOString(), polled, lang)}</span>}</span>
                    <span className="font-mono tabular-nums text-accent">{a.minutes} {t.min} <span className="text-ink-muted">({t.approx})</span></span>
                  </li>
                ))}
              </ul>
            ) : <p className="mt-3 text-ink-muted">{t.noBus}</p>
          )}
        </div>
      )}
    </div>
  );
}
