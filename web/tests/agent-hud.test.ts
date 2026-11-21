// The agent as an instrument: the panel's header, the thread drawn as a console, and the composer as
// a command line. Rendered on the server, so every assertion is about the resting state: what a page
// without JavaScript, reduced motion and Calm mode show.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createElement, type ComponentProps, type FunctionComponent } from "react";
import { renderToString } from "react-dom/server";
import { Composer, composerMode } from "@/components/aspire/Composer";
import { MessageList, type ChatMessage } from "@/components/aspire/MessageList";
import { AgentPanel } from "@/components/v6/AgentPanel";
import { LANGS } from "@/lib/lang";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper over many prop shapes
const html = <P,>(c: FunctionComponent<P>, props: P) => renderToString(createElement(c as FunctionComponent<any>, props as any));
const noop = () => {};
const src = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const SYMBOLS = /[\u{2190}-\u{21FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]|\p{Extended_Pictographic}/u;
const DASHES = /[–—]/;

const panel = (props: Partial<ComponentProps<typeof AgentPanel>> = {}) =>
  html(AgentPanel, {
    lang: "en",
    orb: createElement("div", { id: "orb" }),
    messages: createElement("div", { id: "thread" }),
    composer: createElement("div", { id: "composer" }),
    ...props,
  });

const question: ChatMessage = { id: "q1", role: "user", text: "Will it rain today?", lang: "en" };
const reply: ChatMessage = {
  id: "r1",
  role: "assistant",
  text: "No rain today, sir.",
  lang: "en",
  steps: [
    { tool: "get_weather", label: "Weather", ok: true },
    { tool: "get_news", label: "News", ok: false },
    { tool: "web_search", label: "Web search", ok: false, pending: true },
  ],
  sources: [{ title: "Forecast office", url: "https://example.org/forecast" }],
};
const thread = (props: Partial<ComponentProps<typeof MessageList>> = {}) =>
  html(MessageList, { messages: [question, reply], lang: "en", busy: false, thinking: false, webhooks: {}, onReplay: noop, onRetry: noop, onOpenConnections: noop, ...props });

const composer = (props: Partial<ComponentProps<typeof Composer>> = {}) =>
  html(Composer, { phase: "idle", draft: "", onDraft: noop, onSubmit: noop, onMic: noop, onPhoto: noop, level: () => 0, lang: "en", ...props });

describe("AgentPanel header", () => {
  it("is the instrument header: the orange mark, the name, the role as a mono tag, square hairline buttons", () => {
    const out = panel({ voice: { on: true, label: "Spoken answers", hint: "On", onToggle: noop }, onExpand: noop, index: "008" });
    expect(out).toMatch(/<aside aria-label="Aspire, Your city agent" class="hud-panel v6-card flex min-h-0 flex-col gap-4">/);
    expect(out).toMatch(/<h2 data-ag-boot="true" class="hud-label ag-name"><span aria-hidden="true" class="hud-slash">\/\/<\/span><span class="sr-only">Aspire<\/span><\/h2>/);
    expect(out).toContain('<span class="hud-tag ag-tag">Your city agent</span>');
    // The spoken answers switch keeps its one name; its state is aria-pressed.
    expect(out).toMatch(/<button type="button" aria-label="Spoken answers" aria-pressed="true" title="On" data-square="true" class="hud-btn ag-voice">/);
    expect(out).toMatch(/<button type="button" aria-label="Expand" aria-pressed="false" data-square="true" class="hud-btn">/);
    expect(out).toContain('<span aria-hidden="true" class="hud-index">008</span>');
    // Roomy: the orb stands on its own row, between the two halves of the sighting line.
    expect(out).toMatch(/<div data-ag-boot="true" class="ag-stage">.*<span aria-hidden="true" data-side="left" class="ag-axis"><\/span><span aria-hidden="true" data-side="right" class="ag-axis"><\/span><div id="orb"><\/div><\/div>/);
  });

  it("compact: the orb moves into the header and the state word takes the place of the role, hidden from assistive technology", () => {
    const out = panel({ compact: true, status: "Thinking" });
    expect(out).toMatch(/<header class="ag-head"><span aria-hidden="true" class="ag-head-rule"><\/span><div class="ag-orb"><div id="orb"><\/div><\/div>/);
    expect(out).toMatch(/<span aria-hidden="true" data-state="true" class="hud-tag ag-tag"><span class="hud-decode"><span class="hud-decode-text">Thinking<\/span>/);
    expect(out).not.toContain("ag-stage");
    expect(out).not.toContain("Your city agent</span>");
  });

  it("holds the switch off without disabling it, and shows no index or expand button unless given", () => {
    const out = panel({ voice: { on: false, label: "Spoken answers", hint: "Off", disabled: true, onToggle: noop } });
    expect(out).toMatch(/aria-label="Spoken answers" aria-pressed="false" aria-disabled="true"/);
    expect(out).not.toMatch(/<button[^>]* disabled=""/);
    expect(out).not.toContain("hud-index");
    expect(out).not.toContain('aria-label="Expand"');
  });
});

describe("MessageList as a console", () => {
  it("writes the question as it was entered at the prompt, in a box of its own", () => {
    expect(thread()).toMatch(/<p class="ag-you"><span class="sr-only">You(<!-- -->)?: <\/span><span aria-hidden="true" class="ag-mark">&gt;<\/span>Will it rain today\?<\/p>/);
  });

  it("puts an answer under a rule and a numbered label line, and never wraps or hides its words", () => {
    const out = thread();
    expect(out).toMatch(/<div class="ag-reply"><span aria-hidden="true" class="ag-reply-rule"><\/span><span class="sr-only">Aspire: <\/span><div class="ag-reply-head">/);
    // The label line is decoration (the speaker is named just before it). A reply that was already
    // there carries its letter only (the panels own the three-digit numbers): no arrival time is
    // invented for it, and the label is plain text (a clock time never shows scrambled glyphs).
    expect(out).toMatch(/<span aria-hidden="true" class="hud-label ag-stamp"><span class="hud-slash">\/\/<\/span><span class="hud-index num">A\.<\/span><span class="ag-stamp-bar"><\/span><\/span>/);
    // The paragraph holds the bare text and nothing else: no wrapper, no overlay, no per-character spans.
    expect(out).toMatch(/<p lang="en" class="max-w-\[65ch\] whitespace-pre-line \[overflow-wrap:anywhere\] text-ink">No rain today, sir\.<\/p>/);
    // Replies are lettered in order.
    const two = thread({ messages: [question, reply, { ...question, id: "q2" }, { ...reply, id: "r2" }] });
    expect([...two.matchAll(/<span class="hud-index num">([A-Z])\.<\/span>/g)].map((m) => m[1])).toEqual(["A", "B"]);
  });

  it("lists the tools as a checklist: a box, a drawn mark for done or failed, the tick strip while one runs, and the state in words", () => {
    const out = thread();
    expect(out).toContain('<ul aria-label="Steps taken" class="ag-tools">');
    const rows = [...out.matchAll(/<li class="ag-tool" data-state="(\w+)">(.*?)<\/li>/g)].map((m) => ({ state: m[1], body: m[2] }));
    expect(rows.map((r) => r.state)).toEqual(["done", "failed", "working"]);
    for (const r of rows) expect(r.body).toMatch(/^<svg aria-hidden="true" focusable="false" viewBox="0 0 16 16" fill="none" class="ag-check"><rect /);
    // A mark is one path of length one, so it can be drawn in; a running tool has no mark yet.
    expect(rows[0].body).toMatch(/<path d="[^"]+" pathLength="1"><\/path><\/svg><span class="ag-tool-name">Weather<\/span><span class="sr-only">done<\/span>$/);
    expect(rows[1].body).toMatch(/<path d="[^"]+" pathLength="1"><\/path><\/svg><span class="ag-tool-name">News<\/span><span class="sr-only">failed<\/span>$/);
    expect(rows[2].body).not.toContain("<path");
    expect(rows[2].body).toMatch(/<span class="ag-tool-name">Web search<\/span><span aria-hidden="true" class="hud-ticks ag-running">.*<span class="sr-only">working<\/span>$/);
  });

  it("keeps hear again, copy and retry as named square buttons, and the sources behind a summary", () => {
    const out = thread();
    for (const name of ["Hear again", "Copy", "Retry"]) {
      expect(out, name).toMatch(new RegExp(`<button type="button"( aria-disabled="true")? aria-label="${name}" title="${name}" data-square="true" class="hud-btn">`));
    }
    expect(out).toMatch(/<details class="ag-cites"><summary class="hud-readout">.*Sources(<!-- -->)? \((<!-- -->)?1(<!-- -->)?\)<\/summary>/);
    expect(out).toMatch(/<a href="https:\/\/example\.org\/forecast" target="_blank" rel="noopener noreferrer" class="ag-cite"><span>Forecast office<\/span>/);
    // Busy: the buttons stay focusable and say they are unavailable.
    expect(thread({ busy: true })).toMatch(/aria-disabled="true" aria-label="Hear again"/);
    // No replay handler (spoken answers off): no Hear again button, copy and retry stay.
    const silent = thread({ onReplay: undefined });
    expect(silent).not.toContain('aria-label="Hear again"');
    expect(silent).toContain('aria-label="Copy"');
  });

  it("an error keeps its retry, and the wait line shows the strip filling", () => {
    const failed = thread({ messages: [question, { id: "e1", role: "assistant", text: "The brain is offline.", lang: "en", error: true }] });
    expect(failed).toMatch(/<div class="ag-reply" data-error="true">/);
    expect(failed).toMatch(/<button type="button" class="hud-btn ag-wide self-start">.*Retry<\/button>/);
    const waiting = thread({ messages: [question], thinking: true });
    expect(waiting).toMatch(/class="ag-thinking"[^>]*><span aria-hidden="true" class="ag-sweep"><i><\/i><\/span><p class="text-body">One moment, sir\.<\/p><span aria-hidden="true" class="hud-ticks">/);
  });
});

describe("Composer as a command line", () => {
  it("is a solid hairline frame: prompt mark, the text box, a square camera button and the microphone as the one orange control", () => {
    const out = composer();
    expect(out).toMatch(/<form data-phase="idle" class="ag-cmd [^"]*has-\[textarea:focus-visible\]:outline-accent">/);
    expect(out).toContain('<span aria-hidden="true" class="ag-dash"><i></i><i></i><i></i><i></i></span>');
    expect(out).toContain('<div class="ag-cmd-row"><span aria-hidden="true" class="ag-mark">&gt;</span><textarea');
    expect(out).toMatch(/<textarea rows="1" enterKeyHint="send" placeholder="Type or tap the mic" aria-label="Type or tap the mic"/);
    expect(out).toMatch(/<button type="button" aria-label="Read a photo" title="Read a photo" data-square="true" class="hud-btn ag-photo shrink-0">/);
    expect(out).toMatch(/<button id="aspire-mic" type="button" aria-label="Start listening" class="ag-mic focus-visible:outline-ink">/);
    expect(out).toContain('<span aria-hidden="true" data-fill="accent" data-on="true" class="ag-mic-fill"></span><span aria-hidden="true" data-fill="line" class="ag-mic-fill"></span>');
    // Only the microphone is orange: no other fill in the frame carries the accent.
    expect(out.match(/data-fill="accent"/g)).toHaveLength(1);
    expect(out).not.toMatch(/bg-accent|text-accent/);
  });

  it("carries the level row at all times, forty bars, hidden from assistive technology", () => {
    for (const phase of ["idle", "listening", "thinking", "speaking"] as const) {
      const out = composer({ phase });
      expect(out, phase).toMatch(/<div class="ag-cmd-meter"><span aria-hidden="true" class="hud-bars ag-meter">(<i[^>]*><\/i>){40}<\/span>/);
    }
  });

  it("listening: the frame says so, the box is read only, the camera steps aside and the language and time show", () => {
    const out = composer({ phase: "listening", interim: "next bus" });
    expect(out).toMatch(/<form data-phase="listening"/);
    expect(out).toMatch(/<textarea readOnly="" rows="1" enterKeyHint="send" placeholder="Listening" aria-label="Listening"[^>]*>next bus<\/textarea>/);
    expect(out).not.toContain("ag-photo");
    expect(out).toMatch(/<button id="aspire-mic" type="button" aria-label="Stop" class="ag-mic focus-visible:outline-accent">/);
    expect(out).toMatch(/<span class="ag-cmd-readout"><span class="ag-lang">EN<\/span><span>00(<!-- -->)?:(<!-- -->)?00<\/span>/);
    expect(composer({ phase: "listening", lang: "mn" })).toContain('<span class="ag-lang">MN</span>');
  });

  it("keeps the one button's four jobs", () => {
    expect(composerMode("idle", "")).toBe("mic");
    expect(composerMode("idle", " hi ")).toBe("send");
    expect(composerMode("listening", "hi")).toBe("stop");
    expect(composerMode("thinking", "hi")).toBe("busy");
    expect(composerMode("speaking", "")).toBe("stop");
    expect(composerMode("speaking", "hi")).toBe("send");
    expect(composer({ draft: "hi" })).toMatch(/<button id="aspire-mic" type="submit" aria-label="Send" class="ag-mic/);
    expect(composer({ phase: "thinking" })).toMatch(/<button id="aspire-mic" type="button" aria-label="Thinking" aria-disabled="true" class="ag-mic/);
  });

  it("names its controls in all five languages, with no symbols", () => {
    for (const lang of LANGS) {
      const out = composer({ lang });
      expect(out, lang).toMatch(/<button id="aspire-mic" type="button" aria-label="[^"]+"/);
      expect(out.replace(/&gt;/g, ""), lang).not.toMatch(SYMBOLS);
    }
  });
});

describe("the agent's sources", () => {
  const files = ["components/v6/agent.css", "components/v6/AgentPanel.tsx", "components/aspire/MessageList.tsx", "components/aspire/Composer.tsx"];

  it("carry no long dashes and no pictographs, comments included", () => {
    for (const f of files) {
      const text = src(f);
      expect(text, f).not.toMatch(DASHES);
      // The tool tables name lucide icons, never glyphs; the one guard regex in MessageList lists ranges by escape.
      expect(text, f).not.toMatch(/\p{Extended_Pictographic}/u);
    }
  });

  it("moves only on transforms, opacity and clip-path, and every loop stops for reduced motion and Calm mode", () => {
    const css = src("components/v6/agent.css");
    const frames = [...css.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n  \}/g)].map((m) => m[1]);
    expect(frames.length).toBeGreaterThan(0);
    for (const body of frames) {
      const props = [...body.matchAll(/([a-z-]+):/g)].map((m) => m[1]);
      for (const p of props) expect(["transform", "opacity"]).toContain(p);
    }
    // Every running animation is declared inside the motion query and outside Calm mode.
    const outside = css.replace(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n  \}\n/g, "");
    expect(outside).not.toMatch(/animation(-name)?:/);
    const inside = css.match(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n  \}\n/g)?.join("") ?? "";
    for (const rule of inside.split("}\n").filter((r) => /animation/.test(r))) expect(rule).toContain(':root:not([data-calm="true"])');
  });

  it("the answer's words are never animated: the label line is plain, nothing decodes", () => {
    const list = src("components/aspire/MessageList.tsx");
    expect(list).toContain('<span className="hud-index num">{stamp}</span>');
    expect(list.match(/<Decode /g)).toBeNull();
    // The reveal of a reply by its first line stays as it was.
    expect(list).toContain("if (li instanceof HTMLElement) revealReply(li);");
  });
});
