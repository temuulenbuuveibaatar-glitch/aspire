"use client";

// Composer (design spec v3, section 10.3): the text box, drawn as a command line, with ONE primary
// button that morphs between Mic (empty draft), Send (text present) and Stop (listening or
// speaking). Presentational only: the shell (Assistant.tsx) owns the draft, the phase and the
// audio; this component just renders them and reports intent through callbacks.
//
// The box is a solid hairline frame: an orange prompt mark, the input, a square camera button and
// the orange microphone. Under the input runs a row of thin bars. At rest it is a baseline of ticks;
// while the microphone is open it follows the microphone, and while Aspire speaks it follows the
// voice. While listening a short orange dash also travels round the frame. Nothing here is tied to
// a key press: typing changes the text and nothing else.

import { ArrowUp, Camera, LoaderCircle, Mic, Square } from "lucide-react";
import { AnimatePresence, motion, useMotionValue } from "motion/react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { Bars, Magnetic } from "@/components/v6/hud";
import { useStill } from "@/lib/display-prefs";
import { LANG_NAMES, type Lang } from "@/lib/lang";
import { downscalePhoto } from "@/lib/photo";
import { cn } from "@/lib/utils";

export type ComposerPhase = "idle" | "listening" | "thinking" | "speaking";

/** What the primary button does right now. */
export type ComposerMode = "mic" | "send" | "stop" | "busy";

export interface ComposerLabels {
  /** Placeholder and accessible name of the text box. */
  placeholder: string;
  /** aria-label of the primary button when the draft is empty. */
  startListening: string;
  /** aria-label of the primary button when there is text to send. */
  send: string;
  /** aria-label of the primary button while listening or speaking. */
  stop: string;
  /** aria-label of the (inactive) primary button while thinking. */
  thinking: string;
  /** Shown in the read-only box while listening, before any interim words arrive. */
  listening: string;
  /** aria-label of the camera button (photo of a medicine box, bill, letter, menu or sign). */
  photo: string;
  /** Sent with a photo when the draft is empty. */
  photoPrompt: string;
}

export interface ComposerProps {
  phase: ComposerPhase;
  draft: string;
  onDraft: (value: string) => void;
  /** Called with the trimmed draft, only when the draft is not blank and phase is "idle" or "speaking" (a typed question cuts the speech short). */
  onSubmit: (text: string) => void;
  /**
   * The mic/stop action (Assistant's `onCore`): starts listening when idle with an empty draft,
   * stops recording while listening, stops playback while speaking. Never called while thinking.
   */
  onMic: () => void;
  /** Live level getter, 0..1 (same getter the orb uses): the microphone while listening, the voice while speaking. Drives the bars. */
  level?: () => number;
  /** UI language: picks the strings and the 2-letter tag shown while listening. */
  lang: Lang;
  /** Interim transcript shown in the read-only box while listening. */
  interim?: string;
  /** Override any string (for example with values from lib/ui-text.ts). */
  labels?: Partial<ComposerLabels>;
  /** Ref to the textarea, e.g. to focus it from the shell. */
  inputRef?: Ref<HTMLTextAreaElement>;
  /** Rendered above the panel inside the safe-area wrapper (consent note, notices, jump pill). */
  before?: ReactNode;
  /** Classes for the outer wrapper (positioning / width). Defaults to a centred max-w-3xl column. */
  className?: string;
  /**
   * Camera button: called with the draft (or a "read this" prompt) and the photo as a downscaled
   * JPEG data URL without EXIF, or null when the browser could not read the file. Missing = no button.
   */
  onPhoto?: (text: string, image: string | null) => void;
}

const COPY: Record<Lang, ComposerLabels> = {
  mn: {
    placeholder: "Бичих эсвэл микрофон дарна уу",
    startListening: "Сонсож эхлэх",
    send: "Илгээх",
    stop: "Зогсоох",
    thinking: "Бодож байна",
    listening: "Сонсож байна",
    photo: "Зураг уншуулах",
    photoPrompt: "Энэ зураг дээрх бичгийг уншиж өгнө үү.",
  },
  zh: {
    placeholder: "输入文字或点击麦克风",
    startListening: "开始聆听",
    send: "发送",
    stop: "停止",
    thinking: "正在思考",
    listening: "正在聆听",
    photo: "拍照识字",
    photoPrompt: "请读一下这张照片上的文字。",
  },
  en: {
    placeholder: "Type or tap the mic",
    startListening: "Start listening",
    send: "Send",
    stop: "Stop",
    thinking: "Thinking",
    listening: "Listening",
    photo: "Read a photo",
    photoPrompt: "Please read the text in this photo.",
  },
  ru: {
    placeholder: "Напишите или нажмите на микрофон",
    startListening: "Начать слушать",
    send: "Отправить",
    stop: "Остановить",
    thinking: "Думаю",
    listening: "Слушаю",
    photo: "Прочитать фото",
    photoPrompt: "Прочитай, пожалуйста, текст на этом фото.",
  },
  de: {
    placeholder: "Schreiben oder Mikrofon antippen",
    startListening: "Zuhören starten",
    send: "Senden",
    stop: "Stopp",
    thinking: "Denke nach",
    listening: "Ich höre zu",
    photo: "Foto vorlesen",
    photoPrompt: "Bitte lies den Text auf diesem Foto vor.",
  },
};

/** Pure state machine for the primary button (exported for tests and the shell). */
export function composerMode(phase: ComposerPhase, draft: string): ComposerMode {
  if (phase === "listening") return "stop";
  if (phase === "thinking") return "busy";
  // While Aspire speaks: Stop with an empty box, Send as soon as there is something to send.
  if (phase === "speaking") return draft.trim() ? "send" : "stop";
  return draft.trim() ? "send" : "mic";
}

const SPRING = { type: "spring", bounce: 0, duration: 0.35 } as const;
const EXIT = { duration: 0.23 } as const; // 65% of the enter duration
const CALM = { duration: 0.15 } as const;

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === "function") ref(value);
  else (ref as { current: T | null }).current = value;
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/** Locale strings, falling back to English for an unknown lang, then applying non-empty overrides only. */
function resolveLabels(lang: Lang, labels?: Partial<ComposerLabels>): ComposerLabels {
  const out: ComposerLabels = { ...(COPY[lang] ?? COPY.en) };
  if (labels) {
    for (const k of Object.keys(out) as (keyof ComposerLabels)[]) {
      const v = labels[k];
      if (typeof v === "string" && v.trim()) out[k] = v;
    }
  }
  return out;
}

/** Safe read of the level getter: a throwing or missing getter reads as silence. */
function readLevel(get: (() => number) | undefined): number {
  try {
    return clamp01(get ? get() : 0);
  } catch {
    return 0;
  }
}

// ---- component ----------------------------------------------------------------------------

export function Composer({
  phase,
  draft,
  onDraft,
  onSubmit,
  onMic,
  level,
  lang,
  interim,
  labels,
  inputRef,
  before,
  className,
  onPhoto,
}: ComposerProps) {
  const still = useStill();
  const L = resolveLabels(lang, labels);
  const tag = LANG_NAMES[lang]?.code ?? "EN";
  const mode = composerMode(phase, draft);
  const listening = phase === "listening";

  const box = useRef<HTMLTextAreaElement | null>(null);
  const attach = useCallback(
    (el: HTMLTextAreaElement | null) => {
      box.current = el;
      setRef(inputRef, el);
    },
    [inputRef],
  );

  const shown = (listening ? interim : draft) ?? "";

  // Grow from 1 to 4 rows (works in every browser, unlike field-sizing). Re-measured when the
  // text, the language (zh uses taller leading) or the box width (rotation, A/A+/A++ text size,
  // browser zoom) changes.
  const fit = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    const line = parseFloat(cs.lineHeight) || 28;
    const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, line * 4 + pad)}px`;
  }, []);
  useLayoutEffect(fit, [fit, shown, lang]);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    let fontSize = getComputedStyle(document.documentElement).fontSize;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      const f = getComputedStyle(document.documentElement).fontSize;
      if (w === width && f === fontSize) return; // our own height writes do not loop
      width = w;
      fontSize = f;
      fit();
    });
    ro.observe(el);
    ro.observe(document.documentElement);
    return () => ro.disconnect();
  }, [fit]);

  const file = useRef<HTMLInputElement | null>(null);
  const meterRow = useRef<HTMLDivElement | null>(null);
  const pickPhoto = async (f: File | undefined) => {
    if (!f || !onPhoto || phase !== "idle") return;
    const text = draft.trim() || L.photoPrompt;
    onPhoto(text, await downscalePhoto(f).catch(() => null));
  };

  const submit = () => {
    const q = draft.trim();
    if (!q || (phase !== "idle" && phase !== "speaking")) return;
    onSubmit(q);
  };

  const press = () => {
    if (mode === "busy") return; // aria-disabled: keep focus, do nothing
    if (mode === "mic" || mode === "stop") onMic();
  };

  const accentFill = mode === "mic" || mode === "send";
  const label = { mic: L.startListening, send: L.send, stop: L.stop, busy: L.thinking }[mode];
  const iconIn = still ? { opacity: 0 } : { opacity: 0, scale: 0.9 };
  const iconOut = still ? { opacity: 0, transition: CALM } : { opacity: 0, scale: 0.9, transition: EXIT };

  return (
    <div className={cn("mx-auto w-full max-w-3xl pb-[max(8px,env(safe-area-inset-bottom))]", className)}>
      {before}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        data-phase={phase}
        className="ag-cmd has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-accent"
      >
        {/* The dash that travels round the frame while the microphone is open. Out of sight otherwise. */}
        <span aria-hidden className="ag-dash">
          <i />
          <i />
          <i />
          <i />
        </span>

        <div className="ag-cmd-row">
          <span aria-hidden className="ag-mark">
            &gt;
          </span>
          <textarea
            ref={attach}
            value={shown}
            readOnly={listening}
            onChange={(e) => {
              if (!listening) onDraft(e.target.value);
            }}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter breaks the line; never send mid-IME (Chinese, Mongolian keyboards).
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              submit();
            }}
            rows={1}
            enterKeyHint="send"
            placeholder={listening ? L.listening : L.placeholder}
            aria-label={listening ? L.listening : L.placeholder}
            className={cn(
              // The frame shows the focus (its outline and its orange edge), so the box itself draws none.
              "min-h-12 flex-1 resize-none overflow-y-auto bg-transparent py-2.5 text-body outline-none focus-visible:shadow-none focus-visible:outline-none",
              listening ? "text-ink-muted" : "text-ink",
            )}
          />

          {onPhoto && !listening && (
            <>
              {/* JPEG, PNG or WebP only: the server checks the bytes again (lib/photo.ts). */}
              <input
                ref={file}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                capture="environment"
                hidden
                onChange={(e) => {
                  void pickPhoto(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <button type="button" onClick={() => file.current?.click()} disabled={phase !== "idle"} aria-label={L.photo} title={L.photo} data-square className="hud-btn ag-photo shrink-0">
                <Camera aria-hidden className="size-5" />
              </button>
            </>
          )}

          {/* The one orange control leans a few pixels toward a mouse pointer; a finger never moves it. */}
          <Magnetic className="shrink-0">
            <button
              id="aspire-mic"
              type={mode === "send" ? "submit" : "button"}
              onClick={mode === "send" ? undefined : press}
              aria-label={label}
              aria-disabled={mode === "busy" || undefined}
              className={cn("ag-mic", accentFill ? "focus-visible:outline-ink" : "focus-visible:outline-accent")}
            >
              {/* Two fills crossfaded by opacity (never animate background-color between states). */}
              <span aria-hidden data-fill="accent" data-on={accentFill || undefined} className="ag-mic-fill" />
              <span aria-hidden data-fill="line" data-on={!accentFill || undefined} className="ag-mic-fill" />
              <AnimatePresence mode="popLayout" initial={false}>
                <motion.span
                  key={mode}
                  aria-hidden
                  initial={iconIn}
                  animate={{ opacity: 1, scale: 1, transition: still ? CALM : SPRING }}
                  exit={iconOut}
                  className={cn("relative grid place-items-center", accentFill ? "text-on-accent" : mode === "busy" ? "text-ink-muted" : "text-accent")}
                >
                  {mode === "mic" && <Mic className="size-6" strokeWidth={2.25} />}
                  {mode === "send" && <ArrowUp className="size-6" strokeWidth={2.5} />}
                  {mode === "stop" && <Square className="size-5 fill-current" />}
                  {mode === "busy" && <LoaderCircle className="size-6" />}
                </motion.span>
              </AnimatePresence>
            </button>
          </Magnetic>
        </div>

        <div ref={meterRow} className="ag-cmd-meter">
          <Meter level={level} phase={phase} still={still} row={meterRow} />
          {listening && (
            <span className="ag-cmd-readout">
              <span className="ag-lang">{tag}</span>
              <Elapsed />
              {/* Motion off: the bars rest, so a plain stepped bar shows that the microphone hears. */}
              {level && still && <LevelBar level={level} />}
            </span>
          )}
        </div>
      </form>
    </div>
  );
}

// ---- listening telemetry ------------------------------------------------------------------

/** mm:ss since mount (mounted only while listening, so it starts at 00:00). */
function Elapsed() {
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const id = window.setInterval(() => setSecs(Math.floor((Date.now() - start) / 1000)), 250);
    return () => window.clearInterval(id);
  }, []);
  const mm = String(Math.floor(secs / 60)).padStart(2, "0");
  const ss = String(secs % 60).padStart(2, "0");
  return (
    <span>
      {mm}:{ss}
    </span>
  );
}

function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

/** How long a speaking voice may read as silent before the row stops trusting the level. */
const SILENT_MS = 700;

/**
 * The row of bars under the input. One motion value carries the level; the bars follow it by
 * transform, so React renders nothing while it moves. The level is read about thirty times a
 * second, and only while listening or speaking: at rest and while thinking no loop runs.
 *
 * Listening follows the microphone. Speaking follows the voice, when the device can measure it;
 * where it cannot (no Web Audio) the getter stays at zero, and the row breathes on a stylesheet
 * pattern instead, so the state still shows. With motion off the bars rest.
 */
function Meter({ level, phase, still, row }: { level?: () => number; phase: ComposerPhase; still: boolean; row: RefObject<HTMLDivElement | null> }) {
  const value = useMotionValue(0);
  const get = useLatest(level);
  const live = !still && (phase === "listening" || phase === "speaking");
  const speaking = phase === "speaking";
  useEffect(() => {
    const host = row.current;
    if (!live) return;
    let raf = 0;
    let last = 0;
    let heard = performance.now();
    let idle = false;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < 32) return;
      last = now;
      const target = readLevel(get.current);
      const from = value.get();
      // Quick to rise, slower to fall: the row reads as a voice, not as noise.
      const next = from + (target - from) * (target > from ? 0.6 : 0.22);
      value.set(next < 0.004 ? 0 : next);
      if (target > 0) heard = now;
      const quiet = speaking && now - heard > SILENT_MS;
      if (quiet !== idle) {
        idle = quiet;
        if (quiet) host?.setAttribute("data-ag-idle", "");
        else host?.removeAttribute("data-ag-idle");
      }
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      host?.removeAttribute("data-ag-idle");
      value.set(0);
    };
  }, [live, speaking, value, get, row]);
  // Motion off: a number, so the bars sit at rest instead of holding at half height.
  return <Bars level={still ? 0 : value} count={40} className="ag-meter" />;
}

/** Reduced motion / Calm: a plain level bar, stepped 4 times a second, no easing. */
function LevelBar({ level }: { level: () => number }) {
  const fill = useRef<HTMLSpanElement>(null);
  const get = useLatest(level);
  useEffect(() => {
    const id = window.setInterval(() => {
      if (fill.current) fill.current.style.transform = `scaleX(${readLevel(get.current)})`;
    }, 250);
    return () => window.clearInterval(id);
  }, [get]);
  return (
    <span aria-hidden className="relative h-1.5 w-16 shrink-0 overflow-hidden bg-surface-3">
      <span ref={fill} className="absolute inset-0 origin-left bg-accent" style={{ transform: "scaleX(0)" }} />
    </span>
  );
}
