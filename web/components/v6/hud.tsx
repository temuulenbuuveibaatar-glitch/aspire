"use client";

// The instrument parts the signed-in app is drawn with: the hairline panel, rolling figures, lines
// that decode, gauges, corner brackets, the scan line, the tick strip, level bars, and the pointer
// effects. The opening page draws the same instruments (components/landing/story), so the two read
// as one product; these are the app's own copies because the landing ones are tied to its scroll.
//
// One rule holds for every part: what React renders is the finished state. That is the server's
// HTML, a page without JavaScript, reduced motion and Calm mode. Motion is added afterwards, from
// effects, through the Web Animations API or motion values, so nothing here re-renders per frame
// and nothing is left half drawn if a script never runs. Only transform, opacity, clip-path and
// stroke offsets move. Nothing loops: every effect is a single run that ends on the resting state.

import {
  Children,
  createElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { animate, isMotionValue, motion, useMotionValue, useSpring, useTransform, type MotionValue } from "motion/react";
import { useMedia, useStill } from "@/lib/display-prefs";
import { cn } from "@/lib/utils";
import "./hud.css";

/** The instrument curve (the --ease-quart token), for the Web Animations API. */
const EASE = "cubic-bezier(0.25, 1, 0.5, 1)";
const FINE = "(hover: hover) and (pointer: fine)";
/** Children of a group start this far apart. */
const STAGGER_MS = 40;

// Effects that must run before the first paint use a layout effect; the server has none to run.
const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/**
 * Is motion off right now? Read from the device and <html>, not from React state: a hook answers
 * "no" while the page hydrates, and an effect that trusted it would animate for someone who asked
 * for stillness. The layout's inline script has set data-calm before any effect runs.
 */
export function stillNow(): boolean {
  if (typeof window === "undefined") return true;
  if (document.documentElement.dataset.calm === "true") return true;
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** One run of a Web Animation, or nothing when motion is off or the browser has no such API. */
function run(el: Element | null | undefined, frames: Keyframe[], options: KeyframeAnimationOptions): void {
  if (!el || typeof el.animate !== "function" || stillNow()) return;
  el.animate(frames, { easing: EASE, ...options });
}

/* ------------------------------------------------------------------ */
/* First view                                                          */
/* ------------------------------------------------------------------ */

// Every part that waits to be seen shares this one observer: a page of forty panels would otherwise
// carry forty of them.
const seen = new Map<Element, Set<(visible: boolean) => void>>();
let observer: IntersectionObserver | null = null;

function watchView(el: Element, onChange: (visible: boolean) => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    onChange(true);
    return () => {};
  }
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const e of entries) seen.get(e.target)?.forEach((tell) => tell(e.isIntersecting));
    },
    // Any part of the box counts as seen. A margin would strand a short line at the very foot of
    // a page, which can never scroll further into view, in its waiting state for good.
    { threshold: 0 },
  );
  // Two parts may wait on the same box (a panel that reveals and a hook a builder added to it).
  const waiting = seen.get(el) ?? new Set();
  seen.set(el, waiting);
  waiting.add(onChange);
  observer.observe(el);
  return () => {
    waiting.delete(onChange);
    if (waiting.size > 0) return;
    seen.delete(el);
    observer?.unobserve(el);
  };
}

/**
 * Holds an element in a waiting state (the attribute `attr`, styled in hud.css) from before the
 * first paint until it enters the viewport, then removes the attribute and calls `play`. Once per
 * mount. Does nothing when motion is off, so the element simply stays as rendered.
 */
function useFirstView<T extends Element>(ref: RefObject<T | null>, attr: string, play: (el: T) => void, off = false): void {
  const still = useStill();
  const played = useRef(false);
  const latest = useRef(play);
  useBeforePaint(() => {
    latest.current = play;
  });
  useBeforePaint(() => {
    const el = ref.current;
    if (!el || off || still || played.current || stillNow() || typeof el.animate !== "function") return;
    el.setAttribute(attr, "wait");
    let fired = false;
    let stop = () => {};
    stop = watchView(el, (visible) => {
      if (!visible || fired) return;
      fired = true;
      played.current = true;
      stop();
      el.removeAttribute(attr);
      latest.current(el);
    });
    if (fired) stop();
    return () => {
      stop();
      el.removeAttribute(attr);
    };
  }, [ref, attr, off, still]);
}

/* ------------------------------------------------------------------ */
/* Reveal                                                              */
/* ------------------------------------------------------------------ */

const WIPE: Keyframe[] = [
  { clipPath: "inset(0 100% 0 0)", transform: "translateY(12px)", opacity: 0.4 },
  { clipPath: "inset(0 0 0 0)", transform: "translateY(0)", opacity: 1 },
];
const WIPE_MS = 560;

export interface RevealOptions {
  /** Milliseconds before the wipe starts. */
  delay?: number;
  /** Wipe the children one after another (40 ms apart) instead of the element itself. A child's own `--hud-i` sets its place in the order. */
  stagger?: boolean;
  /** No reveal: the element is simply there. */
  off?: boolean;
}

/** The reveal as a hook, for an element that cannot take a wrapper (a grid item, a section). */
export function useReveal<T extends HTMLElement>(ref: RefObject<T | null>, { delay = 0, stagger = false, off = false }: RevealOptions = {}): void {
  useFirstView(
    ref,
    stagger ? "data-hud-reveal-children" : "data-hud-reveal",
    (el) => {
      const targets = stagger ? (Array.from(el.children) as HTMLElement[]) : [el];
      targets.forEach((target, i) => {
        const own = stagger ? target.style.getPropertyValue("--hud-i").trim() : "";
        const place = stagger ? (own !== "" && Number.isFinite(Number(own)) ? Number(own) : i) : 0;
        run(target, WIPE, { duration: WIPE_MS, delay: delay + place * STAGGER_MS, fill: "backwards" });
      });
      // A panel's own label gets the bar wipe as it arrives: the text opens behind an orange bar that
      // then draws back (hud.css [data-kick]). A class flip only; the stylesheet does the moving.
      if (!stagger) {
        const label = el.querySelector<HTMLElement>(":scope > .hud-panel-head .hud-label-text");
        if (label) {
          label.style.setProperty("--kick-d", `${delay + 80}ms`);
          label.setAttribute("data-kick", "");
        }
      }
    },
    off,
  );
}

type RevealTag = "div" | "section" | "article" | "aside" | "header" | "footer" | "ul" | "ol" | "li" | "p" | "span";

export interface RevealProps extends HTMLAttributes<HTMLElement>, RevealOptions {
  as?: RevealTag;
}

/** Once, when it enters the viewport: a wipe from the left and a 12 px rise. */
export function Reveal({ as = "div", delay, stagger, off, className, children, ...rest }: RevealProps) {
  const ref = useRef<HTMLElement | null>(null);
  useReveal(ref, { delay, stagger, off });
  return createElement(as, { ...rest, ref, className: cn("hud-reveal", className) }, children);
}

/* ------------------------------------------------------------------ */
/* LineReveal                                                          */
/* ------------------------------------------------------------------ */

type LineTag = "div" | "p" | "h1" | "h2" | "h3" | "h4" | "span";

export interface LineRevealProps extends HTMLAttributes<HTMLElement> {
  /** The lines, top to bottom. Without it each child is one line. */
  lines?: ReactNode[];
  as?: LineTag;
  /** Milliseconds before the first line rises. */
  delay?: number;
}

/** Text whose lines rise out of a mask, 40 ms apart, the first time it is seen. The text is real text throughout. */
export function LineReveal({ lines, as = "div", delay = 0, className, children, ...rest }: LineRevealProps) {
  const ref = useRef<HTMLElement | null>(null);
  useFirstView(ref, "data-hud-lines", (el) => {
    el.querySelectorAll(".hud-line-in").forEach((line, i) => {
      run(line, [{ transform: "translateY(110%)" }, { transform: "translateY(0)" }], { duration: 640, delay: delay + i * STAGGER_MS, fill: "backwards" });
    });
  });
  const items = lines ?? Children.toArray(children);
  return createElement(
    as,
    { ...rest, ref, className: cn("hud-lines", className) },
    items.map((line, i) => (
      <span key={i} className="hud-line">
        <span className="hud-line-in">{line}</span>
      </span>
    )),
  );
}

/* ------------------------------------------------------------------ */
/* Live dot                                                            */
/* ------------------------------------------------------------------ */

interface Reading {
  key: unknown;
  age: number | null | undefined;
}

/**
 * Did a reading change between two renders? Never on the first one (`was` is null): a mount is not
 * news. A changed key counts, and so does an age that dropped by more than a second, which is what
 * a fresher reading looks like while the clock otherwise only makes ages grow.
 */
export function readingChanged(was: Reading | null, now: Reading): boolean {
  if (!was) return false;
  if (!Object.is(was.key, now.key)) return true;
  return typeof was.age === "number" && typeof now.age === "number" && now.age < was.age - 1;
}

const PULSE: Keyframe[] = [
  { transform: "scale(1)", opacity: 0.55 },
  { transform: "scale(2.6)", opacity: 0, offset: 0.7 },
  { transform: "scale(2.6)", opacity: 0 },
];

export interface LiveProps {
  /** Draw the dot at all (false renders nothing). */
  on?: boolean;
  /** The dot pulses three times when this changes. */
  pulseKey?: string | number | null;
  /** The reading's age in seconds: a drop means newer data arrived, and the dot pulses. */
  age?: number | null;
  className?: string;
}

/** The green dot of a live reading. It rests; it pulses three times when the reading turns live or changes. Decoration: the word beside it says "live". */
export function Live({ on = true, pulseKey = null, age, className }: LiveProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const prev = useRef<(Reading & { on: boolean }) | null>(null);
  useEffect(() => {
    const was = prev.current;
    prev.current = { on, key: pulseKey, age };
    if (!was || !on) return;
    if (!was.on || readingChanged(was, { key: pulseKey, age })) {
      run(ref.current, PULSE, { duration: 1100, iterations: 3, easing: "ease-out", pseudoElement: "::after" });
    }
  }, [on, pulseKey, age]);
  if (!on) return null;
  return <span ref={ref} aria-hidden className={cn("hud-live", className)} />;
}

/* ------------------------------------------------------------------ */
/* Scan line                                                           */
/* ------------------------------------------------------------------ */

export interface ScanOnChangeProps {
  /** The line crosses when this value changes. */
  watch?: unknown;
  /** Or: the reading's age in seconds. A drop means newer data arrived. */
  age?: number | null;
  /** "x": a vertical line crossing left to right. "y": a horizontal line crossing top to bottom. */
  axis?: "x" | "y";
  className?: string;
}

/** One thin line crossing its parent in 250 ms when the watched value changes. Never on mount. The parent must be positioned. */
export function ScanOnChange({ watch, age, axis = "x", className }: ScanOnChangeProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const prev = useRef<Reading | null>(null);
  useEffect(() => {
    const was = prev.current;
    const now = { key: watch, age };
    prev.current = now;
    if (!readingChanged(was, now)) return;
    const from = axis === "x" ? "translateX(-100%)" : "translateY(-100%)";
    const to = axis === "x" ? "translateX(0)" : "translateY(0)";
    run(
      ref.current?.firstElementChild,
      [
        { transform: from, opacity: 1 },
        { transform: to, opacity: 1, offset: 0.9 },
        { transform: to, opacity: 0 },
      ],
      { duration: 250, easing: "linear" },
    );
  }, [watch, age, axis]);
  return (
    <span ref={ref} aria-hidden className={cn("hud-scan", className)} data-axis={axis}>
      <i />
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Brackets                                                            */
/* ------------------------------------------------------------------ */

export interface BracketsProps {
  /** Draw the corners in when the box appears (default). False: they are simply there. */
  draw?: boolean;
  className?: string;
}

/** Four corner marks on the nearest positioned ancestor. */
export function Brackets({ draw = true, className }: BracketsProps) {
  const ref = useRef<HTMLSpanElement>(null);
  useBeforePaint(() => {
    if (!draw || !ref.current) return;
    Array.from(ref.current.children).forEach((corner, i) => {
      run(corner, [{ transform: "scale(0)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }], { duration: 420, delay: i * 50, fill: "backwards" });
    });
  }, [draw]);
  return (
    <span ref={ref} aria-hidden className={cn("hud-brackets", className)}>
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Spotlight                                                           */
/* ------------------------------------------------------------------ */

/**
 * A soft light that follows the pointer along the element's border. Put the returned ref on the
 * box. The pointer's place goes into --hud-mx and --hud-my on that one element (the two are
 * registered as non-inherited in hud.css, so no child restyles), at most once per frame. Mouse
 * only, and never in still mode. The element's ::after draws the light, so it must not use one.
 */
export function useSpotlight<T extends HTMLElement = HTMLElement>(on = true): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const still = useStill();
  const fine = useMedia(FINE);
  useEffect(() => {
    const el = ref.current;
    if (!el || !on || still || !fine) return;
    let frame = 0;
    let x = 0;
    let y = 0;
    const paint = () => {
      frame = 0;
      const box = el.getBoundingClientRect();
      el.style.setProperty("--hud-mx", `${Math.round(x - box.left)}px`);
      el.style.setProperty("--hud-my", `${Math.round(y - box.top)}px`);
    };
    const move = (e: PointerEvent) => {
      x = e.clientX;
      y = e.clientY;
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const enter = (e: PointerEvent) => {
      move(e);
      el.setAttribute("data-hud-spot", "lit");
    };
    const leave = () => el.setAttribute("data-hud-spot", "");
    // An attribute, not a class: React rewrites the class list whenever className changes.
    el.setAttribute("data-hud-spot", "");
    el.addEventListener("pointerenter", enter);
    el.addEventListener("pointermove", move, { passive: true });
    el.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("pointerenter", enter);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
      el.removeAttribute("data-hud-spot");
      el.style.removeProperty("--hud-mx");
      el.style.removeProperty("--hud-my");
    };
  }, [on, still, fine]);
  return ref;
}

/* ------------------------------------------------------------------ */
/* Panel                                                               */
/* ------------------------------------------------------------------ */

export interface PanelProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  /** The panel's name: the mono label of the header row, and the section's accessible name. */
  label: ReactNode;
  /** Three digits at the far right of the header ("003"). Decoration. */
  index?: string;
  /** A control at the right of the header, before the index. */
  action?: ReactNode;
  /** A green dot after the label: this panel shows a live reading. */
  live?: boolean;
  /** The live dot pulses three times when this changes. */
  pulseKey?: string | number | null;
  /** The reading's age in seconds. A drop (newer data) sends the scan line across and pulses the dot. */
  age?: number | null;
  /** The scan line crosses when this value changes. */
  scanKey?: unknown;
  /** Corner brackets. */
  brackets?: boolean;
  /** The pointer light along the border (default on; mouse only). */
  spotlight?: boolean;
  /** Wipe the panel in the first time it is seen: true, or the delay in milliseconds. */
  reveal?: boolean | number;
  as?: "section" | "article" | "aside";
  /** The header label's element (default h2). */
  heading?: "h2" | "h3" | "h4";
  ref?: Ref<HTMLElement>;
}

/** The hairline box every card is: `// LABEL` at the left of its header, an action and a three-digit index at the right, the content below. */
export function Panel({
  label,
  index,
  action,
  live = false,
  pulseKey,
  age,
  scanKey,
  brackets = false,
  spotlight = true,
  reveal = false,
  as = "section",
  heading = "h2",
  ref,
  className,
  children,
  ...rest
}: PanelProps) {
  const id = useId();
  const box = useSpotlight<HTMLElement>(spotlight);
  useReveal(box, { off: reveal === false, delay: typeof reveal === "number" ? reveal : 0 });
  const setRef = useCallback(
    (el: HTMLElement | null) => {
      box.current = el;
      if (typeof ref === "function") ref(el);
      else if (ref) ref.current = el;
    },
    [box, ref],
  );
  return createElement(
    as,
    { ...rest, ref: setRef, "aria-labelledby": rest["aria-label"] ? undefined : id, className: cn("hud-panel", className) },
    brackets && <Brackets />,
    <ScanOnChange watch={scanKey} age={age} />,
    <header className="hud-panel-head">
      {createElement(
        heading,
        { id, className: "hud-label" },
        <span aria-hidden className="hud-slash">
          {"//"}
        </span>,
        <span className="hud-label-text">{label}</span>,
        live && <Live pulseKey={pulseKey} age={age} />,
      )}
      {(action != null || index) && (
        <div className="hud-panel-tools">
          {action}
          {index && (
            <span aria-hidden className="hud-index">
              {index}
            </span>
          )}
        </div>
      )}
    </header>,
    children,
  );
}

/* ------------------------------------------------------------------ */
/* Odometer                                                            */
/* ------------------------------------------------------------------ */

const isDigit = (ch: string | undefined): ch is string => ch !== undefined && ch >= "0" && ch <= "9";

/** The number a figure stands for, to tell a rise from a fall (a leading minus sign counts). NaN when it has none. */
function numberIn(text: string): number {
  return Number.parseFloat(text.replace(/\u2212/g, "-").replace(/[^0-9.-]/g, ""));
}

const ROLL_MS = 520;

// Each changed digit rolls one row: the old digit leaves, the new one arrives, and the digit that
// would come next shows faintly behind it. Places are counted from the right, so 9 turning into 10
// rolls the units and lets the new tens digit rise from nothing.
function rollDigits(root: HTMLElement, was: string | null, text: string): void {
  if (stillNow()) return;
  const now = Array.from(text);
  const old = was === null ? null : Array.from(was);
  const up = was === null || !(numberIn(text) < numberIn(was));
  let order = 0;
  root.querySelectorAll<HTMLElement>(".hud-odo-cell").forEach((cell) => {
    const place = Number(cell.dataset.place);
    const digit = now[now.length - 1 - place];
    if (!isDigit(digit)) return;
    // A first roll has no earlier figure: each digit arrives from the one before it.
    const before = old ? old[old.length - 1 - place] : String((Number(digit) + 9) % 10);
    if (before === digit) return;
    const reel = cell.firstElementChild;
    if (!reel || reel.children.length < 3) return;
    const [oldEl, nowEl, nextEl] = Array.from(reel.children);
    oldEl.textContent = isDigit(before) ? before : "";
    nextEl.textContent = String((Number(digit) + (up ? 1 : 9)) % 10);
    cell.dataset.dir = up ? "up" : "down";
    const timing = { duration: ROLL_MS, delay: order++ * STAGGER_MS, fill: "backwards" as const };
    run(reel, [{ transform: `translateY(${up ? "100%" : "-100%"})` }, { transform: "translateY(0)" }], timing);
    run(oldEl, [{ opacity: 1 }, { opacity: 0.1, offset: 0.7 }, { opacity: 0 }], timing);
    run(nowEl, [{ opacity: 0.1 }, { opacity: 1 }], timing);
    run(nextEl, [{ opacity: 0 }, { opacity: 0.1, offset: 0.4 }, { opacity: 0.1, offset: 0.7 }, { opacity: 0 }], timing);
  });
}

export interface OdometerProps {
  /** The figure as it should read: a temperature with its sign, "20:26:07", 57. */
  value: string | number;
  /** Roll every digit in when the figure first appears (the boot sequence). Otherwise only changes roll. */
  rollOnMount?: boolean;
  /** What assistive technology reads instead of the bare figure. */
  label?: string;
  className?: string;
}

/** A figure whose changed digits roll like an odometer. Tabular, so its width never jumps. Assistive technology reads the plain value. */
export function Odometer({ value, rollOnMount = false, label, className }: OdometerProps) {
  const text = String(value);
  const chars = Array.from(text);
  const root = useRef<HTMLSpanElement>(null);
  const prev = useRef<string | null>(null);
  useBeforePaint(() => {
    const was = prev.current;
    prev.current = text;
    if (!root.current) return;
    if (was === null ? !rollOnMount : was === text) return;
    rollDigits(root.current, was, text);
  }, [text, rollOnMount]);
  return (
    <span ref={root} className={cn("hud-odo", className)}>
      <span className="sr-only">{label ?? text}</span>
      <span aria-hidden className="hud-odo-row">
        {chars.map((ch, i) => {
          const place = chars.length - 1 - i;
          return isDigit(ch) ? (
            <span key={`d${place}`} className="hud-odo-cell" data-place={place}>
              <span className="hud-odo-reel">
                <span className="hud-odo-ghost hud-odo-old" />
                <span className="hud-odo-now">{ch}</span>
                <span className="hud-odo-ghost hud-odo-next" />
              </span>
            </span>
          ) : (
            <span key={`c${place}`} className="hud-odo-sep">
              {ch}
            </span>
          );
        })}
      </span>
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Decode                                                              */
/* ------------------------------------------------------------------ */

/** The longest the effect ever runs. */
export const DECODE_MS = 560;
const LATIN = "ABCDEFGHKLMNPRSTUVXYZ0123456789";
const CYRILLIC = "АБВГДЕЖИКЛМНПРСТУФХЦЧШЭЯ";

/** How long a line of `chars` characters takes: short lines are quicker, none runs past the cap. */
export function decodeMs(chars: number): number {
  return Math.min(DECODE_MS, 120 + Math.max(0, chars) * 24);
}

// A stand-in is a letter or digit of the same alphabet and case. Spaces, punctuation and Chinese
// stay themselves, so the scrambled line keeps the width and the line breaks of the real one.
function standIn(ch: string, n: number): string {
  const set = /[a-z0-9]/i.test(ch) ? LATIN : /[Ѐ-ӿ]/.test(ch) ? CYRILLIC : null;
  if (!set) return ch;
  const pick = set[n % set.length] ?? ch;
  return ch === ch.toLowerCase() && ch !== ch.toUpperCase() ? pick.toLowerCase() : pick;
}

/** The line with its first `settled` characters in place and the rest standing in. Pure. `settled` at or past the end gives the text itself. */
export function decodeFrame(text: string, settled: number, tick: number): string {
  const chars = Array.from(text);
  if (settled >= chars.length) return text;
  const from = Math.max(0, Math.floor(settled));
  return chars.map((ch, i) => (i < from ? ch : standIn(ch, i * 7 + tick * 13 + ch.charCodeAt(0)))).join("");
}

export interface DecodeProps {
  text: string;
  /** The line decodes once, the first time this is true (default: when it appears). */
  play?: boolean;
  /** Milliseconds the line waits, scrambled, before it starts to settle. */
  delay?: number;
  className?: string;
}

/**
 * A line that settles left to right out of scrambled glyphs, in under 600 ms. The real text is the
 * element's text from the first render to the last; the scramble is painted in an overlay that
 * assistive technology never sees, so nobody hears, copies or finds a half-settled line.
 */
export function Decode({ text, play = true, delay = 0, className }: DecodeProps) {
  const host = useRef<HTMLSpanElement>(null);
  const over = useRef<HTMLSpanElement>(null);
  const done = useRef(false);
  const latest = useRef(text);
  useBeforePaint(() => {
    latest.current = text;
  });
  useBeforePaint(() => {
    const el = host.current;
    const fx = over.current;
    if (!play || done.current || !el || !fx) return;
    if (stillNow()) return;
    const total = Array.from(latest.current).length;
    const ms = decodeMs(total);
    let frame = 0;
    let count = 0;
    let t0 = 0;
    let shown = "";
    const paint = (settled: number) => {
      const next = decodeFrame(latest.current, settled, Math.floor(count / 3));
      if (next !== shown) fx.textContent = shown = next;
    };
    const rest = () => {
      el.removeAttribute("data-hud-decode");
      fx.textContent = "";
    };
    const step = (now: number) => {
      if (!t0) t0 = now;
      const p = (now - t0) / ms;
      if (p >= 1) {
        done.current = true;
        rest();
        return;
      }
      count++;
      paint(Math.floor(p * total));
      frame = requestAnimationFrame(step);
    };
    el.setAttribute("data-hud-decode", "");
    paint(0);
    const timer = window.setTimeout(() => {
      frame = requestAnimationFrame(step);
    }, Math.max(0, delay));
    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
      rest();
    };
  }, [play, delay]);
  return (
    <span ref={host} className={cn("hud-decode", className)}>
      <span className="hud-decode-text">{text}</span>
      <span ref={over} aria-hidden className="hud-decode-fx" />
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Gauge                                                               */
/* ------------------------------------------------------------------ */

/** How far round the arc goes, 0 to 1, or null when there is no reading to draw. */
export function gaugeFill(value: number | null | undefined, min = 0, max = 100): number | null {
  if (value == null || !Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max) || max === min) return null;
  return clamp01((value - min) / (max - min));
}

const ART = { viewBox: "-100 -100 200 200", fill: "none", "aria-hidden": true, focusable: false } as const;

export interface GaugeProps {
  /** The reading. null or undefined draws the ring with no arc. */
  value: number | null | undefined;
  min?: number;
  max?: number;
  /** What the gauge measures. With it the gauge is one image named "label: value" and its children are decoration; without it the drawing is hidden and the children are read as they are. */
  label?: string;
  /** The value in words for the accessible name ("57, moderate"). Defaults to the number. */
  valueText?: string;
  /** Tick marks round the ring (default on). */
  ticks?: boolean;
  /** The axis marks and the centre cross (default on). */
  crosshair?: boolean;
  className?: string;
  /** Centred inside the ring: the figure, a word, the orb. */
  children?: ReactNode;
}

/**
 * The instrument dial: a hairline circle, tick marks, a crosshair, and an orange arc from twelve
 * o'clock for the value. The arc sweeps from zero the first time the gauge is seen and eases to
 * each new value. Square: give it a width.
 */
export function Gauge({ value, min = 0, max = 100, label, valueText, ticks = true, crosshair = true, className, children }: GaugeProps) {
  const ref = useRef<HTMLDivElement>(null);
  const fill = gaugeFill(value, min, max);
  // Held at zero until seen; hud.css lets go with a transition, so the arc draws itself.
  useFirstView(ref, "data-hud-gauge", () => {}, fill === null);
  const said = valueText ?? (value != null && Number.isFinite(value) ? String(value) : "");
  return (
    <div
      ref={ref}
      className={cn("hud-gauge", className)}
      role={label ? "img" : undefined}
      aria-label={label ? (said ? `${label}: ${said}` : label) : undefined}
      style={fill === null ? undefined : ({ "--hud-fill": fill } as CSSProperties)}
    >
      {/* The same drawing as the opening page's gauge, so the two instruments match line for line. */}
      <svg {...ART} className="hud-gauge-ring" stroke="currentColor">
        <circle r="98.5" strokeOpacity="0.26" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        {ticks && (
          <>
            {/* Ticks are dashes of a wide stroke: the dash is the tick's width, the stroke its length. */}
            <circle r="94" strokeOpacity="0.4" strokeWidth="3" pathLength="360" strokeDasharray="0.34 2.66" strokeDashoffset="0.17" />
            <circle r="92.75" strokeOpacity="0.62" strokeWidth="5.5" pathLength="360" strokeDasharray="0.34 29.66" strokeDashoffset="0.17" />
          </>
        )}
        {crosshair && (
          <>
            <path d="M0 -98.5V-82M0 98.5V82M-98.5 0H-82M98.5 0H82" strokeOpacity="0.7" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            <path d="M-4.5 0H4.5M0 -4.5V4.5" strokeOpacity="0.5" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          </>
        )}
      </svg>
      {fill !== null && (
        <svg {...ART} className="hud-gauge-arc">
          {/* Turned so the arc starts at the top; pathLength 1 makes --hud-fill the share drawn. */}
          <circle className="hud-arc" r="98.5" pathLength="1" transform="rotate(-90)" />
          <path className="hud-arc-end" d="M0 -98.5V-78" />
        </svg>
      )}
      {children != null && <div className="hud-gauge-core">{children}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* TickStrip and Bars                                                  */
/* ------------------------------------------------------------------ */

/**
 * A number or a motion value as one motion value. A motion value is followed as it is (a scroll
 * position, a microphone level); a plain number glides to each new value over `glide` seconds,
 * or jumps when motion is off.
 */
function useLevel(input: number | MotionValue<number>, glide: number): MotionValue<number> {
  const own = useMotionValue(isMotionValue(input) ? input.get() : input);
  useEffect(() => {
    if (isMotionValue(input)) {
      own.set(input.get());
      return input.on("change", (v) => own.set(v));
    }
    if (glide <= 0 || stillNow()) {
      own.set(input);
      return;
    }
    const controls = animate(own, input, { duration: glide, ease: [0.25, 1, 0.5, 1] });
    return () => controls.stop();
  }, [input, own, glide]);
  return own;
}

export interface TickStripProps {
  /** 0 to 1: a number, or a motion value (page scroll, a running task). */
  progress: number | MotionValue<number>;
  /** Names the strip as a progress bar. Without it the strip is decoration. */
  label?: string;
  className?: string;
}

/** A row of thin vertical ticks that fills in orange from the left with progress. Two transforms move; nothing else. */
export function TickStrip({ progress, label, className }: TickStripProps) {
  const level = useLevel(progress, 0.25);
  // The orange ticks sit in a window that slides in from the left while they slide back by as
  // much: they stay put on screen and the window uncovers them.
  const windowX = useTransform(level, (p) => `${(clamp01(p) - 1) * 100}%`);
  const ticksX = useTransform(level, (p) => `${(1 - clamp01(p)) * 100}%`);
  const meter = label
    ? ({ role: "progressbar", "aria-label": label, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": typeof progress === "number" ? Math.round(clamp01(progress) * 100) : undefined } as const)
    : ({ "aria-hidden": true } as const);
  return (
    <span {...meter} className={cn("hud-ticks", className)}>
      <motion.span className="hud-ticks-window" style={{ x: windowX }}>
        <motion.span className="hud-ticks-fill" style={{ x: ticksX }} />
      </motion.span>
    </span>
  );
}

/** The shape of the row: each bar answers the same level a little differently, like a spectrum. */
const barShare = (i: number): number => 0.45 + 0.55 * Math.abs(Math.sin((i + 1) * 2.399));

function Bar({ level, share }: { level: MotionValue<number>; share: number }) {
  const scaleY = useTransform(level, (l) => Math.max(0.08, clamp01(l) * share));
  return <motion.i style={{ scaleY }} />;
}

export interface BarsProps {
  /** 0 to 1: a number, or a motion value fed from the microphone or the voice. */
  level: number | MotionValue<number>;
  /** How many bars (default 16). */
  count?: number;
  className?: string;
}

/** A row of thin bars whose heights follow a level. Decoration: the voice state is said in words elsewhere. */
export function Bars({ level, count = 16, className }: BarsProps) {
  const still = useStill();
  // In still mode a moving level is not followed: the row rests at half height.
  const followed = useLevel(still && isMotionValue(level) ? 0.5 : level, 0);
  return (
    <span aria-hidden className={cn("hud-bars", className)}>
      {Array.from({ length: Math.max(1, Math.floor(count)) }, (_, i) => (
        <Bar key={i} level={followed} share={barShare(i)} />
      ))}
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Magnetic                                                            */
/* ------------------------------------------------------------------ */

export interface MagneticProps {
  /** The one control to pull. */
  children: ReactNode;
  /** The furthest it moves, in pixels. Never more than 4. */
  max?: number;
  className?: string;
}

/** Pulls its child a few pixels toward the pointer on a spring. Mouse only, never in still mode; the child itself is untouched. */
export function Magnetic({ children, max = 4, className }: MagneticProps) {
  const still = useStill();
  const fine = useMedia(FINE);
  const on = fine && !still;
  const reach = Math.min(4, Math.max(0, max));
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const sx = useSpring(x, { stiffness: 260, damping: 20, mass: 0.4 });
  const sy = useSpring(y, { stiffness: 260, damping: 20, mass: 0.4 });
  const box = useRef<DOMRect | null>(null);
  useEffect(() => {
    if (on) return;
    x.jump(0);
    y.jump(0);
    sx.jump(0);
    sy.jump(0);
  }, [on, x, y, sx, sy]);
  const pull = (e: ReactPointerEvent<HTMLSpanElement>) => {
    // Measured once per visit, at rest: the box must not chase its own offset.
    const r = (box.current ??= e.currentTarget.getBoundingClientRect());
    if (!r.width || !r.height) return;
    x.set(Math.max(-reach, Math.min(reach, ((e.clientX - (r.left + r.width / 2)) / (r.width / 2)) * reach)));
    y.set(Math.max(-reach, Math.min(reach, ((e.clientY - (r.top + r.height / 2)) / (r.height / 2)) * reach)));
  };
  const release = () => {
    box.current = null;
    x.set(0);
    y.set(0);
  };
  return (
    <motion.span className={cn("hud-magnetic", className)} style={{ x: sx, y: sy }} onPointerMove={on ? pull : undefined} onPointerLeave={on ? release : undefined}>
      {children}
    </motion.span>
  );
}
