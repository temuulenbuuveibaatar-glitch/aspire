"use client";

import { RotateCw, Volume2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Panel } from "@/components/v6/hud";
import { letterOf } from "@/components/v6/text";
import { deviceTimeZone, localDate, shouldBrief } from "@/lib/briefing-day";
import { detectTextLanguage, HTML_LANG, type Lang } from "@/lib/lang";
import type { Headline } from "@/lib/news";
import type { Reminder, Title } from "@/lib/tools/types";
import type { UI } from "@/lib/ui-text";

type T = (typeof UI)["en"];

export interface Briefing {
  text: string;
  /** null = mail not checked (Gmail not connected). */
  mailCount: number | null;
  /** Gmail is connected but Google refused access: show "Reconnect Gmail". */
  gmailError: boolean;
  lang: Lang;
  /** The headlines the briefing speaks, shown with their source and link (at most 3). */
  headlines?: Headline[];
}

/** Trust boundary: only well-formed headlines with an https link reach the card. */
const cleanHeadlines = (v: unknown): Headline[] =>
  (Array.isArray(v) ? v : [])
    .filter((h): h is Headline => !!h && typeof h.title === "string" && typeof h.source === "string" && typeof h.url === "string" && /^https:\/\//.test(h.url))
    .slice(0, 3);

/**
 * The morning briefing, drawn as the other instrument panels are: its name in mono at the left of
 * the header, the replay control at the right, corner brackets because it opens the day, and the
 * headlines it speaks as lettered rows.
 */
export function BriefingCard({
  text,
  t,
  onReplay,
  gmailError,
  onReconnect,
  headlines = [],
  lang = "en",
  newTab = "opens in a new tab",
  index,
}: {
  text: string;
  t: T;
  /** The panel's index as printed at the right of its header. */
  index?: string;
  /** The briefing's language: the hint for each headline's own language. */
  lang?: Lang;
  /** Said after each headline link ("opens in a new tab"), in the app's language. */
  newTab?: string;
  /** Omit to hide the "Hear again" button (spoken answers off). */
  onReplay?: () => void;
  headlines?: Headline[];
  /** Optional: show a "Reconnect Gmail" button (e.g. open Settings, then Connections). */
  gmailError?: boolean;
  onReconnect?: () => void;
}) {
  return (
    <Panel
      label={t.briefing}
      index={index}
      brackets
      reveal
      className="cd-chat"
      action={
        onReplay && (
          <button type="button" onClick={onReplay} aria-label={t.repeat} title={t.repeat} className="press hud-btn" data-square>
            <Volume2 className="size-5" aria-hidden />
          </button>
        )
      }
    >
      <p className="max-w-[65ch] text-reply text-ink">{text}</p>
      {headlines.length > 0 && (
        <ul className="cd-rows cd-shove">
          {headlines.map((h, i) => (
            <li key={h.url} className="hud-row" data-shift>
              <a href={h.url} target="_blank" rel="noopener noreferrer" className="press cd-row-link">
                <span aria-hidden className="hud-letter">{`${letterOf(i)}.`}</span>
                <span className="cd-news-text">
                  <span lang={HTML_LANG[detectTextLanguage(h.title, lang)]} className="line-clamp-2 text-body text-ink">
                    {h.title}
                  </span>
                  <span className="cd-caption">{h.source}</span>
                  <span className="sr-only">, {newTab}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {gmailError && onReconnect && (
        <button type="button" onClick={onReconnect} className="press hud-btn self-start">
          <RotateCw className="size-4" aria-hidden /> {t.reconnectGmail}
        </button>
      )}
    </Panel>
  );
}

/**
 * Plays the briefing on the first open of each local calendar day (the device's time zone).
 * `lastDate`/`setLastDate` = settings.lastBriefingDate (YYYY-MM-DD). Pass `ready: false` until the
 * device state has loaded from storage, so a stale "never briefed" doesn't trigger a second play.
 * `refresh()` fetches and speaks a new one (for a "Briefing" button).
 */
export function useDailyBriefing({
  lang,
  reminders,
  speak,
  lastDate,
  setLastDate,
  title,
  ready = true,
  city,
  location,
}: {
  lang: Lang;
  reminders: Reminder[];
  speak: (text: string, lang: Lang) => unknown;
  lastDate: string | undefined;
  setLastDate: (date: string) => void;
  title?: Title;
  ready?: boolean;
  /** The place name the live snapshot found (weather and air for the briefing). */
  city?: string | null;
  /** The rounded device position, only when the person shares location. */
  location?: () => Promise<{ lat: number; lng: number } | null | undefined>;
}): { briefing: Briefing | null; refresh: () => Promise<void> } {
  const [briefing, setBriefing] = useState<Briefing | null>(null);
  const started = useRef(false);
  // Latest values without re-running the daily effect when they change.
  const latest = useRef({ lang, reminders, speak, title, setLastDate, city, location });
  useEffect(() => {
    latest.current = { lang, reminders, speak, title, setLastDate, city, location };
  });

  const refresh = useCallback(async () => {
    const { lang: l, reminders: r, title: ti, city: c, location: loc } = latest.current;
    const position = loc ? await loc().catch(() => null) : null;
    const res = await fetch("/api/briefing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lang: l,
        reminders: r,
        title: ti,
        tz: deviceTimeZone(),
        ...(c ? { city: c } : {}),
        ...(position ? { location: position } : {}),
      }),
    }).catch(() => null);
    if (res?.status === 401) {
      window.location.replace("/login?next=/&expired=1");
      return;
    }
    if (!res?.ok) return;
    const data = (await res.json().catch(() => null)) as Omit<Briefing, "lang"> | null;
    if (!data || typeof data.text !== "string" || !data.text) return;
    setBriefing({ text: data.text, mailCount: data.mailCount ?? null, gmailError: data.gmailError === true, lang: l, headlines: cleanHeadlines(data.headlines) });
    // The day counts once the text is on screen, not when the voice has finished: a reload during
    // playback must not fetch and speak a second briefing. A play the browser blocked (no tap yet)
    // counts too: its notice asks for a tap, and the card keeps the text.
    latest.current.setLastDate(localDate(new Date()));
    await latest.current.speak(data.text, l);
  }, []);

  useEffect(() => {
    if (!ready || started.current || !shouldBrief(lastDate, new Date())) return;
    started.current = true;
    void refresh();
  }, [ready, lastDate, refresh]);

  return { briefing, refresh };
}
