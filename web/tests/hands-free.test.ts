// Hands-free conversation: with the setting on, one tap opens a session that listens again when the
// answer's audio has ended. These tests drive the real hook against a fake microphone, recorder,
// audio element and clock. /api/listen and /api/speak are stubs: no speech engine is called.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isStopPhrase } from "@/lib/lang";
import { UI } from "@/lib/ui-text";
import { useVoice, watchPage, type HandsFreeState, type VoiceHandlers } from "@/lib/use-voice";

/** What the fake microphone reads right now (the RMS of every frame). */
let micLevel = 0;
const SPEECH = 0.2;
/** A quiet room still reads a little above zero. Exactly zero means the audio is suspended. */
const QUIET = 0.002;
/** Does the screen draw frames? A hidden tab gets none, so the meter stops while the recorder runs on. */
let frames = true;

class FakeTrack {
  readyState = "live";
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
  addEventListener() {}
}
class FakeStream {
  track = new FakeTrack();
  getTracks() {
    return [this.track];
  }
  getAudioTracks() {
    return [this.track];
  }
}
class FakeCtx {
  state = "running";
  currentTime = 0;
  destination = {};
  sampleRate = 48_000;
  resume() {
    return Promise.resolve();
  }
  close() {
    this.state = "closed";
    return Promise.resolve();
  }
  createAnalyser() {
    return {
      fftSize: 1024,
      frequencyBinCount: 512,
      context: this,
      connect() {},
      getFloatTimeDomainData: (buf: Float32Array) => buf.fill(micLevel),
      getByteFrequencyData() {},
    };
  }
  createMediaStreamSource() {
    return { connect() {} };
  }
  createMediaElementSource() {
    return { connect() {} };
  }
  createOscillator() {
    return { frequency: { value: 0 }, connect: (n: unknown) => n, start() {}, stop() {} };
  }
  createGain() {
    return { gain: { value: 1 }, connect: (n: unknown) => n };
  }
}
class FakeRecorder {
  static all: FakeRecorder[] = [];
  /** How long a recorder takes to report that it stopped (a real one reports a moment later, never at once). */
  static lag = 0;
  static isTypeSupported = () => true;
  state = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(public stream: FakeStream) {
    FakeRecorder.all.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["a"]) });
    if (FakeRecorder.lag) setTimeout(() => this.onstop?.(), FakeRecorder.lag);
    else queueMicrotask(() => this.onstop?.());
  }
}
class FakeAudio {
  static last: FakeAudio | null = null;
  static play: () => Promise<void> = () => Promise.resolve();
  src = "";
  onended: (() => void) | null = null;
  onpause: (() => void) | null = null;
  constructor() {
    FakeAudio.last = this;
  }
  play() {
    return FakeAudio.play();
  }
  pause() {
    this.onpause?.();
  }
}

/** Renders the hook once on the server and hands back what it returned. */
function grab<T>(useHook: () => T): T {
  let out: T | undefined;
  function Probe() {
    out = useHook();
    return null;
  }
  renderToString(createElement(Probe));
  return out as T;
}

interface Scene {
  /** The hands-free setting, spoken answers, and the page: all switchable mid-test. */
  setting: boolean;
  muted: boolean;
  doc: EventTarget & { visibilityState: string; documentElement: { dataset: Record<string, string> } };
  /** What /api/listen answers, one entry per upload (the last one repeats). */
  transcripts: Array<{ text: string; lang: string } | number>;
  speakStatus: number;
  /** How long /api/speak takes to answer. */
  speakDelay: number;
  /** Does the assistant say its answer? False stands for a turn that ended with no voice at all. */
  answers: boolean;
  tapped: boolean;
}

function scene(over: Partial<Scene> = {}) {
  const sc: Scene = {
    setting: true,
    muted: false,
    doc: Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: { dataset: {} } }),
    transcripts: [{ text: "What time is it?", lang: "en" }],
    speakStatus: 200,
    speakDelay: 0,
    answers: true,
    tapped: true,
    ...over,
  };
  const streams: FakeStream[] = [];
  const getUserMedia = vi.fn(async () => {
    const s = new FakeStream();
    streams.push(s);
    return s;
  });
  const uploads: FormData[] = [];
  const spoken: string[] = [];
  const fetchStub = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/listen") {
      uploads.push(init?.body as FormData);
      const r = sc.transcripts[Math.min(uploads.length, sc.transcripts.length) - 1];
      return typeof r === "number" ? new Response(JSON.stringify({ error: "voice_offline" }), { status: r }) : Response.json(r);
    }
    spoken.push((JSON.parse(String(init?.body)) as { text: string }).text);
    if (sc.speakDelay) await new Promise((r) => setTimeout(r, sc.speakDelay));
    return sc.speakStatus === 200 ? new Response(new Blob(["x"], { type: "audio/mpeg" })) : new Response("", { status: sc.speakStatus });
  });
  vi.stubGlobal("fetch", fetchStub);
  vi.stubGlobal("Audio", FakeAudio);
  const win = Object.assign(new EventTarget(), { AudioContext: FakeCtx });
  vi.stubGlobal("window", win);
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("document", sc.doc);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia }, onLine: true, userActivation: { hasBeenActive: sc.tapped } });
  // Frames run on the fake clock, so advancing time drives the meter the way a screen would.
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => (frames ? setTimeout(cb, 16) : 0));
  vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));

  const states: HandsFreeState[] = [];
  const heard: string[] = [];
  const onNotice = vi.fn();
  const onError = vi.fn();
  const handlers: VoiceHandlers = {
    lang: "en",
    voice: () => "jarvis",
    // As the screen does it: the answer is on screen and the composer free, then the voice loads and plays.
    onHeard: async (text) => {
      heard.push(text);
      v.setPhase("idle");
      if (sc.answers) void v.speak("It is noon.", "en");
    },
    onNotice,
    onError,
    muted: () => sc.muted,
    handsFree: () => sc.setting,
    speakLang: () => "auto",
    home: () => undefined,
    onHandsFree: (s) => states.push(s),
  };
  const v = grab(() => useVoice(handlers));
  const recording = () => FakeRecorder.all.filter((r) => r.state === "recording").length;
  return { sc, v, win, streams, getUserMedia, uploads, spoken, states, heard, onNotice, onError, recording };
}

/** The room for `ms`: at SPEECH someone is talking, at 0 it is quiet. */
async function room(level: number, ms: number) {
  micLevel = level;
  await vi.advanceTimersByTimeAsync(ms);
}
/** One spoken sentence: a breath, the words, then the pause that ends the recording. */
async function say() {
  await room(0, 300);
  await room(SPEECH, 700);
  await room(0, 1500);
}
/** Waits until the answer's audio is audible (the stubbed fetch and its blob settle in real time, not on the fake clock). */
async function playing() {
  for (let i = 0; i < 200 && !FakeAudio.last?.onended; i++) await new Promise((r) => setImmediate(r));
  expect(FakeAudio.last?.onended, "the answer's audio never started").toBeTruthy();
}
/** The answer's audio reaches its end. */
async function answerEnds() {
  await vi.advanceTimersByTimeAsync(20);
  await playing();
  const el = FakeAudio.last!;
  const ended = el.onended!;
  el.onended = null; // so the next turn cannot fire this one's ending by mistake
  ended();
  await vi.advanceTimersByTimeAsync(20);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
  FakeRecorder.all = [];
  FakeRecorder.lag = 0;
  FakeAudio.last = null;
  FakeAudio.play = () => Promise.resolve();
  micLevel = 0;
  frames = true;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the stop phrase", () => {
  it("is understood in all five languages, with punctuation, a name or a polite word around it", () => {
    for (const said of [
      "Stop listening.", "stop", "That's all", "That is all.", "Jarvis, stop please", "Goodbye!",
      "Зогс", "Болоо.", "За болоо", "Сонсохоо боль",
      "Стоп", "Хватит!", "Это всё", "Это все.", "Хватит, пожалуйста",
      "停止", "停止。", "别听了", "请停止", "贾维斯停止",
      "Stopp", "Stopp!", "Hör auf", "Das war's", "Stopp bitte",
    ]) {
      expect(isStopPhrase(said), said).toBe(true);
    }
  });

  it("is the whole sentence or nothing: a question that contains the word still gets its answer", () => {
    for (const said of [
      "Stop the music", "Where is the bus stop?", "Don't stop", "What is all that noise", "",
      "Автобусны зогсоол хаана байна", "Болно", "Пока не знаю", "Стоп-кран", "停车场在哪里", "Wo ist die Haltestelle", "Aspire",
    ]) {
      expect(isStopPhrase(said), said).toBe(false);
    }
    expect(isStopPhrase(`stop ${"x".repeat(80)}`)).toBe(false);
  });
});

describe("nothing starts by itself", () => {
  it("the setting off: the microphone stays closed", async () => {
    const { v, getUserMedia, states } = scene({ setting: false });
    await expect(v.startHandsFree()).resolves.toBe(false);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(states).toEqual([]);
  });

  it("the setting on but no tap in this page load: the microphone stays closed", async () => {
    const { v, getUserMedia, states } = scene({ tapped: false });
    await expect(v.startHandsFree()).resolves.toBe(false);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(states).toEqual([]);
  });

  it("spoken answers off: it says what to turn on and does not listen", async () => {
    const { v, getUserMedia, onNotice } = scene({ muted: true });
    await expect(v.startHandsFree()).resolves.toBe(false);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(UI.en.handsFreeNeedsVoice).toBeTruthy();
    expect(onNotice).toHaveBeenCalledWith(UI.en.handsFreeNeedsVoice);
  });

  it("a refused microphone is reported once and never asked for again in a loop", async () => {
    const { v, getUserMedia, onNotice, states } = scene();
    getUserMedia.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await expect(v.startHandsFree()).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith(UI.en.noMic);
    expect(states).toEqual([]);
    expect(FakeRecorder.all).toHaveLength(0);
  });
});

describe("the loop", () => {
  it("listens again when the answer's audio has ended, on the same microphone", async () => {
    const { v, getUserMedia, streams, heard, spoken, states, recording, uploads } = scene();
    await expect(v.startHandsFree()).resolves.toBe(true);
    expect(states).toEqual(["on"]);
    expect(recording()).toBe(1);

    await say();
    expect(uploads).toHaveLength(1);
    expect(heard).toEqual(["What time is it?"]);
    expect(spoken).toEqual(["It is noon."]);
    // Half duplex: while Aspire speaks, nothing records.
    expect(recording()).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(recording()).toBe(0);

    await answerEnds();
    expect(recording()).toBe(0); // not at once: the room's echo of the answer dies first
    await vi.advanceTimersByTimeAsync(300);
    expect(recording()).toBe(1);
    expect(FakeRecorder.all).toHaveLength(2);

    // A second turn: still one stream, opened once, never closed in between.
    await say();
    await answerEnds();
    await vi.advanceTimersByTimeAsync(300);
    expect(heard).toHaveLength(2);
    expect(recording()).toBe(1);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(streams[0].track.stop).not.toHaveBeenCalled();
    expect(states).toEqual(["on"]);
  });

  it("drops an open window unsent when Aspire starts to speak (a reminder), then listens again", async () => {
    const { v, uploads, recording } = scene();
    await v.startHandsFree();
    await room(0, 500);
    expect(recording()).toBe(1);
    void v.speak("Your meeting starts now.", "en");
    await vi.advanceTimersByTimeAsync(20);
    expect(recording()).toBe(0);
    expect(uploads).toHaveLength(0);
    await answerEnds();
    await vi.advanceTimersByTimeAsync(300);
    expect(recording()).toBe(1);
  });

  it("does not listen again after a play the browser blocked: it pauses and gives the microphone back", async () => {
    const { v, streams, states, recording, onNotice } = scene();
    await v.startHandsFree();
    FakeAudio.play = () => Promise.reject(new DOMException("blocked", "NotAllowedError"));
    await say();
    await vi.advanceTimersByTimeAsync(1000);
    expect(states).toEqual(["on", "paused"]);
    expect(recording()).toBe(0);
    expect(FakeRecorder.all).toHaveLength(1);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenLastCalledWith(UI.en.tapToHear); // the notice that asks for the tap stays
  });

  it("the stop phrase ends the session and never reaches the assistant", async () => {
    for (const text of ["Stop listening.", "Болоо", "Хватит", "停止", "Stopp"]) {
      FakeRecorder.all = [];
      const { v, streams, heard, spoken, states, recording } = scene({ transcripts: [{ text, lang: "en" }] });
      await v.startHandsFree();
      await say();
      await vi.advanceTimersByTimeAsync(1000);
      expect(heard, text).toEqual([]);
      expect(spoken, text).toEqual([]);
      expect(states, text).toEqual(["on", "off"]);
      expect(recording(), text).toBe(0);
      expect(streams[0].track.stop, text).toHaveBeenCalledTimes(1);
    }
  });
});

describe("it pauses by itself", () => {
  it("after two windows with nobody speaking, without uploading either", async () => {
    const { v, streams, uploads, states, recording, onNotice } = scene();
    await v.startHandsFree();
    await room(QUIET, 7100);
    expect(states).toEqual(["on"]);
    expect(FakeRecorder.all).toHaveLength(2); // the second window
    expect(recording()).toBe(1);
    await room(QUIET, 7100);
    expect(states).toEqual(["on", "paused"]);
    expect(recording()).toBe(0);
    expect(uploads).toHaveLength(0);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(UI.en.handsFreePaused).toBeTruthy();
    expect(onNotice).toHaveBeenLastCalledWith(UI.en.handsFreePaused);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeRecorder.all).toHaveLength(2); // and it stays paused
  });

  it("a meter that never moves (suspended audio) pauses after one window instead of uploading silence", async () => {
    const { v, streams, uploads, states } = scene();
    await v.startHandsFree();
    await room(0, 7100);
    expect(uploads).toHaveLength(0);
    expect(states).toEqual(["on", "paused"]);
    expect(FakeRecorder.all).toHaveLength(1);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
  });

  it("a short noise is not speech: nothing is uploaded for it", async () => {
    const { v, uploads, states } = scene();
    await v.startHandsFree();
    await room(0, 400);
    await room(SPEECH, 120); // a door, a cough
    await room(0, 6700);
    expect(uploads).toHaveLength(0);
    expect(states).toEqual(["on"]);
    expect(FakeRecorder.all).toHaveLength(2);
  });

  it("sound that held no words counts as an empty window too", async () => {
    const { v, uploads, states, heard } = scene({ transcripts: [{ text: "", lang: "en" }] });
    await v.startHandsFree();
    await say();
    expect(uploads).toHaveLength(1);
    expect(states).toEqual(["on"]);
    await say();
    expect(uploads).toHaveLength(2);
    expect(heard).toEqual([]);
    expect(states).toEqual(["on", "paused"]);
  });

  it("when the tab is hidden: the next window never opens", async () => {
    const { v, sc, streams, states, recording } = scene();
    await v.startHandsFree();
    await say();
    sc.doc.visibilityState = "hidden";
    await answerEnds();
    await vi.advanceTimersByTimeAsync(1000);
    expect(recording()).toBe(0);
    expect(FakeRecorder.all).toHaveLength(1);
    expect(states).toEqual(["on", "paused"]);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
  });

  it("when listening fails on the server: the error's own notice stays", async () => {
    const { v, streams, states, heard, onNotice, onError } = scene({ transcripts: [503] });
    await v.startHandsFree();
    await say();
    await vi.advanceTimersByTimeAsync(1000);
    expect(heard).toEqual([]);
    expect(states).toEqual(["on", "paused"]);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenLastCalledWith(UI.en.voiceInputOffline);
  });

  it("when the answer cannot be said (the voice is offline)", async () => {
    const { v, streams, states, onNotice } = scene({ speakStatus: 503 });
    await v.startHandsFree();
    await say();
    await vi.advanceTimersByTimeAsync(1000);
    expect(states).toEqual(["on", "paused"]);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenLastCalledWith(UI.en.voiceOffline);
    expect(FakeRecorder.all).toHaveLength(1);
  });

  it("when a turn ends and nothing is said at all", async () => {
    const { v, streams, states } = scene({ answers: false });
    await v.startHandsFree();
    await say();
    await vi.advanceTimersByTimeAsync(1000);
    expect(states).toEqual(["on", "paused"]);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
  });

  it("when the setting is switched off in the middle: the session ends at the next window", async () => {
    const { v, sc, streams, states, recording } = scene();
    await v.startHandsFree();
    await say();
    sc.setting = false;
    await answerEnds();
    await vi.advanceTimersByTimeAsync(1000);
    expect(states).toEqual(["on", "off"]);
    expect(recording()).toBe(0);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
  });
});

describe("the screen's controls", () => {
  it("pause and stop drop the open recording unsent and release the microphone; a tap starts a new session", async () => {
    const { v, streams, uploads, states, recording, getUserMedia } = scene();
    await v.startHandsFree();
    await room(0, 300);
    await room(SPEECH, 400); // in the middle of a sentence
    v.pauseHandsFree();
    await vi.advanceTimersByTimeAsync(3000);
    expect(uploads).toHaveLength(0);
    expect(recording()).toBe(0);
    expect(states).toEqual(["on", "paused"]);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);

    await expect(v.startHandsFree()).resolves.toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(recording()).toBe(1);
    v.stopHandsFree();
    await vi.advanceTimersByTimeAsync(3000);
    expect(states).toEqual(["on", "paused", "on", "off"]);
    expect(recording()).toBe(0);
    expect(streams[1].track.stop).toHaveBeenCalledTimes(1);
    expect(uploads).toHaveLength(0);
  });

  it("the orb tap starts the session when the setting is on", async () => {
    const { v, states, recording } = scene();
    v.core();
    await vi.advanceTimersByTimeAsync(20);
    expect(states).toEqual(["on"]);
    expect(recording()).toBe(1);
  });

  it("with the setting off the orb tap is one recording: the microphone closes after it and nothing reopens", async () => {
    const { v, streams, heard, states, recording, uploads } = scene({ setting: false });
    v.core();
    await vi.advanceTimersByTimeAsync(20);
    expect(recording()).toBe(1);
    await say();
    expect(heard).toEqual(["What time is it?"]);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(uploads[0].get("hint")).toBe("en");
    expect(uploads[0].has("speak")).toBe(false);
    await answerEnds();
    await vi.advanceTimersByTimeAsync(5000);
    expect(recording()).toBe(0);
    expect(FakeRecorder.all).toHaveLength(1);
    expect(states).toEqual([]);
  });
});

describe("the session never sits with an open microphone and nothing to wake it", () => {
  it("an answer stopped by hand gives the turn back: the microphone listens again", async () => {
    const { v, streams, states, recording } = scene();
    await v.startHandsFree();
    await say();
    await playing();
    expect(recording()).toBe(0); // Aspire is speaking
    v.stop();
    await vi.advanceTimersByTimeAsync(300);
    expect(recording()).toBe(1);
    expect(FakeRecorder.all).toHaveLength(2);
    expect(states).toEqual(["on"]);
    expect(streams[0].track.stop).not.toHaveBeenCalled();
  });

  it("the same when the answer was stopped while its audio was still loading", async () => {
    const { v, states, recording, spoken } = scene({ speakDelay: 5000 });
    await v.startHandsFree();
    await say();
    expect(spoken).toEqual(["It is noon."]); // asked for, not yet playing
    expect(recording()).toBe(0);
    v.stop();
    await vi.advanceTimersByTimeAsync(300);
    expect(recording()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000); // the late audio arrives and is not played over the open microphone
    expect(recording()).toBe(1);
    expect(states).toEqual(["on"]);
  });

  it("a typed question takes the turn: the open window is dropped unsent, and listening resumes after its answer", async () => {
    const { v, streams, uploads, states, recording } = scene();
    await v.startHandsFree();
    await room(0, 300);
    await room(SPEECH, 400); // the television, while the person types
    expect(recording()).toBe(1);
    v.setPhase("thinking"); // what the screen does when it sends a typed question
    await vi.advanceTimersByTimeAsync(10_000);
    expect(recording()).toBe(0);
    expect(uploads).toHaveLength(0);
    expect(FakeRecorder.all).toHaveLength(1); // nothing reopens while the answer is being worked out
    expect(states).toEqual(["on"]);
    v.setPhase("idle");
    void v.speak("Here is the typed answer.", "en");
    await answerEnds();
    await vi.advanceTimersByTimeAsync(300);
    expect(recording()).toBe(1);
    expect(streams[0].track.stop).not.toHaveBeenCalled();
  });

  it("a typed question sent right after stopping the answer cancels the wait to listen", async () => {
    const { v, recording } = scene();
    await v.startHandsFree();
    await say();
    await playing();
    v.stop();
    v.setPhase("thinking");
    await vi.advanceTimersByTimeAsync(5000);
    expect(recording()).toBe(0);
    expect(FakeRecorder.all).toHaveLength(1);
  });

  it("a pause and a tap in quick succession: the new window is the session's own, and the next pause drops it", async () => {
    FakeRecorder.lag = 30;
    const { v, uploads, states, recording } = scene();
    await v.startHandsFree();
    await room(0, 300);
    v.pauseHandsFree();
    await expect(v.startHandsFree()).resolves.toBe(true); // before the first recorder reported its stop
    expect(recording()).toBe(1);
    expect(FakeRecorder.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100); // the first recorder's stop arrives now
    await room(SPEECH, 400);
    v.pauseHandsFree();
    await vi.advanceTimersByTimeAsync(3000);
    expect(recording()).toBe(0);
    expect(uploads).toHaveLength(0);
    expect(states).toEqual(["on", "paused", "on", "paused"]);
  });

  it("a voice that starts just before a window ends is heard in that window, not cut in two", async () => {
    const { v, uploads, heard } = scene();
    await v.startHandsFree();
    await room(QUIET, 6900);
    await room(SPEECH, 800);
    await room(QUIET, 1500);
    expect(heard).toEqual(["What time is it?"]);
    expect(uploads).toHaveLength(1);
    expect(FakeRecorder.all).toHaveLength(1);
  });
});

describe("nobody there", () => {
  /** One turn whose answer takes `ms` to say (no frames meanwhile, so the fake clock moves fast). */
  async function longTurn(ms: number) {
    await say();
    frames = false;
    await vi.advanceTimersByTimeAsync(ms);
    frames = true;
    await answerEnds();
    await vi.advanceTimersByTimeAsync(300);
  }

  it("half an hour with no tap or key: the session pauses instead of answering the room for ever", async () => {
    const { v, streams, states, recording, onNotice } = scene();
    await v.startHandsFree();
    await longTurn(29 * 60_000);
    expect(states).toEqual(["on"]);
    expect(recording()).toBe(1);
    await longTurn(2 * 60_000);
    expect(states).toEqual(["on", "paused"]);
    expect(recording()).toBe(0);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenLastCalledWith(UI.en.handsFreePaused);
  });

  it("a tap on the orb in between shows someone is there, and it goes on", async () => {
    const { v, streams, states, recording } = scene();
    await v.startHandsFree();
    await longTurn(29 * 60_000);
    // The probe's orb handler was made while idle, so during a window it only notes the tap.
    v.core();
    await longTurn(2 * 60_000);
    expect(states).toEqual(["on"]);
    expect(recording()).toBe(1);
    expect(streams[0].track.stop).not.toHaveBeenCalled();
  });
});

describe("the page itself", () => {
  /** The listeners the hook installs in the browser, driven here by plain event targets. */
  function watch(s: ReturnType<typeof scene>) {
    const touch = vi.fn();
    const off = watchPage({
      state: () => s.states[s.states.length - 1] ?? "off",
      settingOn: () => s.sc.setting,
      pause: s.v.pauseHandsFree,
      stop: s.v.stopHandsFree,
      touch,
    });
    return { touch, off };
  }

  it("a tab that is hidden mid-sentence: the recording is dropped unsent and the microphone released at once", async () => {
    const s = scene();
    watch(s);
    await s.v.startHandsFree();
    await room(0, 300);
    await room(SPEECH, 400);
    s.sc.doc.visibilityState = "hidden";
    s.sc.doc.dispatchEvent(new Event("visibilitychange"));
    expect(s.streams[0].track.stop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.recording()).toBe(0);
    expect(s.uploads).toHaveLength(0);
    expect(s.states).toEqual(["on", "paused"]);
  });

  it("the network going away pauses it, and the setting switched off in any tab ends it", async () => {
    const s = scene();
    watch(s);
    await s.v.startHandsFree();
    s.win.dispatchEvent(new Event("offline"));
    expect(s.states).toEqual(["on", "paused"]);
    expect(s.streams[0].track.stop).toHaveBeenCalledTimes(1);

    await s.v.startHandsFree();
    s.win.dispatchEvent(new Event("aspire:display")); // a choice changed, the setting is still on
    expect(s.states).toEqual(["on", "paused", "on"]);
    s.sc.setting = false;
    s.win.dispatchEvent(new Event("aspire:display"));
    expect(s.states).toEqual(["on", "paused", "on", "off"]);
    expect(s.streams[1].track.stop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.recording()).toBe(0);
    expect(s.uploads).toHaveLength(0);
  });

  it("a tap or a key anywhere counts as someone being there, and nothing is left listening afterwards", async () => {
    const s = scene();
    const { touch, off } = watch(s);
    s.sc.doc.dispatchEvent(new Event("pointerdown"));
    s.sc.doc.dispatchEvent(new Event("keydown"));
    expect(touch).toHaveBeenCalledTimes(2);
    off();
    await s.v.startHandsFree();
    s.sc.doc.dispatchEvent(new Event("pointerdown"));
    s.sc.doc.visibilityState = "hidden";
    s.sc.doc.dispatchEvent(new Event("visibilitychange"));
    s.win.dispatchEvent(new Event("offline"));
    expect(touch).toHaveBeenCalledTimes(2);
    expect(s.states).toEqual(["on"]);
  });

  it("no frames (a hidden tab): a tapped recording still ends at the cap and closes its microphone", async () => {
    const { v, streams, uploads, recording, onNotice } = scene({ setting: false });
    frames = false;
    v.core();
    await vi.advanceTimersByTimeAsync(20);
    expect(recording()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(recording()).toBe(1);
    await vi.advanceTimersByTimeAsync(1100);
    expect(recording()).toBe(0);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(uploads).toHaveLength(0); // the meter never ran, so nothing counts as speech
    expect(onNotice).toHaveBeenLastCalledWith(UI.en.notHeard);
  });

  it("no frames and a hidden page: a hands-free window ends at the cap and the session pauses", async () => {
    const { v, sc, streams, uploads, states, recording } = scene();
    await v.startHandsFree();
    frames = false;
    sc.doc.visibilityState = "hidden"; // no listener in this test: only the cap can end it
    await vi.advanceTimersByTimeAsync(16_100);
    expect(recording()).toBe(0);
    expect(uploads).toHaveLength(0);
    expect(states).toEqual(["on", "paused"]);
    expect(streams[0].track.stop).toHaveBeenCalledTimes(1);
  });
});
