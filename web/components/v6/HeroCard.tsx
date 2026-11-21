"use client";

// The station: the city photo in monochrome with its credit, the live weather drawn over it (Sky
// overlay, only when real weather backs the sky), the place picker in a telemetry block, the city
// name, the temperature as the one giant figure of the screen, condition, feels-like, high and low,
// the clock and date in the place's time zone, the hour columns and "Open city map". Text sits on a
// scrim plus a soft text shadow (globals.css .v6-scrim, .v6-on-photo), and every word on the photo
// is ink.
//
// What React renders is the finished station. Motion is added afterwards: once the photo has loaded
// the black over it is swept away from the left behind an orange edge, the photo drifts a few pixels
// against the pointer on a spring and lags the page's scroll inside its frame (hero.css); figures
// roll, mono lines decode, a changed condition is cut in behind an orange bar, and a new city is cut
// in through a grid of cells. Things arrive by a hard edge, not by fading. None of it re-renders per
// frame, nothing blurs, and with reduced motion or Calm mode none of it runs.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { motion, useMotionValue, useSpring } from "motion/react";
import { ArrowRight, Camera, ChevronDown, Map as MapIcon, MapPin } from "lucide-react";
import type { AmbientPhoto, AmbientSky, AmbientWeather } from "@/lib/ambient-types";
import { useMedia, useStill } from "@/lib/display-prefs";
import { HTML_LANG, type Lang } from "@/lib/lang";
import { Sky, safeKind } from "@/components/aspire/Sky";
import { dateFormat, PROVIDER, ProvenanceLine, Skeleton, type CardState, type Provenance } from "@/components/v6/Card";
import { HourlyStrip } from "@/components/v6/HourlyStrip";
import { Brackets, Decode, Magnetic, Odometer, ScanOnChange, stillNow, useSpotlight } from "@/components/v6/hud";
import { textFor } from "@/components/v6/text";
import { httpsUrl, temp } from "@/lib/utils";
import "./hero.css";

const GOOGLE_HOST = /(^|\.)(googleusercontent|googleapis|google)\.com$/;
const FINE = "(hover: hover) and (pointer: fine)";
/** From here up there is room for the full entrance; a phone keeps to the photo and the temperature. */
const WIDE = "(min-width: 48rem)";
/** The instrument curve (the --ease-quart token), for the Web Animations API. */
const EASE = "cubic-bezier(0.25, 1, 0.5, 1)";
/** The sweep's curve: slow off the mark, slow to land, so the edge is seen crossing. */
const SWEEP = "cubic-bezier(0.45, 0, 0.55, 1)";
/** The grid a new city is cut in through: columns by rows, and a smaller one on a phone. */
const CELLS = { wide: [8, 6], phone: [4, 4] } as const;
/** The furthest the photo drifts against the pointer, in pixels. */
const DRIFT_X = 6;
const DRIFT_Y = 4;

// Effects that must run before the first paint use a layout effect; the server has none to run.
const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;

interface HeroCardProps {
  lang: Lang;
  place: string | null;
  sky: AmbientSky;
  weather: AmbientWeather | null;
  photo: AmbientPhoto | null | undefined;
  /** Shown when `photo` fails to load (the photo kept on this device). */
  fallback?: AmbientPhoto | null;
  /** A photo URL that failed to load (so a broken kept photo is dropped, not shown again next open). */
  onPhotoError?: (url: string) => void;
  timeZone: string | null;
  /** Epoch ms from the parent's clock; null before the client has read it (no clock is drawn then). */
  now: number | null;
  /** The place: the forecast strip then knows day from night. */
  coords?: { lat: number; lng: number } | null;
  imperial?: boolean;
  /** Weather source and age. */
  prov?: Provenance | null;
  state?: CardState;
  /** Draw rain, snow and fog over the photo (off under Calm mode or on low-end devices). */
  effects?: boolean;
  /** The station's three digits at the right of the city's row. Decoration. */
  index?: string;
  onOpenMap: () => void;
  onPlace?: () => void;
}

/** Clock, date and zone label for `now` in `timeZone` (falls back to the device zone on a bad name). */
export function placeClock(now: number, timeZone: string | null, lang: Lang): { time: string; date: string; zone: string } {
  const locale = HTML_LANG[lang] ?? "en";
  const make = (opts: Intl.DateTimeFormatOptions) => dateFormat(locale, timeZone, opts);
  const d = new Date(now);
  const zone = make({ timeZoneName: "short" }).formatToParts(d).find((p) => p.type === "timeZoneName")?.value ?? "";
  return { time: make({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d), date: make({ weekday: "short", day: "numeric", month: "short" }).format(d), zone };
}

/* ------------------------------------------------------------------ */
/* Clock                                                               */
/* ------------------------------------------------------------------ */

// The device's clock, one whole second at a time. Each call is armed for the next second's start,
// so no second is skipped or shown twice, and nothing runs while the tab is hidden.
function subscribeSecond(tell: () => void): () => void {
  let timer = 0;
  const arm = () => {
    timer = window.setTimeout(() => {
      tell();
      arm();
    }, 1000 - (Date.now() % 1000) + 4);
  };
  const onVisible = () => {
    window.clearTimeout(timer);
    if (document.hidden) return;
    tell();
    arm();
  };
  document.addEventListener("visibilitychange", onVisible);
  if (!document.hidden) arm();
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
const subscribeNothing = () => () => {};
const readSecond = () => Math.floor(Date.now() / 1000);
const noSecond = () => null;

/**
 * The place's clock, top right. Hours and minutes roll when they change. On larger screens with
 * motion welcome it also counts the seconds, from the device's own clock so the two never
 * disagree; the seconds are decoration and are not read aloud. It stops counting while it is
 * scrolled out of view.
 */
function StationClock({ now, timeZone, lang }: { now: number; timeZone: string | null; lang: Lang }) {
  const still = useStill();
  const wide = useMedia(WIDE);
  const box = useRef<HTMLParagraphElement>(null);
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const counting = wide && !still && inView;
  const second = useSyncExternalStore(counting ? subscribeSecond : subscribeNothing, readSecond, noSecond);
  const live = counting && second != null;
  const day = placeClock(now, timeZone, lang);
  const time = live ? placeClock(second * 1000, timeZone, lang).time : day.time;
  return (
    <p ref={box} className="min-w-0 max-w-full text-right">
      <time className="hr-clock">
        <Odometer value={time} />
      </time>
      {live && (
        <span aria-hidden className="hr-sec">
          <Odometer value={`:${String(second % 60).padStart(2, "0")}`} />
        </span>
      )}
      <span className="hud-readout block text-ink">
        {day.date}
        {/* Phones: the date alone, so the place picker keeps its width. */}
        {day.zone && <span className="hidden sm:inline"> · {day.zone}</span>}
      </span>
    </p>
  );
}

/* ------------------------------------------------------------------ */
/* Station                                                             */
/* ------------------------------------------------------------------ */

export function HeroCard({ lang, place, sky, weather, photo, fallback, onPhotoError, timeZone, now, coords, imperial = false, prov, state = "ready", effects = true, index = "001", onOpenMap, onPlace }: HeroCardProps) {
  const t = textFor(lang);
  const still = useStill();
  const fine = useMedia(FINE);
  const wide = useMedia(WIDE);
  // URLs that failed to load: the next candidate shows instead, never a blank hero while one is left.
  const [failed, setFailed] = useState<string[]>([]);
  const pick = [photo, fallback].find((p) => {
    const u = httpsUrl(p?.url);
    return !!u && !failed.includes(u);
  });
  const shown = httpsUrl(pick?.url);
  const creditName = String(pick?.attribution?.name ?? "").trim().slice(0, 80);
  const creditUri = httpsUrl(pick?.attribution?.uri);
  const google = !!shown && GOOGLE_HOST.test(new URL(shown).hostname);
  const [city = "", ...rest] = (place ?? "").split(",").map((s) => s.trim());
  const today = weather?.days?.[0];
  // The scene is "weather-synced" only when real weather backs the sky and it is actually drawn.
  const synced = effects && sky.known !== false;
  const hourlyFrom = weather?.hourly?.length && weather.hourlySource && weather.hourlySource !== weather.source ? weather.hourlySource : null;
  // A provider's weather and strip are its forecast, not an estimate (that word is kept for bus ETAs).
  const line = prov && prov.kind === "estimated" ? { ...prov, kind: "forecast" as const } : prov;
  const condition = weather ? weather.text || t.kinds[safeKind(sky.kind)] : "";

  // The photo's entrance, started once it has loaded: the black over it is erased from the left
  // behind a thin orange edge while the photo settles from a touch large. The box slides in from
  // the left as its content slides back by as much, so the photo stays put and is uncovered: two
  // transforms, no clip and no mask. Until the photo has loaded the box waits unseen (hero.css
  // [data-hr-photo]); that attribute is script's alone, so a page without script, reduced motion
  // and Calm mode show the photo as it is. A new city's photo arrives the same way.
  const reveal = useRef<HTMLDivElement>(null);
  useBeforePaint(() => {
    const box = reveal.current;
    const inner = box?.firstElementChild;
    const img = inner?.firstElementChild;
    const edge = box?.lastElementChild;
    if (!box || !inner || !edge || !(img instanceof HTMLImageElement) || !shown || stillNow() || typeof box.animate !== "function") return;
    const runs: Animation[] = [];
    const settle = () => box.removeAttribute("data-hr-photo");
    const play = () => {
      settle();
      const sweep = { duration: 650, easing: SWEEP, fill: "backwards" as const };
      runs.push(
        box.animate([{ transform: "translateX(-100%)" }, { transform: "translateX(0)" }], sweep),
        inner.animate([{ transform: "translateX(100%)" }, { transform: "translateX(0)" }], sweep),
        edge.animate([{ opacity: 1 }, { opacity: 1, offset: 0.86 }, { opacity: 0 }], sweep),
        img.animate([{ transform: "scale(1.04)" }, { transform: "scale(1)" }], { duration: 900, easing: EASE }),
      );
    };
    const stop = () => runs.forEach((run) => run.cancel());
    if (img.complete) {
      // Already here (from the cache): play at once. A broken one is left to its error handler.
      if (img.naturalWidth > 0) play();
      return stop;
    }
    box.setAttribute("data-hr-photo", "wait");
    img.addEventListener("load", play, { once: true });
    img.addEventListener("error", settle, { once: true });
    return () => {
      img.removeEventListener("load", play);
      img.removeEventListener("error", settle);
      settle();
      stop();
    };
  }, [shown]);

  // A new city is cut in: a grid of off-white cells flickers over the station while everything
  // under it changes, and is taken away again. Counted from the first real change: the place
  // arriving for the first time is not a change of city.
  const [trip, setTrip] = useState({ city, n: 0 });
  if (trip.city !== city) setTrip({ city, n: trip.city && city ? trip.n + 1 : trip.n });
  const [cutDone, setCutDone] = useState(0);
  const cutting = !still && trip.n > cutDone;
  useEffect(() => {
    if (trip.n === 0) return;
    const timer = window.setTimeout(() => setCutDone(trip.n), 420);
    return () => window.clearTimeout(timer);
  }, [trip.n]);
  const [cols, rows] = wide ? CELLS.wide : CELLS.phone;

  // A condition that changes ("Clear" to "Snow") is cut in behind an orange bar. Never on the
  // first reading: only a change is news.
  const [sky0, setSky0] = useState({ text: condition, n: 0 });
  if (sky0.text !== condition) setSky0({ text: condition, n: sky0.text && condition ? sky0.n + 1 : sky0.n });

  // The photo drifts a few pixels against the pointer, on a spring. Mouse only, never in still mode.
  const drifting = fine && !still;
  const px = useMotionValue(0);
  const py = useMotionValue(0);
  const dx = useSpring(px, { stiffness: 90, damping: 18, mass: 0.6 });
  const dy = useSpring(py, { stiffness: 90, damping: 18, mass: 0.6 });
  // Measured once per visit of the pointer, not on every move.
  const frame = useRef<DOMRect | null>(null);
  useEffect(() => {
    if (drifting) return;
    px.jump(0);
    py.jump(0);
    dx.jump(0);
    dy.jump(0);
  }, [drifting, px, py, dx, dy]);
  const onDrift = (e: ReactPointerEvent<HTMLElement>) => {
    const r = (frame.current ??= e.currentTarget.getBoundingClientRect());
    if (!r.width || !r.height) return;
    px.set(-((e.clientX - r.left) / r.width - 0.5) * 2 * DRIFT_X);
    py.set(-((e.clientY - r.top) / r.height - 0.5) * 2 * DRIFT_Y);
  };
  const endDrift = () => {
    frame.current = null;
    px.set(0);
    py.set(0);
  };

  const spot = useSpotlight<HTMLElement>();

  return (
    <section
      ref={spot}
      aria-label={city || t.overview}
      data-state={state}
      className="hr-station"
      onPointerEnter={drifting ? endDrift : undefined}
      onPointerMove={drifting ? onDrift : undefined}
      onPointerLeave={drifting ? endDrift : undefined}
    >
      {/* Photo, weather and scrim: decoration, behind the text. */}
      <div aria-hidden className="hr-media">
        <div className="hr-parallax">
          <motion.div className="hr-drift" style={{ x: dx, y: dy }}>
            {shown && (
              <div ref={reveal} key={shown} className="hr-reveal">
                <div className="hr-reveal-in">
                  {/* eslint-disable-next-line @next/next/no-img-element -- remote per-place photo */}
                  <img
                    src={shown}
                    alt=""
                    decoding="async"
                    fetchPriority="high"
                    referrerPolicy="no-referrer"
                    onError={() => {
                      setFailed((f) => [...f, shown]);
                      onPhotoError?.(shown);
                    }}
                    className="hr-photo"
                  />
                </div>
                <i className="hr-reveal-edge" />
              </div>
            )}
          </motion.div>
        </div>
        {/* A soft vignette, under the weather so rain and snow stay crisp. */}
        {shown && <div className="hr-vignette" />}
        {/* No photo: the sky itself fills the card (a still clear sky when no weather backs it). Not
            while the first reading is still on its way: nothing is known yet, so the station stays
            black instead of flashing a sky it would only be guessing. */}
        {(shown ? synced : state !== "loading") && (
          <Sky overlay={!!shown} photo={shown} className={shown ? undefined : "absolute"} kind={synced ? safeKind(sky.kind) : "clear"} intensity={synced ? sky.intensity : 0} isDay={sky.isDay} windKph={synced ? sky.windKph : 0} cloudCover={synced ? sky.cloudCover : null} />
        )}
        <div className="v6-scrim absolute inset-0" />
      </div>

      <Brackets draw={wide} />
      {/* A fresher reading sends one thin line across the station. */}
      <ScanOnChange age={prov?.ageS} />
      {cutting && (
        <span key={trip.n} aria-hidden className="hr-cells" style={{ "--hr-cols": cols, "--hr-rows": rows } as CSSProperties}>
          {Array.from({ length: cols * rows }, (_, i) => (
            // Each cell starts up to 100 ms late, in an order that looks shuffled and differs per cut.
            <i key={i} style={{ animationDelay: `${((i * 37 + trip.n * 17) % 11) * 10}ms` }} />
          ))}
        </span>
      )}

      <div className="hr-content v6-on-photo">
        <div className="flex items-start justify-between gap-4">
          <div className="hud-frame hr-frame min-w-0">
            {/* The frame's opening line carries the scene tag itself, so no lone glyph sits above it. */}
            {synced && (
              <p className="hud-readout flex items-center gap-2 text-ink">
                <span aria-hidden>//</span>
                <span aria-hidden className="hr-mark" />
                <Decode text={t.scene} play={wide} />
              </p>
            )}
            {place && (
              // The giant name below already says the city: the button shows the rest (the country)
              // and names itself in full for assistive tech.
              <button type="button" onClick={onPlace} disabled={!onPlace} aria-label={`${t.changeCity}: ${place}`} className="press hud-rule hr-place">
                <MapPin aria-hidden className="size-4 shrink-0" />
                <span className="truncate" title={place}>
                  {rest.length ? rest.join(", ") : place}
                </span>
                {onPlace && <ChevronDown aria-hidden className="size-4 shrink-0" />}
              </button>
            )}
          </div>
          <div className="flex max-w-[55%] shrink-0 flex-col items-end gap-1">
            {now != null && <StationClock now={now} timeZone={timeZone} lang={lang} />}
            <span aria-hidden className="hud-index">
              {index}
            </span>
          </div>
        </div>

        {city && (
          <div className="min-w-0">
            <div className="flex items-end justify-between gap-4">
              {/* Keyed by the name: a new city's name rises in again (hero.css .hr-city). */}
              <h1 key={city} className="hud-headline hr-city" title={rest.length ? place ?? undefined : undefined}>
                {city}
              </h1>
            </div>
            <p className="hud-readout text-ink">{t.tagline}</p>
          </div>
        )}

        <div className="mt-auto flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
          {state === "loading" ? (
            <Skeleton rows={1} />
          ) : weather ? (
            <div className="flex min-w-0 flex-wrap items-end gap-x-6 gap-y-3">
              <data value={weather.tempC} className="hud-giant hr-temp">
                <Odometer value={temp(weather.tempC, imperial, false)} rollOnMount />
              </data>
              <div className="min-w-0 pb-2">
                {/* Keyed: a new sky is a new line, cut in behind its bar and decoded again. */}
                <p key={sky0.n} className="hud-readout hr-cut text-ink" data-cut={sky0.n > 0 ? "" : undefined}>
                  <Decode text={condition} play={wide} delay={120} />
                </p>
                <p className="hud-readout hr-line text-ink">
                  {t.feels} <Odometer value={temp(weather.feelsC, imperial, false)} />
                  {today && (
                    <>
                      <span aria-hidden> · </span>
                      {t.high} <Odometer value={temp(today.maxC, imperial, false)} /> {t.low} <Odometer value={temp(today.minC, imperial, false)} />
                    </>
                  )}
                </p>
              </div>
            </div>
          ) : (
            <p className="text-copy text-ink">{t.noWeather}</p>
          )}
          <Magnetic>
            {/* Hairline, not orange: the microphone is the one solid orange control on screen. The tab
                bar already prints the map's name, so the button shows the mark and the arrow. */}
            <button type="button" onClick={onOpenMap} aria-label={t.openMap} title={t.openMap} className="press hud-btn hr-mapbtn">
              <MapIcon aria-hidden className="size-4" />
              <ArrowRight aria-hidden className="size-4" />
            </button>
          </Magnetic>
        </div>

        {/* While the first reading is on its way the hour row's room is held by empty hairline columns,
            so the panels under the station do not jump down when the hours land. */}
        {state === "loading" && !weather ? (
          <div aria-hidden className="hr-hours-ph" />
        ) : (
          <HourlyStrip lang={lang} hours={weather?.hourly} days={weather?.days} timeZone={timeZone} imperial={imperial} coords={coords} now={now} />
        )}

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          {line && <ProvenanceLine prov={line} lang={lang} className="text-ink" />}
          {/* The hourly strip from another provider (Google without hours: Open-Meteo) says so. */}
          {line && hourlyFrom && <ProvenanceLine prov={{ source: `${t.hourly}: ${PROVIDER[hourlyFrom]}`, ageS: line.ageS, kind: "forecast" }} lang={lang} className="text-ink" />}
          {shown && (creditName || google) && (
            <p className="flex min-w-0 items-center gap-1.5 text-meta text-ink">
              <Camera aria-hidden className="size-3.5 shrink-0" />
              <span className="sr-only">{t.photo}:</span>
              {creditName &&
                (creditUri ? (
                  <a href={creditUri} target="_blank" rel="noopener noreferrer" className="truncate underline">
                    {creditName}
                  </a>
                ) : (
                  <span className="truncate">{creditName}</span>
                ))}
              {google && creditName !== "Google Maps" && <span className="shrink-0">{creditName ? "· " : ""}Google Maps</span>}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
