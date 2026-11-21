// Tomorrow's sunrise (spec: DaylightCard): sunrise and sunset tomorrow at the place, in its time zone,
// and how much longer or shorter the day is than today, all calculated from the sun's position
// (lib/sun.ts, NOAA). Polar day or night is said, not drawn as a time. Between the two times the
// sun's path is drawn as an arc from horizon to horizon, with a dot where the sun is at this moment
// (under the horizon line at night). Plus the Auto scene switch with a line on what it changes.

import { useMemo, type CSSProperties } from "react";
import { Sunrise } from "lucide-react";
import type { AmbientPhoto } from "@/lib/ambient-types";
import { HTML_LANG, type Lang } from "@/lib/lang";
import { sunPosition } from "@/lib/sun";
import { httpsUrl } from "@/lib/utils";
import { Card, dateFormat, type CardState } from "@/components/v6/Card";
import { Odometer } from "@/components/v6/hud";
import { fill, textFor } from "@/components/v6/text";

/** Sun's centre at the horizon with standard refraction. */
const H0 = -0.833;
const STEP = 600_000;

type Event = { t: number; rise: boolean };

function crossings(from: number, to: number, lat: number, lng: number): Event[] {
  const above = (t: number) => sunPosition(new Date(t), lat, lng).altDeg >= H0;
  const out: Event[] = [];
  let prev = above(from);
  for (let t = from + STEP; t <= to; t += STEP) {
    const cur = above(t);
    if (cur !== prev) {
      let [lo, hi] = [t - STEP, t];
      while (hi - lo > 15_000) {
        const mid = (lo + hi) / 2;
        if (above(mid) === prev) lo = mid;
        else hi = mid;
      }
      out.push({ t: Math.round((lo + hi) / 2), rise: cur });
    }
    prev = cur;
  }
  return out;
}

/** The calendar day of `t` in the place's zone (cached formatter: sunTimes asks about 30 times). */
const dayKey = (t: number, timeZone: string | null) => dateFormat("en-CA", timeZone, {}).format(t);

type Times = { rise: number | null; set: number | null; deltaMin: number | null };

/** Tomorrow's sunrise and sunset (epoch ms, null when the sun does not rise or set) and the change in day length versus today, in minutes. */
export function sunTimes(now: number, lat: number, lng: number, timeZone: string | null): Times {
  return timesFrom(crossings(now - 36 * 3600_000, now + 60 * 3600_000, lat, lng), now, timeZone);
}

function timesFrom(events: Event[], now: number, timeZone: string | null): Times {
  const [today, tomorrow] = [dayKey(now, timeZone), dayKey(now + 86_400_000, timeZone)];
  const on = (key: string) => {
    const rise = events.find((e) => e.rise && dayKey(e.t, timeZone) === key)?.t ?? null;
    const set = events.find((e) => !e.rise && dayKey(e.t, timeZone) === key && (rise == null || e.t > rise))?.t ?? null;
    return { rise, set, len: rise != null && set != null ? set - rise : null };
  };
  const [a, b] = [on(today), on(tomorrow)];
  return { rise: b.rise, set: b.set, deltaMin: a.len != null && b.len != null ? Math.round((b.len - a.len) / 60_000) : null };
}

/**
 * Where the sun is between its last crossing of the horizon and its next: `up` by day, and `part`
 * from 0 (it just rose, or just set) to 1 (about to set, or to rise). Null when either crossing is
 * missing from `events` (polar day or night): there is no path to place it on.
 */
export function sunNow(events: readonly { t: number; rise: boolean }[], now: number): { up: boolean; part: number } | null {
  let last: { t: number; rise: boolean } | null = null;
  let next: { t: number; rise: boolean } | null = null;
  for (const e of events) {
    if (e.t <= now) last = e;
    else {
      next = e;
      break;
    }
  }
  if (!last || !next || next.t <= last.t || last.rise === next.rise) return null;
  return { up: last.rise, part: Math.min(1, Math.max(0, (now - last.t) / (next.t - last.t))) };
}

// The arc's drawing: a horizon line, the day's path above it and the night's shallow return below.
// The sun moves left to right by day and right to left by night, along a half ellipse each.
const ARC = { w: 240, h: 84, x0: 12, x1: 228, y: 62, up: 52, down: 16 };
function arcPoint(up: boolean, part: number): { x: number; y: number } {
  const cx = (ARC.x0 + ARC.x1) / 2;
  const rx = (ARC.x1 - ARC.x0) / 2;
  const a = Math.PI * part;
  return up ? { x: cx - rx * Math.cos(a), y: ARC.y - ARC.up * Math.sin(a) } : { x: cx + rx * Math.cos(a), y: ARC.y + ARC.down * Math.sin(a) };
}
const round1 = (n: number) => Math.round(n * 10) / 10;

interface SunCardProps {
  lang: Lang;
  now: number | null;
  coords: { lat: number; lng: number } | null;
  timeZone: string | null;
  /** The city photo, shown warm at the top as in the reference. */
  photo?: AmbientPhoto | null;
  autoScene: boolean;
  onAutoScene: (on: boolean) => void;
  state?: CardState;
  /** The panel's three digits ("007"); a plain number only sets its place in the entrance order. */
  index?: string | number;
  className?: string;
}

export function SunCard({ lang, now, coords, timeZone, photo, autoScene, onAutoScene, state = "ready", index, className }: SunCardProps) {
  const t = textFor(lang);
  const lat = coords?.lat, lng = coords?.lng;
  // Worked out once per 10 minutes and place (about 600 sun positions), not on every render.
  const bucket = now == null ? null : Math.floor(now / STEP);
  const events = useMemo(
    () => (bucket != null && lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng) ? crossings(bucket * STEP - 36 * 3600_000, bucket * STEP + 60 * 3600_000, lat, lng) : null),
    [bucket, lat, lng],
  );
  const times = useMemo(() => (events && bucket != null ? timesFrom(events, bucket * STEP, timeZone) : null), [events, bucket, timeZone]);
  // The dot follows the parent's clock between two of the crossings found above.
  const sun = events && now != null ? sunNow(events, now) : null;
  const dot = sun ? arcPoint(sun.up, sun.part) : null;
  const clock = (ms: number) => dateFormat(HTML_LANG[lang] ?? "en", timeZone, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
  const img = httpsUrl(photo?.url);
  const d = times?.deltaMin;
  // No clock yet: loading; no place: nothing to calculate.
  const shownState: CardState = state === "ready" && !times ? (now == null ? "loading" : "empty") : state;

  return (
    <Card
      title={t.sunrise}
      icon={<Sunrise />}
      lang={lang}
      state={shownState}
      prov={{ source: t.noaaFormula, ageS: null, kind: "calculated" }}
      index={index}
      className={className}
      footer={
        <div className="border-t border-hair pt-2">
          <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-copy text-ink">
            {t.autoScene}
            <button type="button" role="switch" aria-checked={autoScene} onClick={() => onAutoScene(!autoScene)} className="press hr-switch">
              <span aria-hidden />
            </button>
          </label>
          <p className="text-meta text-ink-faint">{t.autoWhy}</p>
        </div>
      }
    >
      {img && (
        // eslint-disable-next-line @next/next/no-img-element -- the same remote city photo as the hero
        <img src={img} alt="" aria-hidden title={photo?.attribution?.name || undefined} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={(e) => (e.currentTarget.hidden = true)} className="hr-sun-photo -mx-5 -mt-1 mb-3 h-20 w-[calc(100%+2.5rem)] max-w-none" />
      )}
      {times?.rise != null ? (
        <>
          <time dateTime={new Date(times.rise).toISOString()} className="hud-figure hr-sun-time text-ink">
            <Odometer value={clock(times.rise)} />
          </time>
          {/* The path: decoration. The times beside it are the words. */}
          <svg aria-hidden focusable="false" viewBox={`0 0 ${ARC.w} ${ARC.h}`} fill="none" className="hr-arc mt-3">
            <path d={`M0 ${ARC.y}H${ARC.w}`} stroke="currentColor" strokeOpacity="0.26" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            <path d={`M${ARC.x0} ${ARC.y - 4}V${ARC.y + 4}M${ARC.x1} ${ARC.y - 4}V${ARC.y + 4}`} stroke="currentColor" strokeOpacity="0.7" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            <path d={`M${ARC.x1} ${ARC.y}A${(ARC.x1 - ARC.x0) / 2} ${ARC.down} 0 0 1 ${ARC.x0} ${ARC.y}`} stroke="currentColor" strokeOpacity="0.3" strokeWidth="1" strokeDasharray="1 4" />
            <path d={`M${ARC.x0} ${ARC.y}A${(ARC.x1 - ARC.x0) / 2} ${ARC.up} 0 0 1 ${ARC.x1} ${ARC.y}`} stroke="currentColor" strokeOpacity="0.4" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            {sun?.up && (
              // By day the part of the path already covered is drawn in orange, up to the dot.
              <path className="hr-arc-done" d={`M${ARC.x0} ${ARC.y}A${(ARC.x1 - ARC.x0) / 2} ${ARC.up} 0 0 1 ${ARC.x1} ${ARC.y}`} pathLength="1" style={{ "--hr-sun": sun.part.toFixed(3) } as CSSProperties} />
            )}
            {sun && dot && <circle className="hr-arc-dot" data-night={sun.up ? undefined : ""} cx={round1(dot.x)} cy={round1(dot.y)} r="3.5" vectorEffect="non-scaling-stroke" />}
          </svg>
          <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            {times.set != null && (
              <p className="hud-readout">
                {t.sunset} {clock(times.set)}
              </p>
            )}
            {d != null && (
              <p className="hud-readout" data-muted>
                {t.daylight}: {d > 0 ? fill(t.longer, { n: d }) : d < 0 ? fill(t.shorter, { n: -d }) : t.same}
              </p>
            )}
          </div>
        </>
      ) : (
        times && <p className="text-copy text-ink-muted">{t.noSunrise}</p>
      )}
    </Card>
  );
}
