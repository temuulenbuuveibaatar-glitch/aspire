// The instrument parts of the signed-in app (components/v6/hud): what the server renders is the
// finished state, the real words and figures are always in the markup and reachable by assistive
// technology, and nothing is armed to move on the server or in still mode.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { motionValue } from "motion/react";

// Still mode is a device setting: the tests switch it here.
const mode = vi.hoisted(() => ({ still: false }));
vi.mock("@/lib/display-prefs", async (original) => ({ ...(await original<typeof import("@/lib/display-prefs")>()), useStill: () => mode.still }));

import { Card } from "@/components/v6/Card";
import {
  Bars,
  Brackets,
  Decode,
  DECODE_MS,
  decodeFrame,
  decodeMs,
  Gauge,
  gaugeFill,
  LineReveal,
  Live,
  Magnetic,
  Odometer,
  Panel,
  readingChanged,
  Reveal,
  ScanOnChange,
  stillNow,
  TickStrip,
} from "@/components/v6/hud";
import { index3, letterOf, TYPE } from "@/components/v6/text";

const src = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8");
const html = (el: ReactElement) => renderToStaticMarkup(el);
const inStill = (el: ReactElement) => {
  mode.still = true;
  try {
    return html(el);
  } finally {
    mode.still = false;
  }
};
/** What a sighted reader sees: the markup without the screen-reader copy and without tags. */
const visible = (out: string) => out.replace(/<span class="sr-only">[^<]*<\/span>/g, "").replace(/<[^>]+>/g, "");
/** Attributes that only script sets, and only to start motion. */
const ARMED = /data-hud-(reveal|reveal-children|gauge|lines|decode|spot)\b|data-dir=|animation/;
/** An en dash or an em dash, built from their code points so this file holds neither. */
const LONG_DASH = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
const MINUS_NINE = "−9°";

describe("Odometer", () => {
  it("server-renders the plain value, once for the eye and once for assistive technology", () => {
    const out = html(h(Odometer, { value: MINUS_NINE }));
    expect(out).toContain(`<span class="sr-only">${MINUS_NINE}</span>`);
    expect(out).toContain('<span aria-hidden="true" class="hud-odo-row">');
    expect(visible(out)).toBe(MINUS_NINE);
    expect(visible(html(h(Odometer, { value: 57 })))).toBe("57");
    expect(visible(html(h(Odometer, { value: "20:26:07" })))).toBe("20:26:07");
  });

  it("a label replaces the bare figure for assistive technology only", () => {
    const out = html(h(Odometer, { value: 57, label: "Air quality 57" }));
    expect(out).toContain('<span class="sr-only">Air quality 57</span>');
    expect(visible(out)).toBe("57");
  });

  it("digits sit in cells counted from the right, with empty ghosts at rest; other characters stay plain", () => {
    const out = html(h(Odometer, { value: "12:05" }));
    expect(out.match(/class="hud-odo-cell"/g)).toHaveLength(4);
    expect(out.match(/data-place="(\d)"/g)).toEqual(['data-place="4"', 'data-place="3"', 'data-place="1"', 'data-place="0"']);
    expect(out).toContain('<span class="hud-odo-sep">:</span>');
    expect(out.match(/<span class="hud-odo-ghost hud-odo-old"><\/span>/g)).toHaveLength(4);
    expect(out.match(/<span class="hud-odo-ghost hud-odo-next"><\/span>/g)).toHaveLength(4);
  });

  it("rollOnMount changes nothing in the markup: the roll is added after it, by script", () => {
    expect(html(h(Odometer, { value: 57, rollOnMount: true }))).toBe(html(h(Odometer, { value: 57 })));
  });
});

describe("Decode", () => {
  const text = "Station online · 12 buses";

  it("the final text is the element's text before play and after it", () => {
    const before = html(h(Decode, { text, play: false }));
    const after = html(h(Decode, { text, play: true }));
    expect(before).toBe(after);
    expect(before).toContain(`<span class="hud-decode-text">${text}</span>`);
    // The scramble's overlay is empty at rest and never read aloud.
    expect(before).toContain('<span aria-hidden="true" class="hud-decode-fx"></span>');
    expect(before).not.toContain("data-hud-decode");
    expect(visible(before)).toBe(text);
  });

  it("a frame keeps the settled part, the length, the spaces and the punctuation; the last frame is the text", () => {
    const mid = decodeFrame(text, 7, 3);
    expect(mid.slice(0, 7)).toBe(text.slice(0, 7));
    expect(mid).not.toBe(text);
    expect(Array.from(mid)).toHaveLength(Array.from(text).length);
    expect(mid.replace(/[^ ·]/g, "x")).toBe(text.replace(/[^ ·]/g, "x"));
    expect(decodeFrame(text, Array.from(text).length, 9)).toBe(text);
    expect(decodeFrame(text, Infinity, 0)).toBe(text);
    // Chinese has no stand-ins: it is never scrambled.
    expect(decodeFrame("实时路况", 0, 5)).toBe("实时路况");
  });

  it("settles in under 600 ms whatever the length", () => {
    expect(DECODE_MS).toBeLessThan(600);
    for (const n of [0, 1, 12, 80, 5000]) expect(decodeMs(n)).toBeLessThanOrEqual(DECODE_MS);
    expect(decodeMs(4)).toBeLessThan(decodeMs(12));
  });
});

describe("Gauge", () => {
  it("clamps a value outside its range and draws no arc without a reading", () => {
    expect(gaugeFill(150, 0, 100)).toBe(1);
    expect(gaugeFill(-5, 0, 100)).toBe(0);
    expect(gaugeFill(50, 0, 100)).toBe(0.5);
    expect(gaugeFill(-10, -40, 40)).toBe(0.375);
    for (const none of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) expect(gaugeFill(none, 0, 100)).toBeNull();
    expect(gaugeFill(5, 10, 10)).toBeNull();

    expect(html(h(Gauge, { value: 150 }))).toContain('style="--hud-fill:1"');
    expect(html(h(Gauge, { value: -5 }))).toContain('style="--hud-fill:0"');
    expect(html(h(Gauge, { value: 57, max: 500 }))).toContain('style="--hud-fill:0.114"');
    const empty = html(h(Gauge, { value: null }));
    expect(empty).toContain("hud-gauge-ring");
    expect(empty).not.toContain("hud-arc");
    expect(empty).not.toContain("--hud-fill");
  });

  it("is one named image with its value, and keeps its children in the centre", () => {
    const out = html(h(Gauge, { value: 57, max: 500, label: "Air quality" }, h("b", null, "57")));
    expect(out).toMatch(/^<div class="hud-gauge" role="img" aria-label="Air quality: 57"/);
    expect(out).toContain('<div class="hud-gauge-core"><b>57</b></div>');
    expect(html(h(Gauge, { value: 57, label: "Air quality", valueText: "57, moderate" }))).toContain('aria-label="Air quality: 57, moderate"');
    expect(html(h(Gauge, { value: null, label: "Air quality" }))).toContain('aria-label="Air quality"');
    // Without a label the drawing is hidden and the children are read as they are.
    const bare = html(h(Gauge, { value: 57 }, "57"));
    expect(bare).not.toContain("role=");
    expect(bare.match(/<svg[^>]*aria-hidden="true"/g)).toHaveLength(2);
  });

  it("draws the same ring as the opening page's gauge", () => {
    const ours = html(h(Gauge, { value: null }));
    const theirs = src("components/landing/story/Gauge.tsx");
    for (const shape of ['r="98.5"', 'd="M0 -98.5V-82M0 98.5V82M-98.5 0H-82M98.5 0H82"', 'd="M-4.5 0H4.5M0 -4.5V4.5"']) {
      expect(ours).toContain(shape);
      expect(theirs).toContain(shape);
    }
  });
});

describe("ScanOnChange", () => {
  it("does nothing on mount: a first reading is not a change", () => {
    expect(readingChanged(null, { key: "erdenet", age: 4 })).toBe(false);
    expect(readingChanged(null, { key: undefined, age: undefined })).toBe(false);
    // At rest the line is an empty, hidden box with nothing set to run.
    const out = html(h(ScanOnChange, { watch: "erdenet" }));
    expect(out).toBe('<span aria-hidden="true" class="hud-scan" data-axis="x"><i></i></span>');
    expect(out).not.toMatch(ARMED);
  });

  it("a changed key or a fresher reading is a change; a growing age is not", () => {
    expect(readingChanged({ key: "erdenet", age: 4 }, { key: "london", age: 4 })).toBe(true);
    expect(readingChanged({ key: 1, age: 60 }, { key: 1, age: 2 })).toBe(true);
    expect(readingChanged({ key: 1, age: 60 }, { key: 1, age: 61 })).toBe(false);
    expect(readingChanged({ key: 1, age: 60 }, { key: 1, age: 60 })).toBe(false);
    // A clock that steps back by a second is jitter, not news.
    expect(readingChanged({ key: 1, age: 60 }, { key: 1, age: 59 })).toBe(false);
    expect(readingChanged({ key: 1, age: null }, { key: 1, age: 3 })).toBe(false);
  });
});

describe("Panel", () => {
  it("is a section named by its label, with the index at the right of the header", () => {
    const out = html(h(Panel, { label: "Traffic", index: "003" }, h("p", null, "body")));
    const id = /<section aria-labelledby="([^"]+)" class="hud-panel">/.exec(out)?.[1];
    expect(id).toBeTruthy();
    expect(out).toContain(`<h2 id="${id}" class="hud-label"><span aria-hidden="true" class="hud-slash">//</span><span class="hud-label-text">Traffic</span></h2>`);
    expect(out).toContain('<div class="hud-panel-tools"><span aria-hidden="true" class="hud-index">003</span></div>');
    expect(out).toContain("<p>body</p>");
    expect(out).not.toContain("hud-brackets");
  });

  it("takes an action, a live dot, brackets, another heading level and its own aria-label", () => {
    const out = html(h(Panel, { label: "Transit", action: h("button", { type: "button" }, "Routes"), live: true, brackets: true, heading: "h3", as: "article" }));
    expect(out).toMatch(/^<article aria-labelledby=/);
    expect(out).toMatch(/<h3 id="[^"]+" class="hud-label">/);
    expect(out).toContain('<div class="hud-panel-tools"><button type="button">Routes</button></div>');
    expect(out).toContain('<span aria-hidden="true" class="hud-live"></span>');
    expect(out).toContain('<span aria-hidden="true" class="hud-brackets"><i></i><i></i><i></i><i></i></span>');
    const named = html(h(Panel, { label: "Transit", "aria-label": "Nearby transit" }));
    expect(named).toContain('aria-label="Nearby transit"');
    expect(named).not.toContain("aria-labelledby");
    // No action and no index: no empty tools box.
    expect(named).not.toContain("hud-panel-tools");
  });
});

describe("Card takes the panel's shape", () => {
  it("prints a string index, keeps a number as entrance order only, and stays a focusable section", () => {
    const out = html(h(Card, { title: "Air quality", icon: h("svg"), lang: "en", index: "006", children: "kept" }));
    expect(out).toMatch(/<section data-state="ready" tabindex="-1" aria-labelledby="[^"]+" class="hud-panel v6-card hud-cv">/);
    expect(out).toContain('<span class="hud-label-text">Air quality</span>');
    expect(out).toContain('<span aria-hidden="true" class="hud-index">006</span>');
    expect(out).toContain("kept");
    // The header's mark stands where the icon was.
    expect(out).not.toContain("<svg");
    const old = html(h(Card, { title: "Air quality", icon: null, lang: "en", index: 3 }));
    expect(old).not.toContain("hud-index");
  });

  it("a live source shows the dot and keeps the word for screen readers; other kinds print their word", () => {
    const live = html(h(Card, { title: "X", icon: null, lang: "en", prov: { source: "S", ageS: 29, kind: "live" } }));
    expect(live).toMatch(/<p class="[^"]*\breadout\b[^"]*" data-prov="live"><span aria-hidden="true" class="hud-live v6-live-dot[^"]*"><\/span><span class="shrink-0 sr-only">Live<\/span><span class="num shrink-0">29 sec\. ago<\/span>/);
    const forecast = html(h(Card, { title: "X", icon: null, lang: "en", prov: { source: "Google", ageS: 240, kind: "forecast" } }));
    expect(forecast).toContain('<span class="shrink-0">Forecast</span><span aria-hidden="true">·</span>');
    expect(forecast).not.toContain("hud-live");
  });
});

describe("still mode and the server: every part is in its final state", () => {
  const level = motionValue(0.9);
  const parts: [string, ReactElement][] = [
    ["Panel", h(Panel, { label: "Traffic", index: "003", live: true, brackets: true, reveal: 120, age: 4 }, "body")],
    ["Odometer", h(Odometer, { value: "20:26:07", rollOnMount: true })],
    ["Decode", h(Decode, { text: "Station online" })],
    ["Gauge", h(Gauge, { value: 57, max: 500, label: "Air quality" }, "57")],
    ["Reveal", h(Reveal, { stagger: true, delay: 80 }, h("p", null, "one"), h("p", null, "two"))],
    ["LineReveal", h(LineReveal, { as: "h2", lines: ["Your city.", "In the moment."] })],
    ["Brackets", h(Brackets)],
    ["ScanOnChange", h(ScanOnChange, { watch: 1, axis: "y" })],
    ["TickStrip", h(TickStrip, { progress: 0.25 })],
    ["Bars", h(Bars, { level: 0.5, count: 4 })],
    ["Live", h(Live, { pulseKey: 1 })],
    ["Magnetic", h(Magnetic, null, h("button", { type: "button" }, "Open city map"))],
  ];

  it.each(parts)("%s renders the same finished markup with motion on and off, with nothing armed", (_name, el) => {
    const moving = html(el);
    const still = inStill(el);
    expect(still).toBe(moving);
    expect(still).not.toMatch(ARMED);
  });

  it("the finished states are the readable ones", () => {
    expect(visible(inStill(parts[1][1]))).toBe("20:26:07");
    expect(visible(inStill(parts[2][1]))).toBe("Station online");
    expect(inStill(parts[3][1])).toContain("--hud-fill:0.114");
    expect(inStill(parts[4][1])).toBe('<div class="hud-reveal"><p>one</p><p>two</p></div>');
    expect(inStill(parts[5][1])).toBe(
      '<h2 class="hud-lines"><span class="hud-line"><span class="hud-line-in">Your city.</span></span><span class="hud-line"><span class="hud-line-in">In the moment.</span></span></h2>',
    );
    expect(inStill(parts[11][1])).toContain('<button type="button">Open city map</button>');
  });

  it("the tick strip shows its progress with two transforms and names itself when asked", () => {
    const out = inStill(h(TickStrip, { progress: 0.25 }));
    expect(out).toMatch(/^<span aria-hidden="true" class="hud-ticks">/);
    expect(out).toMatch(/class="hud-ticks-window" style="transform:translateX\(-75%\)/);
    expect(out).toMatch(/class="hud-ticks-fill" style="transform:translateX\(75%\)/);
    expect(inStill(h(TickStrip, { progress: 7 }))).toMatch(/hud-ticks-window" style="transform:(none|translateX\(0%\))/);
    const named = html(h(TickStrip, { progress: 0.25, label: "Searching" }));
    expect(named).toMatch(/role="progressbar" aria-label="Searching" aria-valuemin="0" aria-valuemax="100" aria-valuenow="25"/);
  });

  it("bars follow a level, and rest at half height in still mode when the level is a moving value", () => {
    const scales = (out: string) => (out.match(/scaleY\(([\d.]+)\)/g) ?? []).map((s) => Number(s.slice(7, -1)));
    const loud = scales(html(h(Bars, { level, count: 6 })));
    const rest = scales(inStill(h(Bars, { level, count: 6 })));
    expect(loud).toHaveLength(6);
    expect(rest).toHaveLength(6);
    loud.forEach((s, i) => expect(s).toBeGreaterThan(rest[i]));
    for (const s of [...loud, ...rest]) {
      expect(s).toBeGreaterThanOrEqual(0.08);
      expect(s).toBeLessThanOrEqual(1);
    }
    expect(html(h(Bars, { level: 0.5 })).match(/<i /g)).toHaveLength(16);
    expect(html(h(Bars, { level: 0.5 }))).toMatch(/^<span aria-hidden="true" class="hud-bars">/);
  });

  it("without a window there is no motion at all", () => {
    expect(stillNow()).toBe(true);
    expect(html(h(Live, { on: false }))).toBe("");
  });
});

describe("the look's small marks and its stylesheet", () => {
  it("indices have three digits and rows are lettered", () => {
    expect([1, 7, 42, 1234, -3, Number.NaN].map(index3)).toEqual(["001", "007", "042", "1234", "000", "000"]);
    expect([0, 1, 25, 26].map(letterOf)).toEqual(["A", "B", "Z", "A"]);
    expect(Object.keys(TYPE)).toEqual(["label", "value", "figure", "giant", "headline"]);
  });

  it("hud.css only styles its own classes, and the kit's files carry no long dashes", () => {
    const css = src("components/v6/hud.css");
    const classes = new Set(css.replace(/\/\*[\s\S]*?\*\//g, "").match(/\.[a-z][\w-]*(?=[^{}]*\{)/g) ?? []);
    expect([...classes].filter((c) => !c.startsWith(".hud-") && c !== ".v6-card" && c !== ".v6-live-dot")).toEqual([]);
    expect(css).not.toMatch(/\.lp-|\.st-|\.bn-/);
    for (const file of ["components/v6/hud.css", "components/v6/hud.tsx", "components/v6/Card.tsx", "tests/hud-kit.test.ts"]) {
      expect(src(file)).not.toMatch(LONG_DASH);
    }
  });

  it("globals.css gained the hairline tokens and kept the ones the opening page uses", () => {
    const css = src("app/globals.css");
    expect(css).toContain("--color-hair: rgb(221 221 221 / 0.14);");
    expect(css).toContain("--color-hair-strong: rgb(221 221 221 / 0.26);");
    for (const kept of ["--color-bg: #050505;", "--color-accent: #fc4f00;", "--color-ink: #dddddd;", "--ease-quart: cubic-bezier(0.25, 1, 0.5, 1);", "--color-live: #5be3a4;"]) expect(css).toContain(kept);
    expect(css.match(/@utility (\w+)/g)).toEqual(["@utility num", "@utility numeral", "@utility readout", "@utility figure"]);
  });
});
