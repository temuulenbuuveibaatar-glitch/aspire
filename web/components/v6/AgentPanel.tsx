"use client";

// The right-hand agent panel (spec: AgentPanel). A frame only: the shell passes in the existing voice
// orb, MessageList and Composer, so voice, chat and cards keep one implementation. It adds the header
// (orb, name, a mono tag, spoken answers on/off, expand), the opener line, the sources with their ages,
// and the model label.
//
// Two shapes. Roomy (an empty panel on a tall screen): the orb stands on its own row, inside a radar
// and on a sighting line, with the opener under it. Compact (once a conversation exists, on a short screen, or with spoken
// answers off): the orb sits in the header row and the opener scrolls with the thread, so the thread
// keeps the height and a typed answer is on screen at once.
//
// The panel itself never wipes in: it holds the command line, which must be there from the first
// frame. Only the header, the orb's row and the opener make an entrance, once.

import { useEffect, useLayoutEffect, type ReactNode } from "react";
import { Maximize2, Minimize2, Volume2, VolumeX } from "lucide-react";
import type { Lang } from "@/lib/lang";
import { cn } from "@/lib/utils";
import { ageText, LiveDot, type Provenance } from "@/components/v6/Card";
import { Brackets, Decode, stillNow, useSpotlight } from "@/components/v6/hud";
import { textFor } from "@/components/v6/text";
import "./agent.css";

interface AgentPanelProps {
  lang: Lang;
  /** The agent's name in the header. */
  name?: string;
  /** The <VoiceOrb> element; null when spoken answers are off (a text chat has no orb). */
  orb: ReactNode;
  /** First line before any conversation ("A local instinct. An extra hand."). */
  opener?: ReactNode;
  /** The <MessageList> element. */
  messages: ReactNode;
  /** The <Composer> element. */
  composer: ReactNode;
  /** What the answers are built on, each with its topic ("Weather"), source and age. */
  sources?: (Provenance & { label: string })[];
  /** "Model / harness" label. */
  model?: string | null;
  expanded?: boolean;
  onExpand?: () => void;
  /** The orb moves into the header row and the opener joins the thread. */
  compact?: boolean;
  /** Compact only: the state word beside the name ("Thinking", "Speaking"), in place of the role. */
  status?: string;
  /** The spoken answers switch. `label` never changes (the state is aria-pressed); `hint` is the tooltip. */
  voice?: { on: boolean; label: string; hint: string; disabled?: boolean; onToggle: () => void };
  /** Three digits at the far right of the header ("008"). Decoration. */
  index?: string;
  className?: string;
}

// Effects that must run before the first paint use a layout effect; the server has none to run.
const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;
const EASE = "cubic-bezier(0.25, 1, 0.5, 1)";
const WIPE: Keyframe[] = [
  { clipPath: "inset(0 100% 0 0)", transform: "translateY(12px)", opacity: 0.4 },
  { clipPath: "inset(0 0 0 0)", transform: "translateY(0)", opacity: 1 },
];
const DRAW: Keyframe[] = [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }];

export function AgentPanel({ lang, name = "Aspire", orb, opener, messages, composer, sources = [], model, expanded = false, onExpand, compact = false, status, voice, index, className }: AgentPanelProps) {
  const t = textFor(lang);
  const box = useSpotlight<HTMLElement>();

  // The entrance, once per page load: the name, the orb's row and the opener wipe in 40 ms apart,
  // the header's rule draws across, the sighting line reaches for the orb. Each run ends on the
  // resting state; the thread and the command line are never touched.
  useBeforePaint(() => {
    const el = box.current;
    if (!el || stillNow() || typeof el.animate !== "function") return;
    el.querySelectorAll("[data-ag-boot]").forEach((part, i) => {
      part.animate(WIPE, { duration: 560, delay: 80 + i * 40, easing: EASE, fill: "backwards" });
    });
    el.querySelector(".ag-head-rule")?.animate(DRAW, { duration: 640, delay: 160, easing: EASE, fill: "backwards" });
    el.querySelectorAll(".ag-axis").forEach((line) => {
      line.animate(DRAW, { duration: 560, delay: 320, easing: EASE, fill: "backwards" });
    });
  }, [box]);

  return (
    <aside ref={box} aria-label={`${name}, ${t.agentRole}`} className={cn("hud-panel v6-card flex min-h-0 flex-col", compact ? "gap-3" : "gap-4", className)}>
      <Brackets />
      <header className="ag-head">
        <span aria-hidden className="ag-head-rule" />
        {compact && orb ? <div className="ag-orb">{orb}</div> : null}
        <h2 data-ag-boot className="hud-label ag-name">
          <span aria-hidden className="hud-slash">
            {"//"}
          </span>
          {/* The wordmark already says the name: here it is for assistive tech only. */}
          <span className="sr-only">{name}</span>
        </h2>
        {compact && status ? (
          // The state word settles in each time it changes. Decoration: the status region says it.
          <span aria-hidden data-state className="hud-tag ag-tag">
            <Decode key={status} text={status} />
          </span>
        ) : (
          <span className="hud-tag ag-tag">{t.agentRole}</span>
        )}
        <span className="ag-head-tools">
          {voice && (
            // aria-disabled, not disabled: focus stays put while screen reader mode holds the switch off.
            <button
              type="button"
              onClick={() => !voice.disabled && voice.onToggle()}
              aria-label={voice.label}
              aria-pressed={voice.on}
              aria-disabled={voice.disabled || undefined}
              title={voice.hint}
              data-square
              className="hud-btn ag-voice"
            >
              {voice.on ? <Volume2 aria-hidden className="size-5" /> : <VolumeX aria-hidden className="size-5" />}
            </button>
          )}
          {onExpand && (
            <button type="button" onClick={onExpand} aria-label={t.expand} aria-pressed={expanded} data-square className="hud-btn">
              {expanded ? <Minimize2 aria-hidden className="size-4" /> : <Maximize2 aria-hidden className="size-4" />}
            </button>
          )}
          {index && (
            <span aria-hidden className="hud-index">
              {index}
            </span>
          )}
        </span>
      </header>
      {!compact && orb && (
        <div data-ag-boot className="ag-stage">
          {/* The radar round the orb: still rings at rest. The stylesheet reads the orb's own state
              attribute and turns the sweep, the dashed ring and the ping for it. */}
          <span aria-hidden className="ag-radar">
            <svg viewBox="-100 -100 200 200" fill="none" focusable="false">
              <circle r="99.5" />
              <circle r="72" />
              <circle r="90" pathLength="360" strokeDasharray="0.4 5.6" className="ag-radar-ticks" />
            </svg>
            <svg viewBox="-100 -100 200 200" fill="none" focusable="false" className="ag-radar-dashed">
              <circle r="81" strokeDasharray="2 7" />
            </svg>
            <span className="ag-radar-sweep">
              <i />
            </span>
            <span className="ag-radar-ping" />
          </span>
          <span aria-hidden data-side="left" className="ag-axis" />
          <span aria-hidden data-side="right" className="ag-axis" />
          {orb}
        </div>
      )}
      {/* Short screens (laptops): a smaller opener and no chips, so the starters and the thread keep their room. */}
      {!compact && opener && (
        <div data-ag-boot className="ag-opener [@media(max-height:52rem)]:lg:text-[1.125rem]">
          {opener}
        </div>
      )}
      {/* Desktop: the thread scrolls in its own region. Top padding with a fade of the same height means a
          line scrolled past the top melts away instead of showing half cut, and costs no room at rest;
          scroll-padding keeps a focused or followed message clear of that fade. min-h: the thread never
          collapses, whatever else the panel carries. Phones scroll the page, so no mask there (it would
          also trap the fixed jump-to-latest button in the thread's stacking layer). */}
      <div data-thread-scroll className="relative -mx-2 min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2 lg:min-h-28 lg:scroll-pt-4 lg:pt-4 lg:[mask-image:linear-gradient(to_bottom,transparent,#000_1rem)]">
        {compact && opener && (
          <div data-compact className="ag-opener [@media(max-height:52rem)]:lg:text-[1.125rem]">
            {opener}
          </div>
        )}
        {messages}
      </div>
      {sources.length > 0 && (
        // Desktop shows every source's own panel beside the agent, so the chips would only repeat them.
        <ul aria-label={t.sources} className="ag-sources lg:hidden">
          {sources.map((s) => (
            <li key={s.label} className="ag-source" title={`${s.label} · ${s.source}`}>
              {s.kind === "live" && <LiveDot />}
              <span className="ag-source-k">{s.label}</span>
              <span className="truncate">{s.source}</span>
              {s.ageS != null && <span className="ag-source-age num">{ageText(s.ageS, lang)}</span>}
            </li>
          ))}
        </ul>
      )}
      {model && (
        <p data-muted className="hud-readout ag-model">
          {model}
        </p>
      )}
      {composer && <div className="shrink-0">{composer}</div>}
    </aside>
  );
}
