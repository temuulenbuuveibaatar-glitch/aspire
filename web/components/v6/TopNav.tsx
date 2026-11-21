"use client";

// The instrument bar (spec: TopNav { view, onView, onSearch }): the same solid bar as the opening page,
// kept at the top of the screen. Wordmark at the left; the three views as indexed mono tabs in the
// centre, the current one with an orange index and an orange rule that grows from the left; at the
// right "Search cities" with its keyboard shortcut, "Back to my location" while a searched city is
// shown, and settings. Under the bar a ruler of ticks fills with the page's scroll. On a phone the view
// tabs hide (the page shows a bottom tab bar) and the ruler is a thin line along the bar's foot.
// There is no clock here: the station panel has it.

import { LoaderCircle, LocateFixed, Search, SlidersHorizontal } from "lucide-react";
import { motion, useMotionValueEvent, useScroll, useTransform } from "motion/react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Decode, TickStrip } from "@/components/v6/hud";
import { index3, textFor } from "@/components/v6/text";
import { useMedia } from "@/lib/display-prefs";
import type { Lang } from "@/lib/lang";
import { cn } from "@/lib/utils";
import "./frame.css";

export type V6View = "overview" | "map" | "saved";

interface TopNavProps {
  lang: Lang;
  view: V6View;
  onView: (v: V6View) => void;
  onSearch: () => void;
  onSettings: () => void;
  /**
   * Shown while a searched city replaces the person's own position: goes back to it. When it returns
   * a promise (the position lookup can take 4 to 10 s) the button shows that it is working until the
   * promise settles, and takes no second press meanwhile.
   */
  onMyLocation?: () => void | Promise<unknown>;
  /** Apple keyboard: "Cmd K"; else "Ctrl K". */
  mac?: boolean;
}

/** The entrance order of the bar's parts (frame.css reads it). */
const order = (i: number) => ({ "--fr-i": i }) as CSSProperties;

export function TopNav({ lang, view, onView, onSearch, onSettings, onMyLocation, mac = false }: TopNavProps) {
  const t = textFor(lang);
  const views: [V6View, string][] = [
    ["overview", t.overview],
    ["map", t.cityMap],
    ["saved", t.saved],
  ];
  // The tab names decode only where the tabs show: a phone hides them.
  const desktop = useMedia("(min-width: 64rem)");

  // How far down the page is, as a motion value: the ticks, the phone's line and the figure all
  // follow it without a single render. A page too short to scroll reads 0, not "all of it".
  const { scrollY, scrollYProgress } = useScroll();
  const progress = useTransform([scrollY, scrollYProgress], ([y, p]: number[]) => (y > 0 && Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0));
  const bar = useRef<HTMLElement>(null);
  const figure = useRef<HTMLSpanElement>(null);
  useMotionValueEvent(scrollY, "change", (y) => {
    bar.current?.toggleAttribute("data-scrolled", y > 8);
  });
  useMotionValueEvent(progress, "change", (p) => {
    const el = figure.current;
    const text = index3(Math.round(p * 100));
    // Written only when the whole number changes: at most a hundred times over the page.
    if (el && el.textContent !== text) el.textContent = text;
  });

  // "Back to my location" asks the device for its position, which can take seconds.
  const [locating, setLocating] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const locate = () => {
    if (locating || !onMyLocation) return;
    const done: unknown = onMyLocation();
    if (!(done instanceof Promise)) return;
    setLocating(true);
    const rest = () => {
      if (mounted.current) setLocating(false);
    };
    void done.then(rest, rest);
  };

  return (
    <header ref={bar} className="fr-bar">
      <nav aria-label={t.mainNav} className="fr-bar-row">
        {/* Same wordmark as the homepage: one "Aspire", never a stray "a" mark beside it. */}
        <button type="button" onClick={() => onView("overview")} style={order(0)} className="press fr-word font-display text-wordmark text-ink uppercase">
          Aspire
        </button>
        <ul className="fr-tabs">
          {views.map(([v, label], i) => {
            const current = view === v;
            return (
              <li key={v} style={order(i + 1)}>
                <button type="button" aria-current={current ? "page" : undefined} onClick={() => onView(v)} className="press hud-rule fr-tab">
                  {/* No numeral on a tab: the panels own the 001 to 007 indices. The current view gets a
                      6 px orange square instead. */}
                  <span aria-hidden className="fr-tab-sq" data-active={current || undefined} />
                  <Decode text={label} play={desktop} delay={160 + i * 60} />
                </button>
              </li>
            );
          })}
        </ul>
        <div className="fr-tools">
          <button
            id="aspire-search"
            type="button"
            onClick={onSearch}
            aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}
            style={order(4)}
            className="press hud-btn max-sm:w-11 max-sm:px-0"
          >
            <Search aria-hidden className="size-4 shrink-0" />
            <span className="hidden sm:inline">{t.search}</span>
            <span className="sr-only sm:hidden">{t.search}</span>
            <kbd className="fr-kbd hidden xl:inline">{mac ? "Cmd K" : "Ctrl K"}</kbd>
          </button>
          {onMyLocation && (
            // aria-disabled, not disabled: a natively disabled button would drop keyboard focus.
            <button
              type="button"
              onClick={locate}
              title={t.myLocation}
              aria-busy={locating || undefined}
              aria-disabled={locating || undefined}
              style={order(5)}
              className={cn("press hud-btn max-xl:w-11 max-xl:px-0", locating && "cursor-default")}
            >
              {locating ? <LoaderCircle aria-hidden className="size-4 shrink-0 animate-spin still:animate-none" /> : <LocateFixed aria-hidden className="size-4 shrink-0" />}
              <span className="hidden xl:inline">{t.myLocation}</span>
              <span className="sr-only xl:hidden">{t.myLocation}</span>
            </button>
          )}
          <button type="button" onClick={onSettings} aria-label={t.settings} data-square style={order(6)} className="press hud-btn">
            <SlidersHorizontal aria-hidden className="size-5" />
          </button>
        </div>
        {/* Phones: how far down the page is. */}
        <motion.span aria-hidden className="fr-line" style={{ scaleX: progress }} />
      </nav>
      {/* Wide screens: the same reading as a ruler of ticks, and in digits at its end. */}
      <div aria-hidden className="fr-strip">
        <TickStrip progress={progress} className="fr-ticks" />
        <span ref={figure} className="fr-pos">
          000
        </span>
      </div>
    </header>
  );
}
