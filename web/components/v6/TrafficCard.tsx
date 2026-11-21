// Live traffic (replaces the old "nearest taxi" readout). Erdenet: the city's traffic cameras (vehicle
// counts and load, Орхон ТКХДТ), with the busiest roads and their own ages. Elsewhere: Google's traffic
// level on a probe route, labelled Estimated. No data: said by name. The cameras button opens the one
// camera sheet (components/aspire/CameraSheet: Erdenet, Ulaanbaatar, government cameras, YouTube live, OSM).
//
// The panel is one instrument: a dial whose arc is the congestion level with the level's word at its
// centre, the vehicle count as a mono readout whose digits roll when the count changes, and the
// busiest roads as numbered hairline rows. Nothing here prints the word "live": the green dot on the
// source line says it once.

import type { ReactNode } from "react";
import { CarFront } from "lucide-react";
import type { AmbientTraffic, TrafficLevel } from "@/lib/ambient-types";
import type { Load, Traffic } from "@/lib/erdenet-city";
import type { Lang } from "@/lib/lang";
import { UI } from "@/lib/ui-text";
import { Card, ageS, ageText, type CardState, type Provenance } from "@/components/v6/Card";
import { StaggerRows } from "@/components/aspire/NewsStrip";
import { Gauge, Odometer } from "@/components/v6/hud";
import { fill, named, textFor } from "@/components/v6/text";

/** Counts older than this are left out of the totals (matches the server's summary). */
export const FRESH_S = 600;
const GOOGLE_LOAD: Record<TrafficLevel, Load> = { light: "low", moderate: "medium", heavy: "high" };
/** Where a level sits on the dial: one, two or three thirds of the way round. */
const STEP: Record<Load, number> = { low: 1, medium: 2, high: 3 };

/** The words of the city cards that are not in the dashboard copy (lib/ui-text.ts). */
const cardText = (lang: Lang) => (UI[lang] ?? UI.en).cards;

/**
 * The congestion dial. The arc and the step under the word are drawing; the level is said by its
 * word, and the dial as a whole is one image named "Traffic: Heavy".
 */
function LoadDial({ load, word, name }: { load: Load; word: string; name: string }) {
  const n = STEP[load];
  return (
    <Gauge value={n} max={3} label={name} valueText={word} className="cd-dial">
      <div>
        <span className="cd-dial-word">{word}</span>
        <span aria-hidden className="cd-dial-step">
          <b>{`0${n}`}</b>
          {" / 03"}
        </span>
      </div>
    </Gauge>
  );
}

/**
 * A phrase with one number in it ("60 vehicles counted", "+6 min vs free flow") whose number rolls
 * when it changes. The words around the number differ by language, so the phrase is cut at the
 * number itself. A screen reader hears the whole phrase once; the pieces on screen are decoration.
 */
export function Counted({ text, n }: { text: string; n: number }) {
  const digits = String(n);
  // The number as a whole run of digits ("6" is not found inside "16"). No lookbehind: older
  // phones' browsers do not have it.
  let at = -1;
  for (const run of text.matchAll(/[0-9]+/g)) {
    if (run[0] === digits) {
      at = run.index ?? -1;
      break;
    }
  }
  if (at < 0) return <>{text}</>;
  return (
    <>
      {at > 0 && <span aria-hidden>{text.slice(0, at)}</span>}
      <Odometer value={digits} label={text} />
      <span aria-hidden>{text.slice(at + digits.length)}</span>
    </>
  );
}

const freshCameras = (traffic: Traffic | null | undefined, now: number | null) => (traffic?.cameras ?? []).filter((c) => (ageS(c.detectedAt, now) ?? Infinity) <= FRESH_S);

/**
 * The source line the card shows (also the agent's Traffic chip): the city cameras while any is fresh
 * (Live), else Google's probe route (Estimated), else the quiet cameras ("No data"), else nothing.
 */
export function trafficProvenance(traffic: Traffic | null | undefined, google: AmbientTraffic | null | undefined, googleAt: string | null | undefined, credit: string | null | undefined, now: number | null): Provenance | null {
  const fresh = freshCameras(traffic, now);
  if (traffic && (fresh.length || !google)) return { source: credit ?? "", ageS: ageS(traffic.summary.updatedAt, now), kind: fresh.length ? "live" : "none" };
  return google ? { source: "Google", ageS: ageS(googleAt, now), kind: "estimated" } : null;
}

/** The cameras control: opens the camera sheet for the place shown; nothing without a place. */
export function CamerasButton({ lang, onOpen }: { lang: Lang; onOpen?: () => void }) {
  if (!onOpen) return null;
  return (
    <button type="button" onClick={onOpen} className="press hud-btn cd-bracket shrink-0">
      {cardText(lang).cameras}
    </button>
  );
}

interface TrafficCardProps {
  lang: Lang;
  now: number | null;
  city?: string | null;
  /** /api/city traffic (Erdenet cameras). */
  traffic?: Traffic | null;
  credit?: string | null;
  /** The city feed should have answered but did not. */
  down?: boolean;
  /** /api/ambient traffic (Google), and when that snapshot was taken. */
  google?: AmbientTraffic | null;
  googleAt?: string | null;
  /** Opens the camera sheet; omit when the place is not known. */
  onCameras?: () => void;
  /** Under the card (e.g. Erdenet's parking and fuel). */
  footer?: ReactNode;
  state?: CardState;
  /** The panel's index as printed at the right of its header ("003"). A plain number only sets the entrance order. */
  index?: string | number;
  onRetry?: () => void;
  className?: string;
}

export function TrafficCard({ lang, now, city, traffic, credit, down = false, google, googleAt, onCameras, footer, state = "ready", index, onRetry, className }: TrafficCardProps) {
  const t = textFor(lang);
  const title = cardText(lang).traffic;
  const action = <CamerasButton lang={lang} onOpen={onCameras} />;
  const none = named(t.noTraffic, city, t.empty);
  // What the page puts under the card (parking, fuel) is drawn as lettered rows (cards.css).
  const foot = footer ? <div className="cd-lettered">{footer}</div> : footer;
  const card = (prov: Provenance | null, body: ReactNode, s: CardState = state) => (
    <Card title={title} icon={<CarFront />} lang={lang} state={s} prov={prov} onRetry={onRetry} index={index} action={action} emptyText={none} footer={foot} className={className}>
      {body}
    </Card>
  );
  const downNote = down && <p role="status" className="text-copy text-ink-muted">{t.notAnswering}</p>;

  const fresh = freshCameras(traffic, now);
  const googleLoad = google ? GOOGLE_LOAD[google.level] : undefined;
  const prov = trafficProvenance(traffic, googleLoad ? google : null, googleAt, credit, now);

  // City cameras first; when every camera has gone quiet, Google's estimate (if any) is more use.
  if (traffic && (fresh.length || !googleLoad)) {
    const { summary } = traffic;
    const counted = fresh.reduce((n, c) => n + (c.vehicles ?? 0), 0);
    // The server's level is only as good as its cameras: if none is still fresh by our clock
    // (a cached or offline snapshot), the level is not claimed.
    const level = fresh.some((c) => c.load) ? summary.level : null;
    const busiest = level ? summary.busiest.map((name) => fresh.find((c) => c.name === name)).filter((c): c is NonNullable<typeof c> => !!c) : [];
    // The dial on the left, the count beside it, the busiest roads taking the rest of the band; on a
    // narrow card the three wrap one under another.
    return card(
      prov,
      <div className="cd-traffic">
        {level && <LoadDial load={level} word={t.load[level]} name={title} />}
        {(fresh.length > 0 || !level) && (
          <div className="cd-traffic-facts">
            {!level && !fresh.length && <p className="text-copy text-ink-muted">{none}</p>}
            {fresh.length > 0 && (
              <p className="hud-readout cd-window">
                <Counted text={fill(t.vehicles, { n: counted }, lang)} n={counted} />
              </p>
            )}
          </div>
        )}
        {busiest.length > 0 && (
          <div className="cd-traffic-roads">
            <h3 className="cd-caption mb-1">{t.busiest}</h3>
            {/* One grid for all rows (each row a subgrid): load, count and age line up in columns; the
                road name takes what is left and wraps (never cut, so large text and zoom keep it whole). Phones
                drop the age column (the card's source line carries it) so the name keeps its room.
                The rows wipe in one after another the first time the list is seen. */}
            <StaggerRows as="ul" data-rows="busiest" className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto] cd-rows cd-roads">
              {busiest.map((c) => {
                const a = ageS(c.detectedAt, now);
                return (
                  <li key={c.id} className="hud-row col-span-3 grid sm:col-span-4 min-h-10 grid-cols-subgrid items-center py-1">
                    <span lang="mn" className="min-w-0 text-copy text-ink [overflow-wrap:anywhere]">
                      {c.name}
                    </span>
                    <span className="readout text-meta whitespace-nowrap text-ink-muted">{c.load ? t.load[c.load] : ""}</span>
                    {c.vehicles != null ? (
                      // The bare digit is shown; screen readers hear the phrase ("12 vehicles counted").
                      <span className="num text-right font-mono text-copy text-ink">
                        <data aria-hidden value={c.vehicles}>{c.vehicles}</data>
                        <span className="sr-only">{fill(t.vehicles, { n: c.vehicles }, lang)}</span>
                      </span>
                    ) : (
                      <span />
                    )}
                    <span className="readout num hidden text-right text-meta whitespace-nowrap text-ink-faint sm:block">{a != null ? ageText(a, lang) : ""}</span>
                  </li>
                );
              })}
            </StaggerRows>
          </div>
        )}
      </div>,
    );
  }
  if (google && googleLoad) {
    const load = googleLoad;
    const delay = Math.round(google.delayMin);
    return card(
      prov,
      <>
        {downNote}
        <div className={downNote ? "cd-traffic mt-3" : "cd-traffic"}>
          <LoadDial load={load} word={t.load[load]} name={title} />
          {delay >= 1 && (
            <div className="cd-traffic-facts">
              <p className="hud-readout cd-window">
                <Counted text={fill(t.delay, { n: delay })} n={delay} />
              </p>
            </div>
          )}
        </div>
      </>,
    );
  }
  if (down) return card(null, downNote);
  return card(null, null, state === "ready" ? "empty" : state);
}
