"use client";

// The news card: 3-5 headlines from /api/news (newsdata.io), each with its source and how long ago it
// was published; a tap opens the article in a new tab. It uses the v6 card shell (components/v6/Card),
// so surface, spacing, title and states match the other cards. Headlines are shown as published, in
// the publisher's own language (marked with lang, so screen readers switch voice).
//
// The list is lettered (A. B. C. in orange), the title in the sans, the source and age as one mono
// line. The row under the pointer shifts 4 px and grows the orange rule; rows wipe in one after
// another when the headlines arrive, and one scan line crosses the panel when a refresh brings
// different ones.

import { Newspaper, RefreshCw } from "lucide-react";
import { useEffect, useState, type MouseEvent } from "react";
import { detectTextLanguage, HTML_LANG, type Lang } from "@/lib/lang";
import type { Headline } from "@/lib/news";
import { useMedia } from "@/lib/display-prefs";
import { Card } from "@/components/v6/Card";
import { Reveal, ScanOnChange, type RevealProps } from "@/components/v6/hud";
import { letterOf } from "@/components/v6/text";
import "@/components/v6/cards.css";

const PHONE = "(max-width: 47.99rem), (pointer: coarse)";

/**
 * A list whose rows wipe in one after another the first time it is seen. On a phone the rows are
 * simply there: the panel around them is already wiping in and its dial is sweeping, and a small
 * screen shows two moving groups at a time, not three. The traffic and transit cards use it too.
 */
export function StaggerRows(props: Omit<RevealProps, "stagger" | "off">) {
  const phone = useMedia(PHONE);
  return <Reveal {...props} stagger off={phone} />;
}

const TEXT: Record<Lang, { title: string; empty: string; unavailable: string; notConfigured: string; retry: string; newTab: string }> = {
  mn: {
    title: "Мэдээ",
    empty: "Одоогоор мэдээ алга.",
    unavailable: "Мэдээний үйлчилгээ одоо ажиллахгүй байна.",
    notConfigured: "Мэдээний үйлчилгээ тохируулагдаагүй байна.",
    retry: "Дахин оролдох",
    newTab: "шинэ цонхонд нээгдэнэ",
  },
  zh: {
    title: "新闻",
    empty: "暂时没有新闻。",
    unavailable: "新闻服务暂时不可用。",
    notConfigured: "新闻服务尚未设置。",
    retry: "重试",
    newTab: "在新标签页中打开",
  },
  en: {
    title: "News",
    empty: "No headlines right now.",
    unavailable: "The news service is unavailable right now.",
    notConfigured: "News is not set up yet.",
    retry: "Try again",
    newTab: "opens in a new tab",
  },
  ru: {
    title: "Новости",
    empty: "Пока нет новостей.",
    unavailable: "Сервис новостей сейчас недоступен.",
    notConfigured: "Новости ещё не настроены.",
    retry: "Повторить",
    newTab: "откроется в новой вкладке",
  },
  de: {
    title: "Nachrichten",
    empty: "Gerade keine Schlagzeilen.",
    unavailable: "Der Nachrichtendienst ist gerade nicht erreichbar.",
    notConfigured: "Nachrichten sind noch nicht eingerichtet.",
    retry: "Erneut versuchen",
    newTab: "öffnet in neuem Tab",
  },
};

type State = { status: "loading" } | { status: "ok"; headlines: Headline[] } | { status: "error"; notConfigured: boolean };

const REFRESH_MS = 30 * 60_000; // the server caches newsdata.io for an hour (free plan: 200 credits a day)

/** "5 min ago", "3 hr ago", "yesterday" in the person's language; "" without a date. */
export function ago(iso: string | null, lang: Lang, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return "";
  const min = Math.max(0, Math.round((now - t) / 60_000));
  const rtf = new Intl.RelativeTimeFormat(HTML_LANG[lang], { numeric: "auto", style: "short" });
  if (min < 60) return rtf.format(-min, "minute");
  if (min < 24 * 60) return rtf.format(-Math.round(min / 60), "hour");
  return rtf.format(-Math.round(min / (24 * 60)), "day");
}

/** `max`: how many headlines to list (3 keeps a phone screen for the photo). `index`: the panel's index as printed ("004"). */
export function NewsStrip({ lang, country, max = 5, index, className }: { lang: Lang; country: string | null; max?: number; index?: string | number; className?: string }) {
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const t = TEXT[lang];

  useEffect(() => {
    const ctrl = new AbortController();
    // A failed background refresh keeps the headlines already shown (each still shows its own age).
    const fail = (notConfigured: boolean) =>
      setState((s) => (s.status === "ok" && s.headlines.length && !notConfigured ? s : { status: "error", notConfigured }));
    const load = async () => {
      const qs = new URLSearchParams({ lang, ...(country ? { country } : {}) });
      try {
        const res = await fetch(`/api/news?${qs}`, { signal: ctrl.signal });
        const body = (await res.json().catch(() => null)) as { headlines?: Headline[]; error?: string } | null;
        if (res.ok && Array.isArray(body?.headlines)) setState({ status: "ok", headlines: body.headlines.slice(0, 5) });
        else fail(body?.error === "not_configured");
      } catch {
        if (!ctrl.signal.aborted) fail(false);
      }
    };
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      ctrl.abort();
      clearInterval(timer);
    };
  }, [lang, country, attempt]);

  const retry = (e: MouseEvent<HTMLButtonElement>) => {
    // The button goes away while loading: focus moves to the card first so it is not lost.
    e.currentTarget.closest("section")?.focus();
    setState({ status: "loading" });
    setAttempt((n) => n + 1);
  };

  const headlines = state.status === "ok" ? state.headlines.slice(0, max) : [];
  const credit = <p className="cd-caption">newsdata.io</p>;
  return (
    <Card
      title={t.title}
      icon={<Newspaper />}
      lang={lang}
      state={state.status === "loading" ? "loading" : state.status === "ok" && !headlines.length ? "empty" : "ready"}
      emptyText={t.empty}
      index={index}
      footer={credit}
      className={className}
    >
      {state.status === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <p role="status" className="text-copy text-ink-muted">
            {state.notConfigured ? t.notConfigured : t.unavailable}
          </p>
          {!state.notConfigured && (
            <button type="button" onClick={retry} className="press hud-btn">
              <RefreshCw aria-hidden className="size-4" />
              {t.retry}
            </button>
          )}
        </div>
      ) : (
        <>
          {/* Mounted with the first headlines, so only a later refresh that changes them sends the line across. */}
          {headlines.length > 0 && <ScanOnChange watch={headlines.map((h) => h.url).join("|")} />}
          <StaggerRows as="ul" className="cd-rows cd-shove">
            {headlines.map((h, i) => {
              const when = ago(h.publishedAt, lang);
              return (
                <li key={`${i}-${h.url}`} className="hud-row" data-shift>
                  <a href={h.url} target="_blank" rel="noopener noreferrer" className="press cd-row-link">
                    <span aria-hidden className="hud-letter">{`${letterOf(i)}.`}</span>
                    <span className="cd-news-text">
                      <span lang={HTML_LANG[detectTextLanguage(h.title, lang)]} className="line-clamp-2 text-copy font-medium text-ink">
                        {h.title}
                      </span>
                      <span className="readout num truncate text-meta text-ink-faint">{[h.source, when].filter(Boolean).join(" · ")}</span>
                    </span>
                    <span className="sr-only">, {t.newTab}</span>
                  </a>
                </li>
              );
            })}
          </StaggerRows>
        </>
      )}
    </Card>
  );
}
