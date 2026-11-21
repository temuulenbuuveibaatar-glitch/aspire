// "I speak": a person can say which language they speak. The choice is saved on the device, sent to
// /api/listen as `speak`, and turns language detection off in every speech engine. In auto, the
// Mongolian rescue also looks at the person's own language (`home`), which detection never changes.
// No speech engine is called here: every request is answered by a stub.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFS, handsFreeOn, homeLang, parsePrefs } from "@/lib/display-prefs";
import { isSpeakLang, isStopPhrase, LANGS } from "@/lib/lang";
import { UI } from "@/lib/ui-text";
import { listenForm } from "@/lib/use-voice";

vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  requireUser: async () => ({ id: "user-1", email: null }),
}));

beforeEach(() => {
  vi.stubEnv("ELEVENLABS_API_KEY", "");
  vi.stubEnv("SPEECH_PROVIDER", "");
  vi.stubEnv("SPEECH_URL", "");
  vi.stubEnv("SPEECH_TOKEN", "");
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("AZURE_SPEECH_KEY", "");
  vi.stubEnv("AZURE_SPEECH_REGION", "");
  vi.stubEnv("AZURE_SPEECH_ENDPOINT", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.doUnmock("@/lib/speech");
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const clip = () => new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" });
const LONG_RU = "Сегодня очень хорошая погода в городе";
const LONG_MN = "Өнөөдөр цаг агаар маш сайхан байна";

describe("the saved choices", () => {
  it("default to detecting the language, no home language, and hands-free off", () => {
    expect(DEFAULT_PREFS.speakLang).toBe("auto");
    expect(DEFAULT_PREFS.homeLang).toBeNull();
    expect(DEFAULT_PREFS.handsFree).toBe(false);
    // Prefs saved before these choices existed read the same way.
    const old = parsePrefs(JSON.stringify({ voice: true, calm: true }));
    expect([old.speakLang, old.homeLang, old.handsFree]).toEqual(["auto", null, false]);
  });

  it("keep a valid choice and drop anything else", () => {
    const ok = parsePrefs(JSON.stringify({ speakLang: "mn", homeLang: "de", handsFree: true }));
    expect([ok.speakLang, ok.homeLang, ok.handsFree]).toEqual(["mn", "de", true]);
    const bad = parsePrefs(JSON.stringify({ speakLang: "kk", homeLang: ["mn"], handsFree: "yes" }));
    expect([bad.speakLang, bad.homeLang, bad.handsFree]).toEqual(["auto", null, false]);
    expect(isSpeakLang("auto")).toBe(true);
    expect(isSpeakLang("ru")).toBe(true);
    expect(isSpeakLang("kk")).toBe(false);
    expect(isSpeakLang(undefined)).toBe(false);
  });

  it("hands-free counts only while Aspire itself speaks", () => {
    expect(handsFreeOn({ handsFree: true, voice: true, screenReader: false })).toBe(true);
    expect(handsFreeOn({ handsFree: true, voice: false, screenReader: false })).toBe(false);
    expect(handsFreeOn({ handsFree: true, voice: true, screenReader: true })).toBe(false);
    expect(handsFreeOn({ handsFree: false, voice: true, screenReader: false })).toBe(false);
  });

  it("the home language is the Settings choice, else the device's first supported language", () => {
    vi.stubGlobal("navigator", { languages: ["fr-FR", "mn-MN", "en-US"], language: "fr-FR" });
    expect(homeLang({ homeLang: null })).toBe("mn");
    expect(homeLang({ homeLang: "de" })).toBe("de");
    vi.stubGlobal("navigator", { languages: ["fr-FR"], language: "fr-FR" });
    expect(homeLang({ homeLang: null })).toBeUndefined();
  });
});

describe("the words on the Settings screen", () => {
  const KEYS = ["speakLang", "speakAuto", "speakHelp", "handsFree", "handsFreeHelp", "handsFreeNeedsVoice", "handsFreeOn", "handsFreePaused", "handsFreeTap"] as const;

  it("exist in all five languages, with no dash and no pricing word", () => {
    for (const l of LANGS) {
      for (const k of KEYS) {
        const text = UI[l][k];
        expect(text, `${l}.${k}`).toBeTruthy();
        expect(text, `${l}.${k}`).not.toMatch(/[\u2013\u2014]/);
        expect(text, `${l}.${k}`).not.toMatch(/\b(free plan|premium|upgrade|pro)\b/i);
      }
    }
    // Only English may equal English.
    for (const l of LANGS) if (l !== "en") for (const k of KEYS) expect(UI[l][k], `${l}.${k}`).not.toBe(UI.en[k]);
  });

  it("the detect choice is named in its own help line and does not repeat the word of the Units row beside it", () => {
    for (const l of LANGS) {
      expect(UI[l].speakHelp, l).toContain(UI[l].speakAuto);
      expect(UI[l].speakAuto.toLowerCase(), l).not.toContain(UI[l].unitsAuto.toLowerCase());
      expect(UI[l].unitsAuto.toLowerCase(), l).not.toContain(UI[l].speakAuto.toLowerCase());
    }
  });

  it("the hands-free help names a stop phrase that really ends a session in that language", () => {
    const said = { mn: "болоо", zh: "停止", en: "stop listening", ru: "хватит", de: "Stopp" } as const;
    for (const l of LANGS) {
      expect(UI[l].handsFreeHelp, l).toContain(said[l]);
      expect(isStopPhrase(said[l]), l).toBe(true);
    }
  });
});

describe("the upload for /api/listen", () => {
  it("always carries the screen language, and the chosen and home languages only when there are any", () => {
    const auto = listenForm(clip(), { hint: "ru", speak: "auto" });
    expect(auto.get("hint")).toBe("ru");
    expect(auto.has("speak")).toBe(false);
    expect(auto.has("home")).toBe(false);
    expect((auto.get("audio") as File).name).toBe("speech.webm");

    const chosen = listenForm(new Blob([new Uint8Array([1])], { type: "audio/mp4" }), { hint: "ru", speak: "mn", home: "mn" });
    expect(chosen.get("speak")).toBe("mn");
    expect(chosen.get("home")).toBe("mn");
    expect((chosen.get("audio") as File).name).toBe("speech.m4a");
  });
});

describe("Azure listening with a chosen language", () => {
  const azureEnv = () => {
    vi.stubEnv("AZURE_SPEECH_KEY", "az-test");
    vi.stubEnv("AZURE_SPEECH_REGION", "eastasia");
  };
  /** Answers every Azure request from `reply` and records the candidate locales of each one. */
  const azure = (reply: (locales: string[]) => { text: string; locale: string; confidence?: number }) => {
    const asked: string[][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const locales = JSON.parse(String((init?.body as FormData).get("definition"))).locales as string[];
        asked.push(locales);
        const r = reply(locales);
        return json({ combinedPhrases: [{ text: r.text }], phrases: [{ text: r.text, locale: r.locale, confidence: r.confidence ?? 0.8 }] });
      }),
    );
    return asked;
  };

  it("sends one request with one locale, and answers in that language whatever was heard", async () => {
    azureEnv();
    const asked = azure(() => ({ text: LONG_RU, locale: "mn-MN" }));
    const { transcribe } = await import("@/lib/speech");
    const out = await transcribe(clip(), { forced: "mn", hint: "ru" });
    expect(asked).toEqual([["mn-MN"]]);
    expect(out).toEqual({ text: LONG_RU, language: "mn", probs: { mn: 1 } });
  });

  it("a short clip costs one request too, not one per language", async () => {
    azureEnv();
    const asked = azure(() => ({ text: "За.", locale: "mn-MN" }));
    const { transcribe } = await import("@/lib/speech");
    const out = await transcribe(clip(), { forced: "mn" });
    expect(asked).toEqual([["mn-MN"]]);
    expect(out.language).toBe("mn");
  });

  it("a chosen language and a clip Azure finds no speech in: one request, an empty transcript, no fan-out", async () => {
    azureEnv();
    const fetchStub = vi.fn(async () => json({ error: "no language" }, 422));
    vi.stubGlobal("fetch", fetchStub);
    const { transcribe } = await import("@/lib/speech");
    const out = await transcribe(clip(), { forced: "mn", hint: "ru", home: "mn" });
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(out.text).toBe("");
    expect(out.language).toBe("mn");
  });

  it("auto: retries as Mongolian when the home language is Mongolian, even after the screen turned Russian", async () => {
    azureEnv();
    const asked = azure((locales) => (locales.length === 1 ? { text: LONG_MN, locale: "mn-MN", confidence: 0.8 } : { text: LONG_RU, locale: "ru-RU", confidence: 0.8 }));
    const { transcribe } = await import("@/lib/speech");
    const out = await transcribe(clip(), { hint: "ru", home: "mn" });
    expect(asked).toEqual([["mn-MN", "zh-CN", "en-US", "ru-RU", "de-DE"], ["mn-MN"]]);
    expect(out).toEqual({ text: LONG_MN, language: "mn", probs: { mn: 0.9 } });
  });

  it("auto: keeps the Russian transcript when the Mongolian pass is clearly less sure", async () => {
    azureEnv();
    azure((locales) => (locales.length === 1 ? { text: LONG_MN, locale: "mn-MN", confidence: 0.3 } : { text: LONG_RU, locale: "ru-RU", confidence: 0.9 }));
    const { transcribe } = await import("@/lib/speech");
    const out = await transcribe(clip(), { hint: "mn" });
    expect(out.language).toBe("ru");
    expect(out.text).toBe(LONG_RU);
  });

  it("auto: no second request when neither language is Mongolian, or when another language was heard", async () => {
    azureEnv();
    let asked = azure(() => ({ text: LONG_RU, locale: "ru-RU" }));
    const { transcribe } = await import("@/lib/speech");
    expect((await transcribe(clip(), { hint: "ru", home: "en" })).language).toBe("ru");
    expect(asked).toHaveLength(1);
    asked = azure(() => ({ text: "The weather is very good today", locale: "en-US" }));
    expect((await transcribe(clip(), { hint: "mn", home: "mn" })).language).toBe("en");
    expect(asked).toHaveLength(1);
  });
});

describe("Gemini listening with a chosen language", () => {
  const gemini = (reply: string) => {
    const prompts: string[] = [];
    vi.stubEnv("GEMINI_API_KEY", "g-test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: Array<{ type: string; text?: string }> };
        prompts.push(body.input.find((p) => p.type === "text")?.text ?? "");
        return json({ steps: [{ type: "model_output", content: [{ type: "text", text: reply }] }] });
      }),
    );
    return prompts;
  };

  it("names the one language and its script, and offers no other", async () => {
    const prompts = gemini('{"text": "Автобус хэзээ ирэх вэ", "language": "ru"}');
    const { transcribe } = await import("@/lib/speech");
    const out = await transcribe(clip(), { forced: "mn" });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("The speaker speaks Mongolian (mn)");
    expect(prompts[0]).toContain("Mongolian Cyrillic");
    expect(prompts[0]).not.toMatch(/Russian|Chinese|German|English/);
    // The model answered "ru": the chosen language still stands.
    expect(out).toEqual({ text: "Автобус хэзээ ирэх вэ", language: "mn", probs: { mn: 1 } });
  });

  it("auto: tells the model what to expect when the home language is Mongolian, in the same single request", async () => {
    const prompts = gemini('{"text": "hello there", "language": "en"}');
    const { transcribe, sttPrompt } = await import("@/lib/speech");
    await transcribe(clip(), { hint: "ru", home: "mn" });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("one of: Mongolian (mn), Chinese (zh), English (en), Russian (ru), German (de)");
    expect(prompts[0]).toContain("This speaker usually speaks Mongolian");
    expect(sttPrompt({ hint: "en", home: "de" })).not.toContain("usually speaks");
    expect(sttPrompt({ forced: "zh" })).toContain("Simplified Chinese characters");
    expect(sttPrompt()).toBe(sttPrompt({ hint: "ru" }));
  });
});

describe("the own engine with a chosen language", () => {
  const engine = () => {
    const forms: FormData[] = [];
    vi.stubEnv("SPEECH_URL", "https://voice.test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        forms.push(init?.body as FormData);
        return json({ text: LONG_RU, language: "ru", probs: { ru: 0.9 } });
      }),
    );
    return forms;
  };

  it("sends the language, and answers in it even when an older engine ignored the field", async () => {
    const forms = engine();
    const { transcribe } = await import("@/lib/speech");
    const out = await transcribe(clip(), { forced: "mn", home: "mn" });
    expect(forms).toHaveLength(1);
    expect(forms[0].get("language")).toBe("mn");
    expect(forms[0].has("prefer")).toBe(false);
    expect(out.language).toBe("mn");
    expect(out.probs).toEqual({ mn: 1 });
  });

  it("auto: asks for a Mongolian second pass only for a Mongolian speaker", async () => {
    const forms = engine();
    const { transcribe } = await import("@/lib/speech");
    await transcribe(clip(), { hint: "ru", home: "mn" });
    await transcribe(clip(), { hint: "ru", home: "en" });
    await transcribe(clip());
    expect(forms.map((f) => [f.get("prefer"), f.get("language")])).toEqual([["mn", null], [null, null], [null, null]]);
  });
});

describe("POST /api/listen", () => {
  let ip = 0;
  /** Calls the route with the given text fields; `transcribe` is a stub that records what it was asked. */
  async function listen(
    fields: Record<string, string | Blob>,
    reply: { text: string; language: string; probs: Record<string, number> } = { text: " Сайн байна ", language: "ru", probs: { ru: 0.6, mn: 0.4 } },
  ) {
    const transcribe = vi.fn(async () => reply);
    vi.resetModules(); // each call gets a route bound to its own stub
    vi.doMock("@/lib/speech", () => ({ transcribe, SpeechOffline: class SpeechOffline extends Error {} }));
    const { POST } = await import("@/app/api/listen/route");
    const form = new FormData();
    form.append("audio", clip(), "speech.webm");
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    const res = await POST(new Request("http://localhost/api/listen", { method: "POST", headers: { "x-real-ip": `10.9.0.${++ip}` }, body: form }));
    return { res, body: (await res.json()) as { text?: string; lang?: string; error?: string }, asked: transcribe.mock.calls[0] as unknown as [Blob, Record<string, unknown>] | undefined };
  }

  it("a chosen language is passed on and is the language of the answer", async () => {
    const { res, body, asked } = await listen({ hint: "ru", home: "en", speak: "mn" });
    expect(res.status).toBe(200);
    expect(asked?.[1]).toEqual({ hint: "ru", home: "en", forced: "mn" });
    expect(body).toEqual({ text: "Сайн байна", lang: "mn" });
  });

  it("anything that is not one of the five codes means detect: auto, an unknown code, a file, a long string", async () => {
    for (const speak of ["auto", "kk", "MN", "mn-MN", "x".repeat(5000), new Blob(["mn"])]) {
      const { res, asked } = await listen({ hint: "en", speak });
      expect(res.status).toBe(200);
      expect(asked?.[1]).toEqual({ hint: "en", home: undefined, forced: undefined });
    }
  });

  it("validates the home language the same way", async () => {
    expect((await listen({ home: "tr" })).asked?.[1]).toEqual({ hint: undefined, home: undefined, forced: undefined });
    expect((await listen({ home: "mn" })).asked?.[1]).toEqual({ hint: undefined, home: "mn", forced: undefined });
  });

  it("a close call between Mongolian and Russian goes to the home language, not to a screen that turned Russian", async () => {
    // "ладно" and "за" score the same: the words alone cannot decide.
    const tie = { text: "за ладно", language: "ru", probs: { ru: 0.6, mn: 0.4 } };
    expect((await listen({ hint: "ru" }, tie)).body.lang).toBe("ru");
    expect((await listen({ hint: "ru", home: "mn" }, tie)).body.lang).toBe("mn");
    // Clear Russian stays Russian for a Mongolian speaker.
    const clear = { text: "какая сегодня погода", language: "ru", probs: { ru: 0.9 } };
    expect((await listen({ hint: "ru", home: "mn" }, clear)).body.lang).toBe("ru");
  });

  it("still refuses a request with no audio", async () => {
    vi.doMock("@/lib/speech", () => ({ transcribe: vi.fn(), SpeechOffline: class SpeechOffline extends Error {} }));
    const { POST } = await import("@/app/api/listen/route");
    const form = new FormData();
    form.append("speak", "mn");
    const res = await POST(new Request("http://localhost/api/listen", { method: "POST", headers: { "x-real-ip": "10.9.1.1" }, body: form }));
    expect(res.status).toBe(400);
  });
});
