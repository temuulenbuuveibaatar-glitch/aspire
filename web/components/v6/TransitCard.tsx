// Nearby transit (spec improvement 4), built around the decision: "Leave in N min" (next usable
// departure minus the walk). Each departure says how it is known: Live (pulsing dot), Estimated
// (dashed, e.g. Erdenet minutes worked out from live bus positions) or Scheduled (grey, no dot).
// Stops with no timetable (OpenStreetMap) are listed as "No timetable data", never with minutes; a city
// with nothing gets a named empty state.
//
// Drawn as an instrument panel: the count of buses on the map is the panel's big figure, arrivals
// are hairline rows whose minutes roll as they count down, and each list wipes in row by row the
// first time it is seen. A reading that is live carries the green dot; the word itself is kept for
// screen readers only, so the page does not print it once per row.

import { ArrowRight, Bus } from "lucide-react";
import type { Ambient } from "@/lib/ambient-types";
import { ERDENET_CREDIT, TFL_CREDIT, VBB_CREDIT } from "@/lib/geo";
import type { Lang } from "@/lib/lang";
import { UI } from "@/lib/ui-text";
import { cn } from "@/lib/utils";
import { ageS, Card, LiveDot, type CardState, type Provenance } from "@/components/v6/Card";
import { distanceText } from "@/components/v6/CitySheet";
import { StaggerRows } from "@/components/aspire/NewsStrip";
import { Odometer } from "@/components/v6/hud";
import { fill, letterOf, named, textFor } from "@/components/v6/text";
import { Counted } from "@/components/v6/TrafficCard";

export type Coverage = "live" | "scheduled" | "static" | "none";

export interface Departure {
  route: string;
  color?: string | null;
  headsign?: string | null;
  /** Minutes from `at`. */
  minutes: number;
  kind: "live" | "scheduled" | "estimated";
  /** ISO time the minutes were computed; the row counts down from it. */
  at: string;
  source: string;
}

/** Transitous asks every app to link its list of data sources. */
export const TRANSITOUS_SOURCES = "https://transitous.org/sources/";

/** OpenStreetMap stops (lib/osm-stops.ts): names only, no times. ODbL asks for this credit and link. */
export const OSM_STOPS_PROV: Provenance = { source: "OpenStreetMap contributors", ageS: null, kind: "static", href: "https://www.openstreetmap.org/copyright" };

/** The stops of a snapshot that came from OpenStreetMap (lib/ambient.ts OsmAmbientStop): no timetable. */
export const osmStops = (a: Pick<Ambient, "stops">) => a.stops.filter((s) => (s as { source?: unknown }).source === "osm");

/** The name to credit for a transit source. */
export const transitCredit = (source: string | null | undefined): string =>
  source === "erdenet-live" ? ERDENET_CREDIT : source === "transitous" ? "Transitous" : source === "u-money" ? "U Money" : source === "vbb" ? VBB_CREDIT : source === "tfl" ? TFL_CREDIT : "Google";

/**
 * Departures from an /api/ambient snapshot received at `at` (ISO). Erdenet minutes are estimates from
 * live positions; Transitous says per departure whether it is real-time (live) or from the timetable.
 */
export function departuresFromAmbient(a: Pick<Ambient, "stops" | "nextBus" | "stopsSource">, at: string): Departure[] {
  const lines = a.stops?.[0]?.lines ?? [];
  // Stop lines with no named source (an older snapshot) are not credited to anyone: the next bus instead.
  const from = a.stopsSource;
  if (lines.length && from) {
    // Only Erdenet's minutes are worked out from vehicle positions; any other source's lines are its timetable.
    const kind = (l: { live?: boolean }): Departure["kind"] => (from === "transitous" || from === "vbb" || from === "tfl" ? (l.live ? "live" : "scheduled") : from === "erdenet-live" ? "estimated" : "scheduled");
    return lines.map((l) => ({ route: l.route, minutes: l.minutes, kind: kind(l), at, source: transitCredit(from) }));
  }
  const b = a.nextBus;
  if (!b) return [];
  const kind = b.kind === "live" ? "live" : b.kind === "estimate" || (!b.kind && b.source === "erdenet-live") ? "estimated" : "scheduled";
  return [{ route: b.line, minutes: b.departsInMin, kind, at: b.at, source: transitCredit(b.source) }];
}

/** Minutes left now; null when the departure has gone or its numbers are not usable. */
export function minutesLeft(d: Departure, now: number | null): number | null {
  if (!Number.isFinite(d.minutes)) return null;
  const at = Date.parse(d.at);
  const left = now == null || !Number.isFinite(at) ? d.minutes : d.minutes - (now - at) / 60_000;
  return left >= 0 ? left : null;
}

/** A live-vehicle count older than this is not called live. */
const LIVE_MAX_S = 120;

const hex = (c: string | null | undefined) => (c && /^#[0-9a-f]{3,8}$/i.test(c) ? c : null);

interface TransitCardProps {
  lang: Lang;
  now: number | null;
  coverage: Coverage;
  departures: Departure[];
  /** The nearest stop and the walk to it. */
  stopName?: string | null;
  walkMin?: number | null;
  /** Stops with no timetable, nearest first: shown with "No timetable data" when coverage is static. A non-finite distance (a typed city's centre) is not shown. */
  /** serves: the lines serving the stop; near: lines with a bus at or near it now (Ulaanbaatar). */
  stops?: { name: string; distanceM: number; serves?: string[]; near?: { line: string; atStop: string }[] }[];
  /** Live vehicles on the map right now (Erdenet feed, Transitous trips). */
  liveBuses?: { count: number; at: string } | null;
  city?: string | null;
  prov?: Provenance | null;
  state?: CardState;
  /** The panel's index as printed at the right of its header ("005"). A plain number only sets the entrance order. */
  index?: string | number;
  onRetry?: () => void;
  onViewRoutes: () => void;
  className?: string;
}

export function TransitCard({ lang, now, coverage, departures, stopName, walkMin, stops, liveBuses, city, prov, state = "ready", index, onRetry, onViewRoutes, className }: TransitCardProps) {
  const t = textFor(lang);
  // Static or no coverage never shows minutes.
  const rows =
    coverage === "static" || coverage === "none"
      ? []
      : departures
          .map((d) => ({ d, left: minutesLeft(d, now) }))
          .filter((r): r is { d: Departure; left: number } => r.left != null)
          .sort((a, b) => a.left - b.left)
          .slice(0, 3);
  const walk = walkMin != null && Number.isFinite(walkMin) && walkMin >= 0 ? Math.round(walkMin) : null;
  const catchable = walk == null ? null : rows.find((r) => r.left >= walk);
  const leave = catchable && walk != null ? Math.floor(catchable.left - walk) : null;
  // Coverage with nothing due is not "no data": the feed answered, nothing is leaving soon.
  const emptyText =
    coverage === "live" || coverage === "scheduled" ? t.noDepartures : named(coverage === "static" ? t.stopsOnly : t.noTransit, city || stopName, t.empty);
  const live = liveBuses && liveBuses.count > 0 && (ageS(liveBuses.at, now) ?? 0) <= LIVE_MAX_S ? liveBuses.count : 0;
  const bare = coverage === "static" ? (stops ?? []).slice(0, 3) : [];
  const shownState: CardState = state === "ready" && !rows.length && !live && !bare.length ? "empty" : state;
  // A row is named by its line and direction, not by the snapshot it came from: the next snapshot
  // then updates the same row, and its minutes roll to the new figure.
  const taken = new Map<string, number>();
  const rowKey = (d: Departure): string => {
    const base = `${d.route}|${d.headsign ?? ""}`;
    const n = taken.get(base) ?? 0;
    taken.set(base, n + 1);
    return `${base}|${n}`;
  };

  return (
    <Card title={t.transit} icon={<Bus />} lang={lang} state={shownState} emptyText={emptyText} prov={prov} onRetry={onRetry}
      index={index}
      className={className}
      footer={
        <button type="button" onClick={onViewRoutes} className="press hud-row cd-row-link readout items-center text-readout">
          {t.viewRoutes}
          <ArrowRight aria-hidden className="cd-row-mark size-4" />
        </button>
      }
    >
      {live > 0 && (
        // The figure rolls when the count changes. A screen reader hears the whole sentence, with the
        // word "live" in it; on screen the green dot stands for that word.
        <p className="cd-count-row">
          <Odometer value={live} label={fill(t.liveBuses, { n: live }, lang)} className="cd-count" />
          <span aria-hidden className="cd-count-caption">
            <LiveDot age={ageS(liveBuses?.at, now)} />
            {fill((UI[lang] ?? UI.en).cards.busesOn, { n: live }, lang)}
          </span>
        </p>
      )}
      {!bare.length && (stopName || walk != null) && (
        <p className={cn("cd-caption", live > 0 && "mt-3")}>
          {stopName}
          {stopName && walk != null && " · "}
          {walk != null && fill(t.walk, { n: walk })}
        </p>
      )}
      {bare.length > 0 && (
        <>
          {/* Said once for the list, not once per stop. */}
          <p className={cn("cd-caption mb-1", live > 0 && "mt-3")}>{t.noTimetable}</p>
          <StaggerRows as="ul" className="cd-rows">
            {bare.map((s, i) => (
              <li key={`${s.name}-${s.distanceM}`} className="hud-row flex min-h-11 items-center gap-3 py-1.5" data-kind="static">
                <span aria-hidden className="hud-letter">{`${letterOf(i)}.`}</span>
                <span className="min-w-0 flex-1 text-copy text-ink [overflow-wrap:anywhere]">
                  {s.name}
                  {!!s.serves?.length && <span lang="mn" className="block text-meta text-ink-faint">{s.serves.join("  ")}</span>}
                  {s.near?.map((b) => <span key={b.line + b.atStop} className="block text-meta text-accent">{fill(t.busNear, { line: b.line, stop: b.atStop })}</span>)}
                </span>
                {distanceText(s.distanceM, lang) && <span className="readout num shrink-0 text-meta text-ink-faint">{distanceText(s.distanceM, lang)}</span>}
              </li>
            ))}
          </StaggerRows>
        </>
      )}
      {leave != null && (
        <p className="cd-leave cd-window">{leave <= 0 ? t.leaveNow : <Counted text={fill(t.leaveIn, { n: leave })} n={leave} />}</p>
      )}
      {rows.length > 0 && (
        <StaggerRows as="ul" className="cd-rows cd-arrivals">
          {rows.map(({ d, left }) => {
            const m = Math.floor(left);
            return (
              <li key={rowKey(d)} className="hud-row cd-arrival" data-kind={d.kind}>
                <span className="cd-route" style={hex(d.color) ? { boxShadow: `inset 3px 0 0 ${hex(d.color)}` } : undefined}>
                  {d.route}
                </span>
                <span className="min-w-0 flex-1 text-copy text-ink [overflow-wrap:anywhere]">
                  {d.headsign ?? ""}
                </span>
                <span className="cd-minutes">
                  {d.kind === "live" && <LiveDot />}
                  {/* An estimate keeps its dashed line; it sits under the whole figure, digits included. */}
                  <span className={cn("cd-minutes-figure cd-window", d.kind === "live" ? "text-live" : d.kind === "scheduled" ? "text-sched" : "border-b border-dashed border-ink-muted text-ink")}>
                    {m < 1 ? t.due : <Counted text={`${m} ${t.min}`} n={m} />}
                  </span>
                  <span className={d.kind === "live" ? "sr-only" : "readout text-meta text-ink-faint"}>{t[d.kind]}</span>
                </span>
              </li>
            );
          })}
        </StaggerRows>
      )}
    </Card>
  );
}
