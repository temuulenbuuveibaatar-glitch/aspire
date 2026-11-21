// The cards are instrument panels: a mono label, one subject, one orange control. These tests pin
// that shape for the cards an answer brings into the chat, the words the city cards use, and the
// rules of cards.css that keep motion free and optional.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createElement, type FunctionComponent } from "react";
import { renderToString } from "react-dom/server";
import { ActionCard } from "@/components/aspire/ActionCard";
import { BriefingCard } from "@/components/aspire/BriefingCard";
import { MediaCard } from "@/components/aspire/MediaCard";
import { OpenAppCard } from "@/components/aspire/OpenAppCard";
import { TaskCard } from "@/components/aspire/TaskCard";
import { Counted } from "@/components/v6/TrafficCard";
import { fill } from "@/components/v6/text";
import { LANGS } from "@/lib/lang";
import { UI } from "@/lib/ui-text";

const src = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8");
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper over many prop shapes
const html = <P,>(c: FunctionComponent<P>, props: P) => renderToString(createElement(c as FunctionComponent<any>, props as any));
const noop = () => {};
const action = (a: object, extra: object = {}) => html(ActionCard, { action: a, t: UI.en, webhooks: {}, onOpenConnections: noop, ...extra } as never);

const FILES = [
  "components/v6/TrafficCard.tsx",
  "components/v6/TransitCard.tsx",
  "components/v6/cards.css",
  "components/aspire/NewsStrip.tsx",
  "components/aspire/BriefingCard.tsx",
  "components/aspire/TaskCard.tsx",
  "components/aspire/MediaCard.tsx",
  "components/aspire/OpenAppCard.tsx",
  "components/aspire/ActionCard.tsx",
];

describe("card words", () => {
  it("the city cards have their words in all five languages, and none says live", () => {
    const live = /live|шууд|实时|онлайн/i;
    for (const lang of LANGS) {
      const c = UI[lang].cards;
      expect(Object.keys(c).sort()).toEqual(["busesOn", "cameras", "traffic"]);
      for (const s of Object.values(c)) {
        expect(s.trim()).not.toBe("");
        expect(s).not.toMatch(live);
      }
    }
    expect(fill(UI.en.cards.busesOn, { n: 1 }, "en")).toBe("bus on the map");
    expect(fill(UI.en.cards.busesOn, { n: 12 }, "en")).toBe("buses on the map");
    expect(fill(UI.ru.cards.busesOn, { n: 5 }, "ru")).toBe("автобусов на карте");
    expect(fill(UI.de.cards.busesOn, { n: 1 }, "de")).toBe("Bus auf der Karte");
  });

  it("no long dashes, arrows or emojis in the cards' source", () => {
    const bad = /[\u{2012}-\u{2015}\u{2190}-\u{21FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]|\p{Extended_Pictographic}/u;
    for (const f of FILES) expect(src(f).split("\n").filter((l) => bad.test(l)), f).toEqual([]);
  });
});

describe("a rolling phrase", () => {
  const one = (text: string, n: number) => renderToString(createElement(Counted, { text, n }));
  it("is read whole once; the pieces on screen are decoration", () => {
    const out = one("+6 min vs free flow", 6);
    expect(out).toContain('<span aria-hidden="true">+</span><span class="hud-odo"><span class="sr-only">+6 min vs free flow</span>');
    expect(out).toContain('<span aria-hidden="true"> min vs free flow</span>');
    // Cyrillic and Chinese phrases put the number elsewhere: the cut is at the number, wherever it is.
    expect(one("Насчитано машин: 42", 42)).toContain('<span aria-hidden="true">Насчитано машин: </span><span class="hud-odo"><span class="sr-only">Насчитано машин: 42</span>');
  });
  it("takes the number as a whole run of digits, and leaves a phrase without it alone", () => {
    // "6" is not the 6 inside 16.
    expect(one("16 of 6", 6)).toContain('<span aria-hidden="true">16 of </span>');
    expect(one("Leave now", 3)).toBe("Leave now");
    expect(one("minus", -3)).toBe("minus");
  });
});

describe("chat cards are instrument panels", () => {
  it("task: the kind is the label, the title is cut in, code sits in a hairline well, a form is hairline rows", () => {
    const code = html(TaskCard, { action: { type: "code", language: "html", title: "Page", code: "<b>hi</b>" }, lang: "en", index: "004" });
    expect(code).toMatch(/^<section aria-label="Code \/ html: Page" class="hud-panel cd-chat">/);
    expect(code).toContain('<span class="hud-label-text">Code / html</span>');
    expect(code).toContain('<span aria-hidden="true" class="hud-index">004</span>');
    expect(code).toContain('<p class="cd-title cd-wipe">Page</p>');
    expect(code).toMatch(/<pre class="cd-well [^"]*font-mono[^"]*" tabindex="0">/);
    expect((code.match(/<button type="button" class="press hud-btn">/g) ?? []).length).toBe(2);
    const form = html(TaskCard, { action: { type: "form", title: "Visa", fields: [{ label: "Name", value: "Bat" }, { label: "Passport", value: "" }] }, lang: "en" });
    expect((form.match(/<div class="hud-row cd-field">/g) ?? []).length).toBe(2);
    expect(form).not.toMatch(/class="(?:[^"]* )?hud(?: [^"]*)?"/);
  });

  it("media: what plays and from where is the label; the close control is a square hairline button", () => {
    const out = html(MediaCard, { action: { type: "video", videoId: "dQw4w9WgXcQ", title: "Cats", channel: "Chan" }, lang: "en", onClose: noop });
    expect(out).toMatch(/^<section aria-label="Video: Cats" class="hud-panel cd-chat">/);
    expect(out).toContain('<span class="hud-label-text">Video / YouTube</span>');
    expect(out).toContain('<button type="button" aria-label="Close" class="press hud-btn" data-square="true">');
    expect(out).toContain('class="cd-player aspect-video"');
    expect(out).not.toMatch(/class="(?:[^"]* )?hud(?: [^"]*)?"/);
  });

  it("open app: one orange button, the web fallback a hairline one", () => {
    const out = html(OpenAppCard, { action: { type: "open_app", id: "spotify", name: "Spotify", scheme: "spotify:search:queen", web: "https://open.spotify.com/search/queen" }, lang: "en" });
    expect(out).toMatch(/^<section aria-label="App: Spotify" class="hud-panel cd-chat">/);
    expect(out).toContain('<a href="spotify:search:queen" class="press hud-btn cd-wide" data-primary="true">');
    expect((out.match(/data-primary/g) ?? []).length).toBe(1);
    expect(out).toContain('<a href="https://open.spotify.com/search/queen" target="_blank" rel="noopener noreferrer" class="press hud-btn cd-wide">');
  });

  it("briefing: brackets, the replay control in the header, headlines as lettered rows", () => {
    const headlines = [
      { title: "First", source: "Reuters", url: "https://example.com/a", publishedAt: null, category: [] },
      { title: "Second", source: "AP", url: "https://example.com/b", publishedAt: null, category: [] },
    ];
    const out = html(BriefingCard, { text: "Good morning", t: UI.en, onReplay: noop, headlines, lang: "en" });
    expect(out).toMatch(/^<section aria-labelledby="[^"]+" class="hud-panel cd-chat"><span aria-hidden="true" class="hud-brackets">/);
    expect(out).toMatch(/<h2 id="[^"]+" class="hud-label"><span aria-hidden="true" class="hud-slash">\/\/<\/span><span class="hud-label-text">Briefing<\/span><\/h2>/);
    expect(out).toContain('<button type="button" aria-label="Hear again" title="Hear again" class="press hud-btn" data-square="true">');
    expect(out).toContain('<ul class="cd-rows cd-shove">');
    expect((out.match(/<li class="hud-row" data-shift="true">/g) ?? []).length).toBe(2);
    expect(out).toContain('<span aria-hidden="true" class="hud-letter">A.</span>');
    expect(out).toContain('<span aria-hidden="true" class="hud-letter">B.</span>');
  });

  it("call: the header says Call once; the button shows who and still reads 'Call: who'", () => {
    const out = action({ type: "call", number: "+97699112233", label: "Mom", known: false });
    expect(out).toContain('<span class="hud-label-text">Call</span>');
    expect(out).toContain('<a href="tel:+97699112233" class="press hud-btn cd-wide" data-primary="true">');
    expect(out).toContain('<span><span class="sr-only">Call<!-- -->: </span>Mom</span>');
    // No green button: the one loud colour is the orange.
    expect(out).not.toMatch(/bg-success|bg-accent/);
  });

  it("map: the whole card is one link, the route draws once, the index is printed", () => {
    const url = "https://www.google.com/maps/dir/?api=1&destination=Zaisan&travelmode=transit";
    const out = action({ type: "map", url, title: "Zaisan" }, { index: "002" });
    expect(out).toMatch(/^<a href="[^"]+" target="_blank" rel="noopener noreferrer" lang="en" class="press group hud-panel cd-map">/);
    expect((out.match(/<a /g) ?? []).length).toBe(1);
    expect((out.match(/pathLength="1" fill="none" class="cd-route-line stroke-accent"/g) ?? []).length).toBe(2);
    expect(out).toContain('<g class="cd-pin">');
    expect(out).toContain('<span class="hud-label-text">Directions</span>');
    expect(out).toContain('<span aria-hidden="true" class="hud-index">002</span>');
    expect(out).toContain('<p class="cd-title cd-wipe">Zaisan</p>');
    expect(out).toContain('<span class="hud-btn cd-wide mt-2" data-primary="true">');
    // No blue-tinted fade under the drawing any more: black, off-white and one orange.
    expect(out).not.toMatch(/rgb\(11_18_32|bg-linear/);
    // A walking route is dotted: the dots are simply there, only the band under them draws.
    const walk = action({ type: "map", url: url.replace("transit", "walking"), title: "Zaisan" });
    expect((walk.match(/class="cd-route-line/g) ?? []).length).toBe(1);
    expect(walk).toContain('stroke-dasharray="2 9"');
  });

  it("weather: the place is the label, the temperature the one figure, days as hairline rows", () => {
    const out = action({ type: "weather", place: "Erdenet", tempC: -9, feelsC: -15, kind: "cloudy", days: [{ date: "2026-11-21", minC: -18, maxC: -7, kind: "cloudy" }] });
    expect(out).toContain('<span class="hud-label-text">Erdenet</span>');
    expect(out).toContain('<span class="hud-odo hud-figure"><span class="sr-only">−9°</span>');
    expect(out).toContain('<p class="hud-readout" data-muted="true">Feels like −15°</p>');
    expect(out).toContain('<li class="hud-row cd-day">');
    expect(action({ type: "weather", place: "X", tempC: Number.NaN, kind: "clear" })).toBe("");
  });

  it("message: the channel is the label; an address keeps its own letter case", () => {
    const out = action({ type: "message", channel: "email", to: "Bat@Example.mn", subject: "Hello", text: "Body" });
    expect(out).toContain('<span class="hud-label-text">Email</span>');
    expect(out).toContain('<span class="tracking-normal normal-case">Bat@Example.mn</span>');
    expect(out).toContain('<p class="cd-title cd-wipe">Hello</p>');
    expect(out).toMatch(/<textarea rows="2" aria-label="Email" class="cd-textarea /);
    expect((out.match(/data-primary/g) ?? []).length).toBe(1);
  });
});

describe("the list rows and the stylesheet", () => {
  const css = src("components/v6/cards.css");

  it("news rows are lettered hairline rows that shift, part and wipe in; a refresh scans the panel", () => {
    const news = src("components/aspire/NewsStrip.tsx");
    expect(news).toContain('<StaggerRows as="ul" className="cd-rows cd-shove">');
    expect(news).toContain('<li key={`${i}-${h.url}`} className="hud-row" data-shift>');
    expect(news).toContain('<span aria-hidden className="hud-letter">{`${letterOf(i)}.`}</span>');
    expect(news).toContain('{headlines.length > 0 && <ScanOnChange watch={headlines.map((h) => h.url).join("|")} />}');
    // Phones get the rows without the stagger: two moving groups at a time there.
    expect(news).toMatch(/const phone = useMedia\(PHONE\);\s*return <Reveal \{\.\.\.props\} stagger off=\{phone\} \/>;/);
  });

  it("animations move only transform, opacity, clip-path and stroke offsets, and none loops", () => {
    const frames = [...css.matchAll(/@keyframes [a-z-]+ \{([\s\S]*?)\n  \}\n/g)].map((m) => m[1]);
    expect(frames.length).toBeGreaterThanOrEqual(6);
    for (const body of frames) {
      const props = [...body.matchAll(/^\s+([a-z-]+):/gm)].map((m) => m[1]);
      expect(props.filter((p) => !["transform", "opacity", "clip-path", "stroke-dashoffset"].includes(p))).toEqual([]);
    }
    expect(css).not.toMatch(/infinite|will-change|backdrop-filter|filter:/);
    // Transitions travel by translate, transform and colour only: nothing that lays the page out again.
    const moved = [...css.matchAll(/transition:\s*([^;]+);/g)].flatMap((m) => m[1].split(",").map((t) => t.trim().split(/\s+/)[0]));
    expect(moved.filter((p) => !["translate", "transform", "color", "border-color", "none"].includes(p))).toEqual([]);
  });

  it("every hover answer sits in a fine-pointer query, and still mode stops what travels", () => {
    // Two such queries: one inside the components layer (indented), one for the rules outside the layers.
    const inLayer = /^ {2}@media \(hover: hover\) and \(pointer: fine\) \{[\s\S]*?\n {2}\}\n/gm;
    const unlayered = /^@media \(hover: hover\) and \(pointer: fine\) \{[\s\S]*?\n\}\n/gm;
    expect((css.match(inLayer) ?? []).length).toBe(1);
    expect((css.match(unlayered) ?? []).length).toBe(1);
    expect(css.replace(inLayer, "").replace(unlayered, "")).not.toMatch(/:hover/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.cd-row-mark,\s*\.cd-shove > li \{\s*transition: none;\s*translate: none !important;/);
    expect(css).toContain(':root[data-calm="true"] :is(.cd-row-mark, .cd-shove > li) {');
    expect(css).toContain(':root[data-calm="true"] .cd-lettered > ul > li {');
  });

  it("a title at rest is plain text: the orange bar has no width until the cut plays", () => {
    expect(css).toMatch(/\.cd-wipe::after \{[^}]*transform: scaleX\(0\);[^}]*animation: cd-wipe-bar 180ms/);
    expect(css).toMatch(/@keyframes cd-wipe-bar \{\s*from \{\s*transform: scaleX\(1\);\s*\}\s*to \{\s*transform: scaleX\(0\);/);
  });
});
