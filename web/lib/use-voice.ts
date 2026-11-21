"use client";
// The voice loop for the main screen: record with silence detection (mobile-safe: the
// AudioContext is created inside the tap, with an adaptive speech threshold), send to /api/listen,
// speak replies from /api/speak, and expose the live level and spectrum for the orb.
//
// Hands-free conversation sits on the same loop: with that setting on, one tap opens a session that
// listens again each time an answer's audio has ended. It is half duplex (the microphone never records
// while Aspire speaks), it holds one microphone stream and one AudioContext for the whole session
// (iOS only starts them inside a tap), and it pauses by itself rather than listen to an empty room.
import { useCallback, useEffect, useRef, useState } from "react";
import { currentPrefs, handsFreeOn, homeLang, onPrefsChange } from "@/lib/display-prefs";
import { isStopPhrase, type Lang, type SpeakLang } from "@/lib/lang";
import type { VoiceStyle } from "@/lib/tools/types";
import { UI } from "@/lib/ui-text";
import { earcon } from "@/lib/earcon";

export type VoicePhase = "idle" | "listening" | "thinking" | "speaking";
/**
 * How a speak ended: it played, the browser blocked it (no tap yet), it failed (no voice, bad audio), or
 * nothing was said ("off": spoken answers are off, or a newer question or Stop took over while it loaded).
 */
export type SpeakResult = "played" | "blocked" | "failed" | "off";
/**
 * Hands-free in this page load: "off" (not started, or ended by the person), "on" (the session is
 * running: the phase says whether it is listening, thinking or speaking), "paused" (it stopped itself
 * and released the microphone: one tap continues).
 */
export type HandsFreeState = "off" | "on" | "paused";

// Voice activity detection: stop recording after this much silence.
const SILENCE_MS = 1300;
/** The mic-open tone plays as recording starts: ignore that long before counting speech. */
const CUE_MS = 200;
const MAX_RECORD_MS = 15_000;
const NO_SPEECH_MS = 7000;
const SPEECH_RMS = 0.035;
/** Hands-free: the wait between the end of the answer's audio and the open microphone, so the room's echo has died. */
const RELISTEN_MS = 250;
/** Hands-free: this much voiced sound before a window counts as speech, so a door or a cough is never uploaded. */
const VOICED_MS = 300;
/** Hands-free: this many windows in a row with nobody speaking, and the microphone is released. */
const EMPTY_WINDOWS = 2;
/**
 * Hands-free: this long with no tap, key or click on the page, and the session pauses. The screen is
 * kept awake while it runs, so without this a phone left beside a television would answer it all night.
 */
const UNATTENDED_MS = 30 * 60_000;
/** Points the shared <audio> element at a source (outside the hook: the element is a ref's value). */
function load(el: HTMLAudioElement, src: string): void {
  el.src = src;
}

/** A 0-sample WAV, played once inside the tap to unlock the element on iOS. */
const SILENT_WAV = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
let silentUrl = "";
/** The clip as a blob: URL, made once: the page's media policy (next.config.ts) allows blob: and https:, and refused it as data:. */
function silentClip(): string {
  if (!silentUrl) silentUrl = URL.createObjectURL(new Blob([Uint8Array.from(atob(SILENT_WAV), (c) => c.charCodeAt(0))], { type: "audio/wav" }));
  return silentUrl;
}

/** 24 voice bands (0..1, about 0-4 kHz) from an analyser, for the orb's ring. */
function makeBands(analyser: AnalyserNode): () => Float32Array {
  const freq = new Uint8Array(analyser.frequencyBinCount);
  const out = new Float32Array(24);
  const binHz = analyser.context.sampleRate / analyser.fftSize;
  const top = Math.min(freq.length - 1, Math.max(24, Math.round(4000 / binHz)));
  const span = Math.max(1, Math.floor(top / 24));
  return () => {
    analyser.getByteFrequencyData(freq);
    for (let b = 0; b < 24; b++) {
      let sum = 0;
      for (let i = 0; i < span; i++) sum += freq[1 + b * span + i] ?? 0;
      out[b] = sum / span / 255;
    }
    return out;
  };
}

function rms(analyser: AnalyserNode, buf: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (const v of buf) sum += v * v;
  return Math.sqrt(sum / buf.length);
}

/** A microphone that is open: its stream, the context that meters it, and the meter. */
interface Mic {
  ctx: AudioContext;
  stream: MediaStream;
  analyser: AnalyserNode;
}

function closeMic(mic: Mic): void {
  mic.stream.getTracks().forEach((tr) => tr.stop());
  void mic.ctx.close().catch(() => {});
}

const micLive = (mic: Mic) => mic.ctx.state !== "closed" && mic.stream.getAudioTracks().some((tr) => tr.readyState === "live");
const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** What a hands-free session must hear about from the page: see watchPage. */
export interface PageWatch {
  /** The session's state right now. */
  state: () => HandsFreeState;
  /** Is the setting (with spoken answers) still on? */
  settingOn: () => boolean;
  pause: () => void;
  stop: () => void;
  /** The person touched the page: they are still there. */
  touch: () => void;
}

/**
 * Listens to the page for a hands-free session: a hidden tab or a lost network pauses it at once, the
 * setting (or spoken answers) switched off in this tab or another ends it, and any tap or key counts as
 * a sign that someone is there. Returns the function that stops listening. It lives outside the hook so
 * a test can drive it with plain event targets.
 */
export function watchPage(on: PageWatch): () => void {
  const onHide = () => {
    if (document.visibilityState === "hidden") on.pause();
  };
  const onOffline = () => on.pause();
  const onTouch = () => on.touch();
  const offPrefs = onPrefsChange(() => {
    if (on.state() !== "off" && !on.settingOn()) on.stop();
  });
  // Capturing, so a control that stops the event from spreading still counts as a touch.
  const early = { capture: true };
  document.addEventListener("visibilitychange", onHide);
  document.addEventListener("pointerdown", onTouch, early);
  document.addEventListener("keydown", onTouch, early);
  window.addEventListener("offline", onOffline);
  return () => {
    offPrefs();
    document.removeEventListener("visibilitychange", onHide);
    document.removeEventListener("pointerdown", onTouch, early);
    document.removeEventListener("keydown", onTouch, early);
    window.removeEventListener("offline", onOffline);
  };
}

/**
 * The upload for /api/listen. `hint` is the language on screen (it follows detection), `home` the
 * person's own language (detection never changes it), `speak` the language they said they speak:
 * sent only when it is not "auto", and then the server listens for that language alone.
 */
export function listenForm(audio: Blob, o: { hint: Lang; speak: SpeakLang; home?: Lang }): FormData {
  const form = new FormData();
  form.append("audio", audio, audio.type.includes("mp4") ? "speech.m4a" : "speech.webm");
  form.append("hint", o.hint);
  if (o.home) form.append("home", o.home);
  if (o.speak !== "auto") form.append("speak", o.speak);
  return form;
}

export interface VoiceHandlers {
  lang: Lang;
  /** The saved voice when a call does not name one. */
  voice: () => VoiceStyle;
  /** A transcript arrived (the language is detected server-side). */
  onHeard: (text: string, lang: Lang) => Promise<void>;
  onNotice: (text: string) => void;
  onError: () => void;
  /** The speech engine that answered (X-Voice-Engine), with the voice used. */
  onEngine?: (engine: string, voice: VoiceStyle, lang: Lang) => void;
  /** Spoken answers are off (text chat, or screen reader mode): /api/speak is never called and no tone plays. */
  muted?: () => boolean;
  /** The "I speak" choice. Left out, the saved setting on this device is read for every recording. */
  speakLang?: () => SpeakLang;
  /** The person's own language, which detection never overwrites. Left out: the Settings choice, else the device's. */
  home?: () => Lang | undefined;
  /** Is the hands-free setting on? Left out, the saved setting on this device is read. */
  handsFree?: () => boolean;
  /** The hands-free state changed (also returned as `handsFree`, for rendering). */
  onHandsFree?: (state: HandsFreeState) => void;
}

export function useVoice(handlers: VoiceHandlers) {
  const [phase, setPhaseState] = useState<VoicePhase>("idle");
  // The phase as the loop sees it between renders: a relisten must know right now whether Aspire is busy.
  const phaseRef = useRef<VoicePhase>("idle");
  const setPhase = useCallback((next: VoicePhase | ((p: VoicePhase) => VoicePhase)) => {
    phaseRef.current = typeof next === "function" ? next(phaseRef.current) : next;
    setPhaseState(phaseRef.current);
  }, []);
  const [handsFree, setHandsFreeState] = useState<HandsFreeState>("off");
  const h = useRef(handlers);
  useEffect(() => {
    h.current = handlers;
  });
  const level = useRef(0);
  const bands = useRef<(() => Float32Array) | null>(null);
  const audioEl = useRef<HTMLAudioElement | null>(null);
  const out = useRef<{ ctx: AudioContext; analyser: AnalyserNode; bands: () => Float32Array } | null>(null);
  const lastAudio = useRef<{ url: string; text: string } | null>(null);
  const stopRecording = useRef<(() => void) | null>(null);
  const cancelRecording = useRef<(() => void) | null>(null);
  /** Drops the recording in progress without a tone, a notice or a phase change: whoever calls it owns what happens next. */
  const yieldRecording = useRef<(() => void) | null>(null);
  /**
   * Drops the recording in progress, unsent, and says whether there was one. Its handles are cleared
   * here and now, not when the recorder reports its stop a moment later: a window opened in between
   * (a pause and a tap in quick succession) must find the loop free, or the session would sit deaf.
   */
  const dropRecording = useCallback((): boolean => {
    const drop = yieldRecording.current;
    if (!drop) return false;
    stopRecording.current = null;
    cancelRecording.current = null;
    yieldRecording.current = null;
    level.current = 0;
    bands.current = null;
    drop();
    return true;
  }, []);
  /**
   * The hands-free session. `armed` is set only inside a tap, in this page load. `playing` is the id of
   * the speech that is audible (0 = none), `spoken` counts speak() calls so a turn that said nothing is noticed,
   * `touched` is when the person last tapped or typed (see UNATTENDED_MS).
   */
  const hf = useRef<{
    state: HandsFreeState;
    armed: boolean;
    opening: boolean;
    mic: Mic | null;
    empty: number;
    timer: ReturnType<typeof setTimeout> | null;
    wake: { release: () => Promise<void> } | null;
    playing: number;
    spoken: number;
    touched: number;
  }>({ state: "off", armed: false, opening: false, mic: null, empty: 0, timer: null, wake: null, playing: 0, spoken: 0, touched: 0 });
  /** The last play was blocked: the next tap on the orb plays it instead of opening the mic. */
  const pendingReplay = useRef(false);
  /** The speech in flight (its fetch, then its playback). A newer speak, a new question or Stop bumps the id, and the older one gives up quietly. */
  const speech = useRef<{ id: number; abort: AbortController | null }>({ id: 0, abort: null });
  /** Drop the speech in flight: abort its fetch and pause its audio (the phase is the caller's business). */
  const silence = useCallback(() => {
    speech.current.id++;
    speech.current.abort?.abort();
    speech.current.abort = null;
    audioEl.current?.pause();
    hf.current.playing = 0;
  }, []);
  /** Tones on the reply context (unlocked in the tap), so they outlive the mic's own context. */
  const cue = useCallback((hz: number, times = 1) => {
    if (!h.current.muted?.()) earcon(out.current?.ctx, hz, times);
  }, []);

  // ---- hands-free: the session ----
  const setHandsFree = useCallback((state: HandsFreeState) => {
    if (hf.current.state === state) return;
    hf.current.state = state;
    setHandsFreeState(state);
    h.current.onHandsFree?.(state);
  }, []);
  /** The setting itself (it already includes "Aspire speaks": see handsFreeOn). */
  const settingOn = useCallback(() => h.current.handsFree?.() ?? handsFreeOn(currentPrefs()), []);
  const wanted = useCallback(() => !h.current.muted?.() && settingOn(), [settingOn]);
  /** The person is there: a tap, a key, a click. */
  const touch = useCallback(() => {
    hf.current.touched = performance.now();
  }, []);
  /** Lets go of everything a session holds. A recording in progress is dropped unsent; returns whether there was one. */
  const release = useCallback((): boolean => {
    const s = hf.current;
    s.armed = false;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    const recording = !!s.mic && dropRecording();
    if (s.mic) closeMic(s.mic);
    s.mic = null;
    void s.wake?.release().catch(() => {});
    s.wake = null;
    return recording;
  }, [dropRecording]);
  /**
   * Pauses the session and releases the microphone: two silent windows, a hidden tab, no network, or
   * any error. `say` false keeps the notice that explained the error on screen.
   */
  const pauseHandsFree = useCallback(
    (say = true) => {
      if (!hf.current.armed) return;
      if (release()) {
        setPhase("idle");
        cue(440);
      }
      setHandsFree("paused");
      if (say) h.current.onNotice(UI[h.current.lang].handsFreePaused);
    },
    [release, setPhase, cue, setHandsFree],
  );
  /** Ends the session for good (the person said or tapped stop, or switched the setting off). */
  const stopHandsFree = useCallback(() => {
    if (release()) {
      setPhase("idle");
      cue(440);
    }
    setHandsFree("off");
  }, [release, setPhase, cue, setHandsFree]);

  // ---- listening ----
  /** Opens the microphone. Call inside a tap: the context is made before the first await (see below). */
  const openMic = useCallback(async (): Promise<Mic | null> => {
    // Create and resume the AudioContext synchronously inside the tap: phones (iOS Safari above
    // all) start a context made after an await "suspended", so the meter reads pure silence.
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC || typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return null;
    const ctx = new AC();
    void ctx.resume();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      void ctx.close();
      return null;
    }
    if (ctx.state !== "running") await ctx.resume().catch(() => undefined);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    return { ctx, stream, analyser };
  }, []);

  /**
   * Records until the person stops talking and sends it. `held`: the microphone belongs to a
   * hands-free session, so it stays open afterwards and an empty window starts the next one.
   */
  const record = useCallback(
    (mic: Mic, held: boolean) => {
      const noMic = () => {
        bands.current = null;
        cue(220, 2);
        h.current.onNotice(UI[h.current.lang].noMic);
        h.current.onError();
        if (held) pauseHandsFree(false);
        else closeMic(mic);
      };

      function open(): void {
        if (held) {
          // Checked before every window: the session is still this one, the setting is still on, the
          // page is in front, the network is there and the microphone was not taken away.
          const s = hf.current;
          if (!s.armed || s.mic !== mic) return;
          if (!wanted()) return stopHandsFree();
          if (pageHidden() || offline()) return pauseHandsFree();
          // Nobody has touched the page for a long time: whoever is talking may not be talking to Aspire.
          if (performance.now() - s.touched > UNATTENDED_MS) return pauseHandsFree();
          if (!micLive(mic)) return noMic();
        }
        const buf = new Float32Array(mic.analyser.fftSize);
        bands.current = makeBands(mic.analyser);
        let rec: MediaRecorder;
        try {
          const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m));
          rec = new MediaRecorder(mic.stream, mime ? { mimeType: mime } : undefined);
        } catch {
          return noMic();
        }
        const chunks: Blob[] = [];
        rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);

        const started = performance.now();
        let spoke = false;
        let lastVoice = started;
        let lastLoud = 0;
        let lastTick = started;
        let voiced = 0;
        let raf = 0;
        let cancelled = false;
        let aborted = false;
        let yielded = false;
        let dead = false;
        // Phone mics with auto gain sit far below a fixed threshold: speech = 3x the room's noise floor.
        let floor = 0.004;
        let peak = 0;
        // One short noise opens a tapped recording (the person asked for it). A hands-free window was
        // opened by Aspire, so it needs a stretch of voice before anything is sent.
        const need = held ? VOICED_MS : 0;
        const finish = (cancel = false) => {
          cancelled = cancel;
          if (rec.state !== "inactive") rec.stop();
        };
        // A tap while listening means "I'm done": always send what was recorded.
        stopRecording.current = () => {
          spoke = true;
          finish(false);
        };
        // Escape: drop the recording without sending it.
        cancelRecording.current = () => {
          aborted = true;
          finish(true);
        };
        const drop = () => {
          yielded = true;
          finish(true);
        };
        yieldRecording.current = drop;
        // The meter below runs on screen frames, and a hidden tab gets none: this timer is what still
        // ends the recording there, so the microphone can never stay open past the cap.
        const cap = setTimeout(() => finish(!spoke), MAX_RECORD_MS + 1000);

        const tick = () => {
          const r = rms(mic.analyser, buf);
          peak = Math.max(peak, r);
          level.current = Math.min(1, r * 8);
          const now = performance.now();
          const dt = Math.min(100, now - lastTick);
          lastTick = now;
          // The floor stops adapting at the first voiced frame, or the voice itself would raise it.
          if (!spoke && voiced === 0) floor = floor * 0.95 + Math.min(r, 0.05) * 0.05;
          if (now - started > CUE_MS && r > Math.max(0.012, Math.min(SPEECH_RMS, floor * 3))) {
            voiced += dt;
            lastLoud = now;
            if (voiced >= need) {
              spoke = true;
              lastVoice = now;
            }
          }
          if ((spoke && now - lastVoice > SILENCE_MS) || now - started > MAX_RECORD_MS) return finish(false);
          // A voice that began just before the window's end is given the time to count as speech.
          if (!spoke && now - started > NO_SPEECH_MS && !(lastLoud && now - lastLoud < VOICED_MS)) {
            // A meter that never moved is broken (suspended audio), not silence. A tapped recording lets
            // the server decide; a hands-free session pauses instead of uploading nothing again and again.
            if (peak < 0.0005) {
              if (held) dead = true;
              else spoke = true;
            }
            return finish(!spoke);
          }
          raf = requestAnimationFrame(tick);
        };

        /** A hands-free window with nobody speaking: listen once more, then pause. */
        const emptyWindow = () => {
          const s = hf.current;
          if (!s.armed || s.mic !== mic) return setPhase("idle");
          s.empty++;
          if (s.empty < EMPTY_WINDOWS && !dead) return open();
          setPhase("idle");
          cue(440);
          pauseHandsFree();
        };

        rec.onstop = async () => {
          cancelAnimationFrame(raf);
          clearTimeout(cap);
          if (!held) closeMic(mic);
          // A dropped recording has already given up its handles, and a newer one may hold them by now:
          // they and the meter are cleared only while they are still this recording's own.
          if (yieldRecording.current === drop) {
            stopRecording.current = null;
            cancelRecording.current = null;
            yieldRecording.current = null;
            level.current = 0;
            bands.current = null;
          }
          // Dropped by the session (released, or Aspire began to speak): the caller owns the phase.
          if (yielded) return;
          const t = UI[h.current.lang];
          if (aborted) {
            cue(440); // the mic closed; nothing sent, nothing to announce
            setPhase("idle");
            return;
          }
          if (cancelled || !spoke) {
            if (held) return emptyWindow();
            cue(220, 2);
            h.current.onNotice(t.notHeard);
            setPhase("idle");
            return;
          }
          cue(440);
          setPhase("thinking");
          const type = rec.mimeType || chunks[0]?.type || "audio/webm";
          const prefs = currentPrefs();
          const form = listenForm(new Blob(chunks, { type }), {
            hint: h.current.lang, // the language in use: settles Mongolian vs Russian
            speak: h.current.speakLang?.() ?? prefs.speakLang,
            home: h.current.home?.() ?? homeLang(prefs),
          });
          const res = await fetch("/api/listen", { method: "POST", body: form }).catch(() => null);
          const data = (await res?.json().catch(() => null)) as { text?: string; lang?: Lang; error?: string } | null;
          // Sound without words (a fan, a passing car): to a hands-free session that is one more empty window.
          if (held && res?.ok && data && !data.text) return emptyWindow();
          if (!res?.ok || !data?.text || !data.lang) {
            cue(220, 2);
            h.current.onNotice(data?.error === "voice_offline" ? t.voiceInputOffline : t.notHeard);
            setPhase("idle");
            h.current.onError();
            if (held) pauseHandsFree(false);
            return;
          }
          if (!held) return h.current.onHeard(data.text, data.lang);
          hf.current.empty = 0;
          // "Stop listening" ends the session and is not a question: it never reaches the assistant.
          if (isStopPhrase(data.text)) {
            setPhase("idle");
            stopHandsFree();
            return;
          }
          const spokenBefore = hf.current.spoken;
          try {
            await h.current.onHeard(data.text, data.lang);
          } finally {
            // The turn ended and nothing is being said (an error on the way): without this the session
            // would sit armed with an open microphone and nothing to wake it.
            if (hf.current.armed && hf.current.mic === mic && hf.current.spoken === spokenBefore) pauseHandsFree();
          }
        };

        rec.start(250);
        cue(880);
        setPhase("listening");
        raf = requestAnimationFrame(tick);
      }
      open();
    },
    [cue, pauseHandsFree, stopHandsFree, setPhase, wanted],
  );

  /** Hands-free: open the next window on the session's microphone, when nothing else is going on. */
  const listenAgain = useCallback(() => {
    const s = hf.current;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    if (!s.armed || !s.mic || s.playing || yieldRecording.current || phaseRef.current !== "idle") return;
    // "suspended", or "interrupted" on iOS after a call: ask for it back (a meter that stays dead pauses the session).
    if (s.mic.ctx.state !== "running") void s.mic.ctx.resume().catch(() => {});
    h.current.onNotice("");
    record(s.mic, true);
  }, [record]);
  /** What a hands-free session does when a speech is over: listen again after it played, pause after anything else. */
  const afterSpeech = useCallback(
    (result: SpeakResult) => {
      const s = hf.current;
      if (!s.armed) return;
      if (result !== "played") return pauseHandsFree(result !== "blocked"); // a blocked play already asked for a tap
      if (s.timer) clearTimeout(s.timer);
      s.timer = setTimeout(listenAgain, RELISTEN_MS);
    },
    [listenAgain, pauseHandsFree],
  );

  // ---- speaking ----
  /**
   * Call synchronously at the start of every tap that can lead to speech, before any await: iOS
   * Safari only lets an <audio> element play, and an AudioContext run, when first started inside a
   * gesture. Later plays on the same element and context are then allowed.
   */
  const unlock = useCallback(() => {
    if (h.current.muted?.()) return; // text chat: no audio element, no AudioContext
    const el = audioEl.current ?? (audioEl.current = new Audio());
    if (!out.current) {
      try {
        const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        const ctx = new AC();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        ctx.createMediaElementSource(el).connect(analyser);
        analyser.connect(ctx.destination);
        out.current = { ctx, analyser, bands: makeBands(analyser) };
      } catch {
        /* no Web Audio: the orb still speaks, just without levels */
      }
    }
    void out.current?.ctx.resume();
    if (!el.src) {
      load(el, silentClip());
      el.play().catch(() => {});
    }
  }, []);

  /**
   * Plays the reply (on the element unlocked in the tap) and feeds its loudness to the orb.
   * Resolves "played" only when playback actually started (play() resolved).
   */
  const playUrl = useCallback(async (url: string, id = ++speech.current.id): Promise<SpeakResult> => {
    const el = audioEl.current ?? (audioEl.current = new Audio());
    let result: SpeakResult = "failed";
    // Half duplex: a hands-free window that is still open is dropped before Aspire makes a sound, and no
    // new one starts until this speech is over. The microphone never records Aspire's own voice.
    if (hf.current.armed) {
      if (hf.current.timer) clearTimeout(hf.current.timer);
      hf.current.timer = null;
      dropRecording();
    }
    hf.current.playing = id;
    void out.current?.ctx.resume();
    load(el, url);
    setPhase("speaking");
    let raf = 0;
    const buf = new Float32Array(512);
    const meter = () => {
      if (out.current) level.current = Math.min(1, rms(out.current.analyser, buf) * 5);
      raf = requestAnimationFrame(meter);
    };
    try {
      await el.play();
      result = "played";
      pendingReplay.current = false;
      bands.current = out.current?.bands ?? null;
      raf = requestAnimationFrame(meter);
      await new Promise<void>((resolve) => {
        el.onended = () => resolve();
        el.onpause = () => resolve();
      });
    } catch (e) {
      // Autoplay blocked (no tap yet): say so, since an eyes-free user cannot see the answer. The next
      // tap on the orb plays it (core below).
      if ((e as DOMException | null)?.name === "NotAllowedError") {
        result = "blocked";
        pendingReplay.current = true;
        h.current.onNotice(UI[h.current.lang].tapToHear);
      }
    } finally {
      cancelAnimationFrame(raf);
      level.current = 0;
      bands.current = null;
      if (hf.current.playing === id) hf.current.playing = 0;
      // Superseded (a new question, the mic, Stop): whoever took over owns the phase now.
      if (id === speech.current.id) {
        setPhase("idle");
        afterSpeech(result);
      }
    }
    return result;
  }, [afterSpeech, setPhase, dropRecording]);

  /** Speaks `text`; resolves "played" only when the audio actually started playing. */
  const speak = useCallback(
    async (text: string, l: Lang, voice?: VoiceStyle): Promise<SpeakResult> => {
      if (h.current.muted?.()) return "off";
      hf.current.spoken++;
      const v = voice ?? h.current.voice();
      silence();
      const id = speech.current.id;
      const ctl = new AbortController();
      speech.current.abort = ctl;
      const res = await fetch("/api/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, lang: l, voice: v }),
        signal: ctl.signal,
      }).catch(() => null);
      // Stopped or overtaken while the audio was loading: say nothing, touch nothing.
      if (id !== speech.current.id) return "off";
      if (!res?.ok) {
        h.current.onNotice(UI[l].voiceOffline);
        setPhase("idle");
        pauseHandsFree(false); // the answer could not be said: do not open the microphone after silence
        return "failed";
      }
      const engine = res.headers.get("X-Voice-Engine");
      if (engine) h.current.onEngine?.(engine, v, l);
      const blob = await res.blob();
      if (id !== speech.current.id) return "off";
      const url = URL.createObjectURL(blob);
      if (lastAudio.current) URL.revokeObjectURL(lastAudio.current.url);
      lastAudio.current = { url, text };
      return playUrl(url, id);
    },
    [playUrl, silence, setPhase, pauseHandsFree],
  );

  /** Stop speech now: a play in progress, and one still loading (it never starts). */
  const stop = useCallback(() => {
    silence();
    setPhase((p) => (p === "speaking" ? "idle" : p));
    // Hands-free: the answer was cut short, so it is the person's turn. Without this the session would
    // sit with an open microphone and no window, since the speech that would have reopened it is gone.
    // A question the screen sends right after (see takePhase) cancels the wait.
    const s = hf.current;
    if (s.armed && phaseRef.current === "idle") {
      if (s.timer) clearTimeout(s.timer);
      s.timer = setTimeout(listenAgain, RELISTEN_MS);
    }
  }, [silence, setPhase, listenAgain]);

  /**
   * The phase as the screen sets it. "thinking" from the screen is a typed question or a photo: it takes
   * the turn, so a hands-free window that is open is dropped unsent and no new one opens until the
   * answer has been said.
   */
  const takePhase = useCallback(
    (next: VoicePhase | ((p: VoicePhase) => VoicePhase)) => {
      const to = typeof next === "function" ? next(phaseRef.current) : next;
      const s = hf.current;
      if (to === "thinking" && s.armed) {
        if (s.timer) clearTimeout(s.timer);
        s.timer = null;
        dropRecording();
      }
      setPhase(to);
    },
    [setPhase, dropRecording],
  );

  /** One tapped recording: the microphone opens for it and closes when it ends. */
  const listen = useCallback(async () => {
    h.current.onNotice("");
    const mic = await openMic();
    if (!mic) {
      cue(220, 2);
      h.current.onNotice(UI[h.current.lang].noMic);
      h.current.onError();
      return;
    }
    record(mic, false);
  }, [openMic, record, cue]);

  // ---- hands-free: start ----
  /**
   * Starts a hands-free session. Call it inside a tap: nothing here runs from a saved setting alone.
   * It needs the setting on, spoken answers on, and a tap in this page load; it opens the microphone
   * once and keeps it until the session pauses or stops. Resolves true when the session is running.
   */
  const startHandsFree = useCallback(async (): Promise<boolean> => {
    const s = hf.current;
    if (s.armed || s.opening) return s.armed;
    // The browser's own record of a tap in this page load. Without one the microphone stays closed.
    const tapped = typeof navigator !== "undefined" ? navigator.userActivation : undefined;
    if (tapped && !tapped.hasBeenActive) return false;
    if (!settingOn()) return false;
    if (h.current.muted?.()) {
      h.current.onNotice(UI[h.current.lang].handsFreeNeedsVoice);
      return false;
    }
    unlock();
    // A tap on the speaking orb means "let me talk": the speech stops and the microphone opens.
    silence();
    setPhase((p) => (p === "speaking" ? "idle" : p));
    if (phaseRef.current !== "idle") return false; // a tapped recording or a question is under way
    h.current.onNotice("");
    s.opening = true;
    const mic = await openMic();
    s.opening = false;
    if (!mic) {
      // Refused or missing: say so once and stay off. Asking again is the person's tap, never a loop.
      cue(220, 2);
      h.current.onNotice(UI[h.current.lang].noMic);
      h.current.onError();
      setHandsFree("off");
      return false;
    }
    if (!wanted() || pageHidden()) {
      closeMic(mic);
      return false;
    }
    s.mic = mic;
    s.armed = true;
    s.empty = 0;
    touch();
    // The microphone was unplugged or its permission taken back.
    for (const tr of mic.stream.getAudioTracks()) tr.addEventListener?.("ended", () => hf.current.mic === mic && pauseHandsFree());
    setHandsFree("on");
    // Keep the screen awake while the session runs: a phone that locks takes the microphone away.
    const lock = (navigator as Navigator & { wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock;
    lock
      ?.request("screen")
      .then((w) => {
        if (hf.current.mic === mic) hf.current.wake = w;
        else void w.release().catch(() => {});
      })
      .catch(() => {});
    listenAgain();
    return true;
  }, [settingOn, wanted, unlock, silence, setPhase, openMic, cue, setHandsFree, pauseHandsFree, listenAgain, touch]);

  /**
   * The mic button: listen when idle (or play a reply the browser blocked), finish recording while
   * listening, stop speaking.
   */
  const core = useCallback(() => {
    touch();
    if (phase !== "listening") unlock();
    if (phase === "idle" && pendingReplay.current && lastAudio.current) {
      pendingReplay.current = false;
      void playUrl(lastAudio.current.url);
    } else if (phase === "idle") {
      silence(); // a reply whose audio is still loading must not start over the open mic
      // With the hands-free setting on, this tap is the one that starts (or continues) the session.
      if (hf.current.armed) listenAgain();
      else if (wanted()) void startHandsFree();
      else void listen();
    } else if (phase === "listening") stopRecording.current?.();
    else if (phase === "speaking") {
      stop(); // also drops a newer speech that is still loading
      if (hf.current.armed) listenAgain(); // hands-free: stopping the answer by hand means "my turn"
    }
  }, [phase, listen, unlock, playUrl, silence, stop, wanted, startHandsFree, listenAgain, touch]);

  /** Escape: drop the recording unsent, or stop speaking. */
  const cancel = useCallback(() => {
    // In a hands-free session Escape also pauses it: otherwise the microphone would open again by itself.
    if (hf.current.armed) {
      if (phase === "speaking") stop();
      pauseHandsFree();
    } else if (phase === "listening") cancelRecording.current?.();
    else if (phase === "speaking") stop();
  }, [phase, stop, pauseHandsFree]);

  /** Hear a reply again (from memory when it was the last one spoken). */
  const replay = useCallback(
    (text: string, l: Lang) => {
      if (phase !== "idle" || h.current.muted?.()) return;
      unlock();
      if (lastAudio.current?.text === text) void playUrl(lastAudio.current.url);
      else void speak(text, l);
    },
    [phase, playUrl, speak, unlock],
  );

  // Hands-free gives the microphone back the moment the page is hidden, the network drops, or the
  // setting (or spoken answers) is switched off, here or in another tab.
  useEffect(
    () => watchPage({ state: () => hf.current.state, settingOn, pause: pauseHandsFree, stop: stopHandsFree, touch }),
    [pauseHandsFree, stopHandsFree, settingOn, touch],
  );

  // Leaving the page: close the audio graph, stop the mic, free the last reply.
  useEffect(
    () => () => {
      release();
      // A tapped recording still running is dropped, not sent: nobody is left to hear the answer.
      dropRecording();
      const el = audioEl.current;
      if (el) {
        el.pause();
        el.removeAttribute("src");
        el.load();
      }
      void out.current?.ctx.close().catch(() => {});
      out.current = null;
      if (lastAudio.current) URL.revokeObjectURL(lastAudio.current.url);
      lastAudio.current = null;
    },
    [release, dropRecording],
  );

  return {
    phase,
    setPhase: takePhase,
    level: () => level.current,
    bands: () => bands.current?.() ?? null,
    speak,
    core,
    cancel,
    replay,
    unlock,
    stop,
    /** Hands-free in this page load: "off", "on" or "paused". The phase and level() describe a running session. */
    handsFree,
    startHandsFree,
    stopHandsFree,
    pauseHandsFree,
  };
}
