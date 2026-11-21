"use client";

import { ArrowLeftRight, Mic, Square, Trash2 } from "lucide-react";
import { useMotionValue } from "motion/react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Bars } from "@/components/v6/hud";
import { HTML_LANG, LANG_NAMES, LANGS, type Lang } from "@/lib/lang";
import type { VoiceStyle } from "@/lib/tools/types";
import {
  addLine,
  choose,
  defaultPair,
  type Direction,
  directionForTyped,
  type Pair,
  pickDirection,
  requestTranslation,
  swap,
  TRANSLATE_MAX_CHARS,
  type TranscriptLine,
  type TranslateFailure,
} from "@/lib/translate";
import { TRANSLATE_TEXT, UI } from "@/lib/ui-text";
import { useVoice } from "@/lib/use-voice";
import { Sheet } from "./Sheet";

export interface TranslateSheetProps {
  open: boolean;
  /** The screen language: labels, notices, and the first side of the starting pair. */
  lang: Lang;
  onClose: () => void;
  /** The saved voice (Jarvis or Friday). Default Jarvis. */
  voice?: VoiceStyle;
  /** Spoken answers off or screen reader mode on: translations are shown and announced, never played. */
  muted?: boolean;
  /** Where the sheet announces its new size (the app's own status region), as for every other sheet. */
  onAnnounce?: (text: string) => void;
}

const name = (l: Lang) => LANG_NAMES[l].native;

/**
 * Live translation between two people. The sheet runs its own voice loop with tapped recordings only:
 * hands-free stays off here, so the microphone opens only on a tap on the big button and closes when
 * the utterance ends. The app pauses its own assistant loop before opening this sheet, so the two
 * never hold the microphone or the speaker at the same time.
 */
export function TranslateSheet({ open, lang, onClose, voice = "jarvis", muted = false, onAnnounce }: TranslateSheetProps) {
  const t = TRANSLATE_TEXT[lang];
  const ui = UI[lang];
  const [pair, setPair] = useState<Pair>(() => defaultPair(lang));
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  const [notice, setNotice] = useState("");
  const [typed, setTyped] = useState("");
  // What the status region says: the newest translation, or a notice. One region, so nothing is read twice.
  const [said, setSaid] = useState<{ text: string; lang: Lang }>({ text: "", lang });
  // The voice loop and the awaited translation read these after a render, so they always see the latest.
  const pairRef = useRef(pair);
  const mutedRef = useRef(muted);
  const openRef = useRef(open);
  useEffect(() => {
    pairRef.current = pair;
    mutedRef.current = muted;
    openRef.current = open;
  });
  // The translation in flight. A newer one, Stop, or closing the sheet aborts it, and its answer is dropped.
  const inflight = useRef<AbortController | null>(null);
  const nextId = useRef(1);
  const ids = useId();

  const say = useCallback((text: string) => {
    setNotice(text);
    if (text) setSaid({ text, lang });
  }, [lang]);

  const failText = useCallback(
    (e: TranslateFailure): string =>
      e === "busy" ? t.busy : e === "too_long" ? t.tooLong : e === "signed_out" ? t.signedOut : e === "offline" ? ui.brainOffline : t.failed,
    [t, ui],
  );

  // Declared before the voice loop so its onHeard can reach it; the loop itself is read through a ref.
  const voiceRef = useRef<ReturnType<typeof useVoice> | null>(null);

  const translate = useCallback(
    async (text: string, dir: Direction) => {
      const v = voiceRef.current;
      if (!v) return;
      inflight.current?.abort();
      const ctl = new AbortController();
      inflight.current = ctl;
      setNotice("");
      v.setPhase("thinking");
      const r = await requestTranslation(text, dir, { signal: ctl.signal });
      // Stopped, closed, or overtaken by a newer utterance: whoever took over owns the phase.
      if (inflight.current !== ctl) return;
      inflight.current = null;
      if (!r.ok) {
        if (r.error !== "aborted") say(failText(r.error));
        v.setPhase("idle");
        return;
      }
      setLines((all) => addLine(all, { id: nextId.current++, from: dir.from, to: dir.to, original: text, translated: r.text }));
      setSaid({ text: r.text, lang: dir.to });
      if (mutedRef.current || !openRef.current) {
        v.setPhase("idle");
        return;
      }
      // speak() sets the phase itself: speaking while it plays, idle when it ends or fails.
      await v.speak(r.text, dir.to, voice);
    },
    [failText, say, voice],
  );

  const v = useVoice({
    lang,
    voice: () => voice,
    onHeard: (text, detected) => translate(text, pickDirection(detected, text, pairRef.current)),
    onNotice: say,
    onError: () => {},
    muted: () => mutedRef.current,
    // Detect each utterance; the pair decides afterwards. Mongolian as the home language settles
    // the close calls between Mongolian and Russian that speech engines are known to get wrong.
    speakLang: () => "auto",
    home: () => (pairRef.current.a === "mn" || pairRef.current.b === "mn" ? "mn" : pairRef.current.a),
    // Tapped recordings only: two people take turns by tapping, and the microphone never opens by itself.
    handsFree: () => false,
  });
  useEffect(() => {
    voiceRef.current = v;
  });
  const { phase } = v;

  // The bars follow the microphone or the voice while either is live; Bars itself holds still for reduced motion.
  const level = useMotionValue(0);
  useEffect(() => {
    if (phase !== "listening" && phase !== "speaking") {
      level.set(0);
      return;
    }
    let raf = requestAnimationFrame(function tick() {
      level.set(voiceRef.current?.level() ?? 0);
      raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [phase, level]);

  /** Stop everything under way: a recording is dropped unsent, a translation is dropped, speech goes quiet. */
  const stopAll = useCallback(() => {
    const cur = voiceRef.current;
    inflight.current?.abort();
    inflight.current = null;
    if (!cur) return;
    if (cur.phase === "listening") cur.cancel();
    else {
      cur.stop();
      cur.setPhase("idle");
    }
  }, []);

  // Closing the sheet stops everything, so nothing is heard or said behind the person's back.
  useEffect(() => {
    if (!open) stopAll();
  }, [open, stopAll]);

  const busy = phase === "thinking";
  const live = phase !== "idle";
  const mainLabel = phase === "listening" ? t.listening : phase === "thinking" ? t.translating : phase === "speaking" ? t.speaking : t.talk;
  const latest = lines[lines.length - 1];

  const submitTyped = (e: React.FormEvent) => {
    e.preventDefault();
    const text = typed.trim();
    // A recording under way owns the turn: typed text waits until it is sent or dropped.
    if (!text || busy || phase === "listening") return;
    v.stop();
    setTyped("");
    void translate(text, directionForTyped(text, pairRef.current));
  };

  const langSelect = (side: "a" | "b") => (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={`${ids}-${side}`} className="hud-label">
        <span aria-hidden className="hud-slash">
          {"//"}
        </span>
        <span className="hud-label-text">{side === "a" ? t.langA : t.langB}</span>
      </label>
      <select
        id={`${ids}-${side}`}
        value={pair[side]}
        disabled={live}
        onChange={(e) => setPair((p) => choose(p, side, e.target.value as Lang))}
        className="ms-input w-full min-w-0 text-body"
      >
        {LANGS.map((l) => (
          <option key={l} value={l} lang={HTML_LANG[l]}>
            {name(l)}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <Sheet open={open} title={t.title} index="015" closeLabel={ui.close} onClose={onClose} onAnnounce={onAnnounce}>
      <div className="flex flex-col gap-4 pb-2">
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2">
          {langSelect("a")}
          <button
            type="button"
            data-square
            className="hud-btn size-12 shrink-0"
            aria-label={t.swap}
            title={t.swap}
            aria-disabled={live || undefined}
            onClick={() => !live && setPair(swap)}
          >
            <ArrowLeftRight className="size-5" aria-hidden />
          </button>
          {langSelect("b")}
        </div>

        <button
          type="button"
          data-primary
          aria-disabled={busy || undefined}
          aria-describedby={`${ids}-pair`}
          onClick={() => {
            if (busy) return;
            setNotice("");
            v.core();
          }}
          className="hud-btn min-h-20 w-full whitespace-normal py-3 text-base"
        >
          {phase === "speaking" ? <Square className="size-6 shrink-0" aria-hidden /> : <Mic className="size-6 shrink-0" aria-hidden />}
          <span>{mainLabel}</span>
          {(phase === "listening" || phase === "speaking") && <Bars level={level} count={10} className="ms-0 h-5 w-16 shrink-0" />}
        </button>
        <p id={`${ids}-pair`} className="sr-only">
          {name(pair.a)}, {name(pair.b)}
        </p>

        <button type="button" onClick={stopAll} aria-disabled={!live || undefined} className="hud-btn min-h-12 w-full">
          <Square className="size-4" aria-hidden />
          {t.stop}
        </button>

        {notice && <p className="rounded-[var(--radius-sm)] border border-signal/50 px-3 py-2 text-signal">{notice}</p>}

        <section aria-label={t.title} className="min-h-32 border-t border-hair pt-4">
          {latest ? (
            <div className="flex flex-col gap-2">
              <p className="hud-readout" data-muted>
                {t.direction.replace("{from}", name(latest.from)).replace("{to}", name(latest.to))}
              </p>
              <p lang={HTML_LANG[latest.from]} className="text-ink-muted">
                <span className="sr-only">{t.original}: </span>
                {latest.original}
              </p>
              <p lang={HTML_LANG[latest.to]} className="text-2xl leading-snug font-medium text-ink sm:text-3xl">
                {latest.translated}
              </p>
            </div>
          ) : (
            <p className="text-ink-muted">{t.empty}</p>
          )}
        </section>

        <form onSubmit={submitTyped} className="flex flex-col gap-2 border-t border-hair pt-4">
          <label htmlFor={`${ids}-text`} className="hud-label">
            <span aria-hidden className="hud-slash">
              {"//"}
            </span>
            <span className="hud-label-text">{t.typeLabel}</span>
          </label>
          <div className="flex gap-2">
            <input
              id={`${ids}-text`}
              value={typed}
              maxLength={TRANSLATE_MAX_CHARS}
              autoComplete="off"
              placeholder={t.typePlaceholder}
              onChange={(e) => setTyped(e.target.value)}
              className="ms-input min-w-0 flex-1 text-body"
            />
            <button type="submit" aria-disabled={busy || !typed.trim() || undefined} className="hud-btn min-h-12 shrink-0">
              {t.send}
            </button>
          </div>
        </form>

        {lines.length > 0 && (
          <section aria-labelledby={`${ids}-log`} className="border-t border-hair pt-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 id={`${ids}-log`} className="hud-label">
                <span aria-hidden className="hud-slash">
                  {"//"}
                </span>
                <span className="hud-label-text">{t.transcript}</span>
              </h3>
              <button
                type="button"
                data-square
                aria-label={t.clear}
                title={t.clear}
                onClick={() => {
                  setLines([]);
                  setSaid({ text: "", lang });
                }}
                className="hud-btn size-12 shrink-0"
              >
                <Trash2 className="size-5" aria-hidden />
              </button>
            </div>
            <ol className="flex flex-col">
              {lines.map((l) => (
                <li key={l.id} className="flex flex-col gap-1 border-b border-hair py-3">
                  <span className="hud-readout" data-muted>
                    {LANG_NAMES[l.from].code} / {LANG_NAMES[l.to].code}
                  </span>
                  <span lang={HTML_LANG[l.from]} className="text-ink-muted">
                    <span className="sr-only">{t.original}: </span>
                    {l.original}
                  </span>
                  <span lang={HTML_LANG[l.to]} className="text-lg text-ink">
                    {l.translated}
                  </span>
                </li>
              ))}
            </ol>
          </section>
        )}

        <p role="status" lang={HTML_LANG[said.lang]} className="sr-only">
          {said.text}
        </p>
      </div>
    </Sheet>
  );
}
