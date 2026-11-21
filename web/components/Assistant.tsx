"use client";

// The main screen, v6 (docs/design/aspire-v6-spec.md, target docs/design/aspire-v6-reference.webp): the
// top nav; the hero (the city photo with the live weather over it, temperature, hourly strip, "Open city
// map"); four cards (Nearby transit, Live traffic with the live cameras, Air quality, Tomorrow's sunrise);
// and, on the right, the agent panel (orb, conversation, composer) with the city map and the news. The
// page uses the whole width: up to 1800 px the right column has Agent / Map / News tabs; wider, the map
// and the news get their own column beside the agent. Phones stack it all, with the composer and a tab
// bar fixed at the bottom, so the agent is one tap away. Every figure carries its
// source and age, unknown is said and never invented, and there is no taxi readout (taxis are map pins).
//
// The frame: the instrument bar stays at the top of the screen with the page scrolling under it, the
// side columns stay in view below it, and every panel carries a three-digit index in the order the
// eye meets it (001 station, 002 map, 003 traffic, 004 news, 005 transit, 006 air, 007 sun). That
// order is also the order the panels wipe in on load, 40 ms apart.
//
// Live data: /api/ambient every 3 min (lib/use-ambient), /api/city every 60 s (Erdenet traffic cameras,
// parking, fuel), Erdenet's live buses every 30 s; all only while visible. "Live cameras" (and a
// find_cameras answer) opens the camera sheet (/api/cameras) for the place shown.
//
// Behaviour kept from v5: voice capture with silence detection (lib/use-voice.ts), per-message language
// detection, /api/ask, /api/listen, /api/speak, the 401 guard, the Settings, Connections, Memory and
// Where sheets, Gmail, Calendar and bot links, the daily briefing, reminders and the alarm banner, action,
// task and media cards, the live map (in the right column on desktop, full screen on phones), the news,
// sign-out, and the device store with cloud sync. Inside Aspire Desktop an "open <app>" answer opens
// straight away once the person allows it in the desktop's own dialog (lib/desktop-bridge).

import { Bookmark, Fuel, LayoutDashboard, Map as MapIcon, MessageCircle, Newspaper, SquareParking, Volume2, VolumeX } from "lucide-react";
import { MotionConfig, useReducedMotion } from "motion/react";
import Link from "next/link";
import { startTransition, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { isCard } from "@/components/aspire/ActionCard";
import { useDailyBriefing } from "@/components/aspire/BriefingCard";
import { CameraSheet } from "@/components/aspire/CameraSheet";
import { Composer } from "@/components/aspire/Composer";
import { LiveMap, prefetchMap } from "@/components/aspire/LiveMap";
import { MessageList, type ChatMessage } from "@/components/aspire/MessageList";
import { NewsStrip } from "@/components/aspire/NewsStrip";
import { ConnectionsBody, MemoryBody, MenuBody, SettingsBody, WherePrompt } from "@/components/aspire/SettingsSheets";
import { Sheet } from "@/components/aspire/Sheet";
import { skyFamily } from "@/components/aspire/Sky";
import { VoiceOrb, voiceOrbWord, type VoiceOrbState } from "@/components/ui/voice-orb";
import { AgentPanel } from "@/components/v6/AgentPanel";
import { AirCard } from "@/components/v6/AirCard";
import { ageS, PROVIDER, type CardState, type Provenance } from "@/components/v6/Card";
import { CitySheet, cityTabs, stationsSelling, type CityTab } from "@/components/v6/CitySheet";
import { HeroCard, placeClock } from "@/components/v6/HeroCard";
import { Reveal } from "@/components/v6/hud";
import { SunCard } from "@/components/v6/SunCard";
import { TopNav, type V6View } from "@/components/v6/TopNav";
import { TrafficCard, trafficProvenance } from "@/components/v6/TrafficCard";
import { departuresFromAmbient, OSM_STOPS_PROV, osmStops, TRANSITOUS_SOURCES, transitCredit, TransitCard, type Coverage } from "@/components/v6/TransitCard";
import { fill, textFor } from "@/components/v6/text";
import { AQI_ORDER, SKY_KINDS, type Ambient, type AmbientSky, type SkyKind } from "@/lib/ambient-types";
import { desktopOpenAction, inDesktopApp } from "@/lib/desktop-bridge";
import { applyActions, takeDue, useDevice } from "@/lib/device-store";
import { isImperial, speaks, useDisplayPrefs, useMedia } from "@/lib/display-prefs";
import type { CityData } from "@/lib/erdenet-city";
import { isBerlinBrandenburg, isErdenet, isUlaanbaatar } from "@/lib/geo";
import { greeting, notableFrom, notableSentence } from "@/lib/greeting";
import { detectTextLanguage, HTML_LANG, isLang, type Lang, speechLang } from "@/lib/lang";
import { PHOTO_IN_HISTORY } from "@/lib/photo";
import { buildSuggestions } from "@/lib/suggestions";
import type { CameraAction, Channel, ClientAction, OpenAppAction, Reminder, Title } from "@/lib/tools/types";
import { UI } from "@/lib/ui-text";
import { devicePosition, forgetPhoto, heroPhoto, nearPhoto, roundedPosition, useAmbient, useCachedPhoto, usePoll, within } from "@/lib/use-ambient";
import { useVoice } from "@/lib/use-voice";
import { cn } from "@/lib/utils";
import { isAllowedWebhook } from "@/lib/webhooks";

type Msg = ChatMessage;
type SheetName = "settings" | "connections" | "memory" | "menu" | "where" | "translate" | null;
import { useAuth as useChatAuth } from "@clerk/nextjs";
import { TranslateSheet } from "@/components/aspire/TranslateSheet";
import { appendChat, loadChat, startNewChat, type ChatInput } from "@/lib/chat-store";
import { TRANSLATE_TEXT } from "@/lib/ui-text";
/** The desktop right column's tab (below WIDE; wider, all three show at once). */
type Rail = "agent" | "map" | "news";

const ERROR_HOLD_MS = 2400;
const FLASH_MS = 2500;
const CONDITIONS_EVERY_MS = 10 * 60_000;
const CITY_EVERY_MS = 60_000;
/** A place with no city feeds (all null) is asked again only this often. */
const NO_CITY_EVERY_MS = 30 * 60_000;
const BUSES_EVERY_MS = 30_000;
/** An average walk, 80 m a minute: the walk to the stop in "Leave in N min". */
const WALK_M_PER_MIN = 80;
/** A question waits this long for the device position, then is sent without it: the lookup can take seconds. */
const ASK_FIX_WAIT_MS = 300;
const LANG_KEY = "aspire-lang";
const WHERE_KEY = "aspire-where";
const ENGINE: Record<string, string> = { elevenlabs: "ElevenLabs", azure: "Azure", gemini: "Gemini", omnivoice: "OmniVoice" };
const GUARDED = /^\/api\/(ask|listen|speak|send|briefing|ambient|transit|city|cameras|calendar|news)$/;

/** Desktop right-hand columns: under the instrument bar, full height, kept in view (frame.css measures them from the bar). */
const RAIL = "fr-rail";

const uid = () => Math.random().toString(36).slice(2, 10);
const storeIn = (area: () => Storage) => ({
  get: (k: string) => {
    try {
      return area().getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      area().setItem(k, v);
    } catch {
      /* storage blocked */
    }
  },
});
const store = storeIn(() => localStorage);
const session = storeIn(() => sessionStorage);

/** The saved screen language, else the browser's (mn, zh, en, ru, de), else English. */
function startingLang(): Lang {
  const saved = store.get(LANG_KEY);
  if (isLang(saved)) return saved;
  for (const tag of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const base = String(tag || "").toLowerCase().split("-")[0];
    if (isLang(base)) return base;
  }
  return "en";
}

/** Demo override: ?sky=rain|snow|storm|fog|drizzle|sleet|hail|cloudy|partly|clear and &night=1. */
function skyOverride(search: string): { kind: SkyKind; night: boolean } | null {
  const q = new URLSearchParams(search);
  const kind = q.get("sky")?.toLowerCase();
  return kind && (SKY_KINDS as readonly string[]).includes(kind) ? { kind: kind as SkyKind, night: q.get("night") === "1" } : null;
}

/** Trust boundary for /api/city: an object with the CityData keys (the cards check every URL again). */
function parseCity(x: unknown): CityData | null {
  if (!x || typeof x !== "object") return null;
  const c = x as Partial<CityData>;
  return "traffic" in c && "parking" in c && "fuel" in c && "cameras" in c ? (c as CityData) : null;
}

/** Erdenet's live buses (/api/transit?live=1): vehicles whose position is fresh, and the feed's time. */
function parseBuses(x: unknown): { count: number; at: string } | null {
  const v = x as { vehicles?: unknown; updatedAt?: unknown } | null;
  if (!v || !Array.isArray(v.vehicles) || typeof v.updatedAt !== "string" || !Number.isFinite(Date.parse(v.updatedAt))) return null;
  return { count: v.vehicles.filter((b) => !!b && typeof b === "object" && (b as { stale?: unknown }).stale === false).length, at: v.updatedAt };
}

/** Nearby transit from a snapshot: departures, how they are known, the stop and the walk, and the source line. */
export function transitFrom(a: Ambient, receivedAt: number, now: number | null) {
  const at = a.nextBus?.at ?? new Date(receivedAt).toISOString();
  const departures = departuresFromAmbient(a, at);
  // Credit whoever gave the departures: the stop's own lines, else the next bus (Google stops with no
  // lines and a Transitous bus are Transitous's).
  const fromStop = !!a.stops[0]?.lines?.length && !!a.stopsSource;
  const source = fromStop ? a.stopsSource : (a.nextBus?.source ?? a.stopsSource);
  const anyLive = departures.some((d) => d.kind === "live");
  // Stops with no departure from any source are "stops only" ("No timetable data"), never a timetable
  // that answered with nothing due. The Erdenet feed is live even when nothing is due.
  const coverage: Coverage = anyLive || source === "erdenet-live" ? "live" : departures.length ? "scheduled" : a.stops.length ? "static" : "none";
  // OpenStreetMap stops: names only, credited, and never given minutes.
  const osm = source ? [] : osmStops(a);
  const bare = coverage === "static" ? (osm.length ? osm : a.stops) : [];
  const prov: Provenance | null = osm.length
    ? OSM_STOPS_PROV
    : source
    ? coverage === "static"
      ? { source: transitCredit(source), ageS: null, kind: "static" }
      : {
          source: transitCredit(source),
          ageS: ageS(at, now),
          kind: source === "erdenet-live" ? "estimated" : anyLive ? "live" : "scheduled",
          ...(source === "transitous" ? { href: TRANSITOUS_SOURCES } : {}),
        }
    : null;
  return {
    departures,
    coverage,
    prov,
    // The stop the departures leave from: the stop's own lines, else the one the next bus names (never
    // the nearest stop of another source above a departure that may leave elsewhere).
    stopName: fromStop ? a.stops[0].name : (a.nextBus?.stop ?? null),
    // Distances only from the device's own position: a typed city's coords are its centre, not the person.
    stops: bare.map((s) => ({
      name: s.name,
      distanceM: a.locatedBy === "device" ? s.distanceM : NaN,
      // Ulaanbaatar (U Money): the lines serving the stop and those with a bus at or near it now.
      ...(s.serves?.length ? { serves: s.serves } : {}),
      ...(s.busesNear?.length ? { near: s.busesNear.map((b) => ({ line: b.line, atStop: b.atStop })) } : {}),
    })),
    // The walk only from the device's own position (a typed city is its centre, not the person) to
    // the stop the departures are from; without it the card shows no "Leave in".
    walkMin: fromStop && a.locatedBy === "device" ? a.stops[0].distanceM / WALK_M_PER_MIN : null,
  };
}

// ---- tiny external stores (stable during hydration) ----
const subscribeNothing = () => () => {};
const subscribeTick = (cb: () => void) => {
  const id = window.setInterval(cb, 5_000);
  return () => window.clearInterval(id);
};
/** The clock in 15 s steps (ages and countdowns); null on the server and during hydration. */
const useNow = () => {
  const step = useSyncExternalStore(subscribeTick, () => Math.floor(Date.now() / 15_000), () => null);
  return step == null ? null : step * 15_000;
};
const useDeviceTags = () =>
  useSyncExternalStore(subscribeNothing, () => (navigator.languages?.length ? navigator.languages : [navigator.language]).join(","), () => "");
const useSearch = () => useSyncExternalStore(subscribeNothing, () => window.location.search, () => "");
const useMac = () => useSyncExternalStore(subscribeNothing, () => /Mac|iPhone|iPad/.test(navigator.userAgent), () => false);
let firstOpen: boolean | null = null;
/** True on the first open of this browser session (the greeting adds "How is it going?"). */
function readFirstOpen(): boolean {
  if (firstOpen === null) {
    try {
      firstOpen = sessionStorage.getItem("aspire-greeted") !== "1";
      sessionStorage.setItem("aspire-greeted", "1");
    } catch {
      firstOpen = true;
    }
  }
  return firstOpen;
}
const useFirstOpen = () => useSyncExternalStore(subscribeNothing, readFirstOpen, () => true);

export default function Assistant() {
  const [lang, setLang] = useState<Lang>("en");
  const [langReady, setLangReady] = useState(false);
  const [messages, setMessages] = useState<Msg[]>([]);
  // The conversation is kept on this device per account, so closing and reopening the site brings it back.
  const { userId: chatUser } = useChatAuth();
  const chatRestored = useRef(false);
  useEffect(() => {
    if (!chatUser || chatRestored.current) return;
    chatRestored.current = true;
    loadChat(chatUser)
      .then((snap) => {
        if (snap.messages.length) setMessages((now) => (now.length ? now : (snap.messages as unknown as Msg[])));
      })
      .catch(() => {});
  }, [chatUser]);
  useEffect(() => {
    if (!chatUser || !chatRestored.current || !messages.length) return;
    appendChat(chatUser, messages.filter((m) => !m.error) as unknown as ChatInput[]).catch(() => {});
  }, [chatUser, messages]);
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState("");
  const [alarm, setAlarm] = useState<Reminder | null>(null);
  const [sheet, setSheet] = useState<SheetName>(null);
  const [sheetWord, setSheetWord] = useState("");
  const [rail, setRail] = useState<Rail>("agent");
  const [cityTab, setCityTab] = useState<CityTab | null>(null);
  /** Where the camera sheet is open (the place shown, or a find_cameras answer); null = closed. */
  const [cameraAt, setCameraAt] = useState<{ lat: number; lng: number } | null>(null);
  const [agentWide, setAgentWide] = useState(false);
  const [mapFull, setMapFull] = useState(false);
  const [whereAsked, setWhereAsked] = useState<boolean | null>(null);
  const [consented, setConsented] = useState(true);
  const [ready, setReady] = useState(false);
  // `loaded`: the saved settings (place, last briefing day) have been read. That happens only once the
  // user id is known, later than `ready`; until then "no place" and "never briefed" mean nothing.
  const { device, update, loaded } = useDevice();
  const deviceRef = useRef(device);
  useEffect(() => {
    deviceRef.current = device;
  }, [device]);

  const [prefs, setPrefs] = useDisplayPrefs();
  // Does Aspire speak? Not with spoken answers off (a text chat) and not in screen reader mode. Either way
  // the one live region says replies, errors and the briefing instead, and /api/speak is never called.
  const speechOn = speaks(prefs);
  const quietRef = useRef(!speechOn);
  useEffect(() => {
    quietRef.current = !speechOn;
  }, [speechOn]);
  // The same queries as the CSS, in rem like Tailwind's own breakpoints (lg = 64rem).
  const desktop = useMedia("(min-width: 64rem)");
  // Wide screens: the map and the news get their own column. The grid spells it min-[112.5rem] (1800 px):
  // Tailwind emits a px breakpoint BEFORE the rem ones, where lg: then wins, which left wide screens with
  // two columns and the agent panel wrapped under the cards.
  const wide = useMedia("(min-width: 112.5rem)");
  // A short screen (a laptop, a scaled 1080p display; the same 52rem as AgentPanel's own rules): the agent
  // panel is compact from the start.
  const short = useMedia("(max-height: 52rem)");
  const tabs = desktop && !wide;
  const now = useNow();
  const minute = now == null ? null : Math.floor(now / 60_000);
  const search = useSearch();
  const first = useFirstOpen();
  const deviceTags = useDeviceTags();
  const mac = useMac();

  const input = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  // Orb error state, held briefly after a failure; transient status pill text ("Voice: Jarvis (ElevenLabs)").
  const [orbError, setOrbError] = useState(false);
  const [flash, setFlash] = useState("");
  const timers = useRef<{ error?: number; flash?: number }>({});
  const flashError = useCallback(() => {
    setOrbError(true);
    window.clearTimeout(timers.current.error);
    timers.current.error = window.setTimeout(() => setOrbError(false), ERROR_HOLD_MS);
  }, []);
  const showFlash = useCallback((text: string) => {
    setFlash(text);
    window.clearTimeout(timers.current.flash);
    timers.current.flash = window.setTimeout(() => setFlash(""), FLASH_MS);
  }, []);
  const lastEngine = useRef("");

  const t = UI[lang];
  const v6 = textFor(lang);
  const settings = device.settings ?? {};
  const title: Title = settings.title ?? "mr";

  // ---- browser-only state, read after mount ----
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect -- storage and navigator are browser-only */
    setLang(startingLang());
    setLangReady(true);
    // "Not now" lasts this session only, so the question comes back until a place is set.
    setWhereAsked(store.get(WHERE_KEY) === "1" || session.get(WHERE_KEY) === "1");
    setConsented(store.get("aspire-consent") === "1" || store.get("emee-consent") === "1");
    setReady(true);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, []);
  const chooseLang = useCallback((l: Lang) => {
    setLang(l);
    store.set(LANG_KEY, l);
  }, []);
  useEffect(() => {
    document.documentElement.lang = HTML_LANG[lang];
  }, [lang]);

  // A guarded API answering 401 sends the person to sign in again (covers ActionCard's /api/send too).
  useEffect(() => {
    const original = window.fetch;
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const res = await original.apply(window, args);
      if (res.status === 401) {
        const req = args[0];
        const target = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url, window.location.href);
        if (target.origin === window.location.origin && GUARDED.test(target.pathname)) window.location.replace("/login?next=/&expired=1");
      }
      return res;
    };
    return () => {
      window.fetch = original;
    };
  }, []);

  // ---- location: ask once on first open (no silent network guess before the person answers) ----
  const located = settings.shareLocation === true || !!settings.city;
  // Only once the saved settings are known: a place saved earlier must not be asked for again.
  const whereOpen = ready && loaded && whereAsked === false && !located;
  const answerWhere = (forGood = true) => {
    (forGood ? store : session).set(WHERE_KEY, "1");
    setWhereAsked(true);
  };
  /** `say` false: the caller reports a failure itself (the Where prompt, in its sheet), so the notice stays empty. */
  const setShareLocation = async (on: boolean, say = true): Promise<boolean> => {
    // Turning it on asks the browser right away (inside the tap); refused = stays off. The person asked,
    // so a lookup that found nothing a moment ago is tried again.
    if (on && !(await devicePosition(4, { retry: true }))) {
      if (say) setNotice(t.hud.noLocation);
      return false;
    }
    update((d) => ({ ...d, settings: { ...d.settings, shareLocation: on } }));
    return true;
  };
  // Another place: the photo kept for the last one is dropped, so it never shows over the new one.
  const setCity = (city: string) => {
    forgetPhoto();
    update((d) => ({ ...d, settings: { ...d.settings, city: city || undefined } }));
  };

  // The first dashboard request waits for the saved settings, so it carries the person's place: asked
  // earlier it went out without one, was thrown away, and the real request queued behind it.
  const ambientOn = langReady && loaded && whereAsked !== null && (whereAsked || located);
  const {
    data: ambient,
    at: ambientAt,
    reload: reloadAmbient,
  } = useAmbient({ lang, shareLocation: settings.shareLocation === true, city: settings.city ?? null, enabled: ambientOn });

  const voice = useVoice({
    lang,
    voice: () => deviceRef.current.settings?.voice ?? "jarvis",
    onHeard: (text, l) => askBrain(text, l),
    onNotice: setNotice,
    onError: flashError,
    muted: () => quietRef.current,
    onEngine: (engine, v, l) => {
      const name = ENGINE[engine];
      if (!name || name === lastEngine.current) return;
      lastEngine.current = name;
      showFlash(UI[l].hud.voiceVia.replace("{name}", `${v === "friday" ? "Friday" : "Jarvis"} (${name})`));
    },
  });
  const { phase, setPhase, speak, stop: stopSpeech } = voice;
  // True from Enter until the deferred "thinking" phase lands (askBrain sets it), so a second Enter in
  // that gap is not sent twice. Any phase change hands the guard back to `phase` itself.
  const asking = useRef(false);
  useEffect(() => {
    asking.current = false;
  }, [phase]);
  // Spoken answers switched off (here, in Settings, or in another tab): silence a reply that is playing or still loading.
  useEffect(() => {
    if (!speechOn) stopSpeech();
  }, [speechOn, stopSpeech]);
  useEffect(
    () => () => {
      window.clearTimeout(timers.current.error);
      window.clearTimeout(timers.current.flash);
    },
    [],
  );

  // ---- quiet (spoken answers off, or screen reader mode): Aspire's own voice stays quiet; the one live
  // region (below the status region, outside the inert root) says replies, errors and the briefing instead ----
  const [said, setSaid] = useState<{ id: string; text: string; lang: Lang } | null>(null);

  // ---- morning briefing: first open of the day ----
  const { briefing, refresh: refreshBriefing } = useDailyBriefing({
    lang,
    reminders: device.reminders,
    speak: (text: string, l: Lang) => {
      if (!quietRef.current) return speak(text, l);
      setSaid({ id: uid(), text, lang: l });
      return true;
    },
    lastDate: settings.lastBriefingDate,
    setLastDate: (date) => update((d) => ({ ...d, settings: { ...d.settings, lastBriefingDate: date } })),
    title,
    // Wait for the saved settings (the last briefing day: unread, every open looked like the day's first)
    // and for the snapshot, so the briefing names the person's place, not the IP guess.
    ready: ready && loaded && !whereOpen && ambient !== null,
    city: ambient?.place ?? settings.city ?? null,
    location: settings.shareLocation === true ? roundedPosition : undefined,
  });

  // Who opened a sheet, for focus to return to. Nothing focused (a spoken question): the orb.
  const rememberOpener = useCallback(() => {
    const active = document.activeElement;
    opener.current = active instanceof HTMLElement && active !== document.body ? active : (document.getElementById("aspire-core") ?? document.getElementById("aspire-mic"));
  }, []);

  // ---- thinking ----
  const ambientRef = useRef(ambient);
  useEffect(() => {
    ambientRef.current = ambient;
  }, [ambient]);
  const askBrain = useCallback(
    /** `image`: a downscaled photo (data URL). Sent once; history and the chat keep only PHOTO_IN_HISTORY. */
    async (text: string, l: Lang, image?: string) => {
      setNotice("");
      chooseLang(l);
      stopSpeech(); // a new question cuts short the last answer's voice (playing or still loading)
      // The bubble and the cleared box paint in the frame after Enter; the thinking state (orb, radar,
      // thinking row) follows as a transition, so it never holds that frame. `asking` guards the gap.
      asking.current = true;
      startTransition(() => setPhase("thinking"));
      const history = messages
        .filter((m) => !m.error)
        .slice(-8)
        .map((m) => ({ role: m.role, text: m.text }));
      setMessages((m) => [...m, { id: uid(), role: "user", text: image ? `${PHOTO_IN_HISTORY} ${text}` : text, lang: l }]);
      const d = deviceRef.current;
      const hooks = d.settings?.webhooks ?? {};
      const connected: Channel[] = ["sms", "email"];
      if (hooks.discord && isAllowedWebhook("discord", hooks.discord)) connected.push("discord");
      if (hooks.slack && isAllowedWebhook("slack", hooks.slack)) connected.push("slack");
      // The fix is cached (lib/use-ambient), and 3 decimals (about 100 m) is all the server keeps. A lookup
      // still running after ASK_FIX_WAIT_MS is not waited for: the question goes without the position.
      const location = d.settings?.shareLocation ? await within(devicePosition(3), ASK_FIX_WAIT_MS) : null;
      let tz: string | undefined;
      try {
        tz = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
      } catch {
        tz = undefined;
      }
      const city = ambientRef.current?.place ?? d.settings?.city;
      const res = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          lang: l,
          history,
          ...(image ? { image } : {}),
          ...(tz ? { tz } : {}),
          ...(city ? { city } : {}),
          // Channel URLs stay on the device; only names of connected apps are sent.
          device: {
            memory: d.memory,
            reminders: d.reminders,
            routines: d.routines ?? [],
            lessons: d.lessons ?? [],
            lists: d.lists ?? [],
            connected,
            settings: {
              voice: d.settings?.voice,
              title: d.settings?.title ?? "mr",
              // The same units as the screen (Settings, mirrored on <html data-units>), so spoken numbers match.
              units: isImperial(document.documentElement.dataset.units === "imperial" ? "imperial" : document.documentElement.dataset.units === "metric" ? "metric" : "auto") ? "imperial" : "metric",
            },
            ...(location ? { location } : {}),
          },
        }),
      }).catch(() => null);
      const data = (await res?.json().catch(() => null)) as {
        reply?: string;
        error?: string;
        actions?: ClientAction[];
        steps?: Msg["steps"];
        sources?: { title: string; url: string }[];
      } | null;
      if (!res?.ok || !data?.reply) {
        const msg = data?.error === "brain_not_configured" ? UI[l].brainOffline : UI[l].error;
        setMessages((m) => [...m, { id: uid(), role: "assistant", text: msg, lang: l, error: true }]);
        setRail("agent"); // never left behind the Map or News tab
        setPhase("idle");
        flashError();
        // Eyes-free: the failure is said, not only shown in red.
        if (quietRef.current) setSaid({ id: uid(), text: msg, lang: l });
        else void speak(msg, l);
        return;
      }
      const actions = data.actions ?? [];
      if (actions.length) update((dev) => applyActions(dev, actions));
      const cards = actions.filter((a) => isCard(a) || a.type === "video" || a.type === "spotify" || a.type === "code" || a.type === "form" || a.type === "open_app" || a.type === "cameras");
      // find_cameras says the panel is open: open it (the reply keeps a button to open it again).
      const cam = actions.find((a): a is CameraAction => a.type === "cameras" && Number.isFinite(a.lat) && Number.isFinite(a.lng));
      if (cam) {
        rememberOpener();
        setCameraAt({ lat: cam.lat, lng: cam.lng });
      }
      // Aspire Desktop: "open YouTube" opens once the person allows it in the desktop's own dialog;
      // the card stays as the way to open it again (and is the link in a normal browser).
      const app = actions.find((a): a is OpenAppAction => a.type === "open_app");
      if (app && inDesktopApp()) void desktopOpenAction(app);
      setMessages((m) => [...m, { id: uid(), role: "assistant", text: data.reply!, lang: l, steps: data.steps ?? [], cards, sources: data.sources ?? [] }]);
      // The answer is on screen: show the Ask tab if another one is open, and free the composer now. The
      // voice (when on) loads and plays after that; it never holds back the text or the next question.
      setRail("agent");
      setPhase("idle");
      const replyLang = speechLang(data.reply, l);
      if (quietRef.current) setSaid({ id: uid(), text: data.reply, lang: replyLang });
      else void speak(data.reply, replyLang);
    },
    [messages, speak, stopSpeech, setPhase, update, chooseLang, flashError, rememberOpener],
  );

  // ---- reminders: checked every 15 s, spoken when due (shown only while the mic or the brain is busy) ----
  const phaseRef = useRef(phase);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);
  useEffect(() => {
    const id = setInterval(() => {
      const { due, next } = takeDue(deviceRef.current, new Date());
      if (!due.length) return;
      update(() => next);
      setAlarm(due[0]);
      // Screen reader mode: the banner (role="alert") is what says it.
      if (quietRef.current || phaseRef.current === "listening" || phaseRef.current === "thinking") return;
      void speak(due[0].text, detectTextLanguage(due[0].text));
    }, 15_000);
    return () => clearInterval(id);
  }, [speak, update]);

  const acceptConsent = () => {
    if (consented) return;
    setConsented(true);
    store.set("aspire-consent", "1");
  };
  const onCore = () => {
    acceptConsent();
    voice.core();
  };
  const send = (text: string) => {
    const q = text.trim();
    // A typed question is never ignored while Aspire is talking: it cuts the speech short and is sent.
    if (!q || asking.current || (phase !== "idle" && phase !== "speaking")) return;
    voice.unlock(); // inside the tap, before any await: iOS plays the reply only then (nothing with spoken answers off)
    acceptConsent();
    setDraft("");
    void askBrain(q, detectTextLanguage(q, lang));
  };
  const sendPhoto = (text: string, image: string | null) => {
    if (asking.current || (phase !== "idle" && phase !== "speaking")) return;
    if (!image) return setNotice(t.error);
    voice.unlock();
    acceptConsent();
    setDraft("");
    void askBrain(text, detectTextLanguage(text, lang), image);
  };

  // ---- sheets: remember the opener ourselves (the app root turns inert while a sheet is open) ----
  const refocus = () => {
    const back = opener.current;
    requestAnimationFrame(() => back?.isConnected && back.focus());
  };
  const openSheet = (name: Exclude<SheetName, null>) => {
    if (sheet === null) rememberOpener();
    setSheet(name);
  };
  const closeSheet = () => {
    setSheet(null);
    setSheetWord("");
    refocus();
  };
  const openCity = (tab: CityTab) => {
    rememberOpener();
    setCityTab(tab);
  };
  const closeCity = () => {
    setCityTab(null);
    refocus();
  };
  const openCameras = (at: { lat: number; lng: number }) => {
    rememberOpener();
    setCameraAt({ lat: at.lat, lng: at.lng });
  };
  const closeCameras = () => {
    setCameraAt(null);
    refocus();
  };
  // A searched city replaces the person's own position until they go back to it (the GPS, asked again).
  // The promise goes back to the button, which shows that it is working while the lookup runs.
  const backToMe = () =>
    setShareLocation(true).then((ok) => {
      if (ok) setCity("");
    });
  // Full screen map (phones): a history entry so Back closes it, the app behind turns inert, and
  // focus returns to whatever opened it.
  const openFullMap = () => {
    rememberOpener();
    history.pushState({ aspireMap: 1 }, "");
    setMapFull(true);
  };
  const closeFullMap = () => {
    if ((history.state as { aspireMap?: number } | null)?.aspireMap) history.back(); // popstate closes it
    else setMapFull(false);
  };
  useEffect(() => {
    if (!mapFull) return;
    const onPop = () => setMapFull(false);
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      const back = opener.current;
      requestAnimationFrame(() => back?.isConnected && back.focus());
    };
  }, [mapFull]);
  // A JS "smooth" overrides the global reduced-motion CSS, so the OS setting is checked here too.
  const osReduced = useReducedMotion();
  const smooth = prefs.calm || osReduced ? "auto" : "smooth";
  // Desktop: the Map tab of the right column; phones and wide screens (map already beside): full screen.
  const openMap = () => {
    if (tabs) setRail("map");
    else openFullMap();
  };
  const onView = (v: V6View) => {
    if (v === "saved") openSheet("memory");
    else if (v === "map") openMap();
    else setRail("agent");
  };
  // Scroll, then move focus to the conversation (not the input: that would raise the keyboard over it).
  const toAgent = () => {
    document.getElementById("aspire-agent")?.scrollIntoView({ block: "start", behavior: smooth });
    document.getElementById("aspire-thread")?.focus({ preventScroll: true });
  };

  // On-screen keyboard (iOS never resizes the layout viewport): lift the composer above it.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement.style;
    const on = () => {
      const kb = vv.scale > 1.01 ? 0 : Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      root.setProperty("--kb", `${kb}px`);
      if (kb > 0) root.setProperty("--kb-pad", "8px");
      else root.removeProperty("--kb-pad");
      // The tab bar steps aside while typing (globals.css: [data-kb] .v6-dock-nav).
      document.documentElement.toggleAttribute("data-kb", kb > 0);
    };
    vv.addEventListener("resize", on);
    vv.addEventListener("scroll", on);
    on();
    return () => {
      vv.removeEventListener("resize", on);
      vv.removeEventListener("scroll", on);
      root.removeProperty("--kb");
      root.removeProperty("--kb-pad");
      document.documentElement.removeAttribute("data-kb");
    };
  }, []);

  // Phones: the dock's real height (consent notice, listening row, safe area), so the page and the
  // newest message are never left under it.
  const dock = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = dock.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement.style;
    const ro = new ResizeObserver(() => root.setProperty("--dock-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.removeProperty("--dock-h");
    };
  }, [desktop]);

  // Phones: which part of the one long page is on screen (the cards or the agent), for the dock's
  // orange mark. It changes only when the agent crosses the middle of the screen, never per frame.
  const [atAgent, setAtAgent] = useState(false);
  useEffect(() => {
    if (desktop || typeof IntersectionObserver === "undefined") return;
    const el = document.getElementById("aspire-agent");
    if (!el) return;
    const io = new IntersectionObserver((entries) => setAtAgent(entries[entries.length - 1]?.isIntersecting === true), { rootMargin: "-45% 0px -45% 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [desktop]);

  // Keys: Cmd/Ctrl+K searches cities; Space on an unscrollable page with nothing focused (or only a
  // container focused, e.g. after a click in a card) is the core; Escape drops a recording unsent or
  // stops speaking. None of them reaches a control that is hidden or behind a sheet.
  const sheetRef = useRef(sheet);
  useEffect(() => {
    sheetRef.current = sheet;
  }, [sheet]);
  const cancelRef = useRef(voice.cancel);
  useEffect(() => {
    cancelRef.current = voice.cancel;
  }, [voice.cancel]);
  useEffect(() => {
    const usable = (id: string) => {
      const el = document.getElementById(id);
      return el && !el.closest("[inert],[hidden],.hidden") ? el : null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || sheetRef.current) return;
      if (e.key === "Escape") {
        if ((phaseRef.current === "speaking" || phaseRef.current === "listening") && !document.querySelector("[aria-modal]")) {
          e.preventDefault();
          cancelRef.current();
        }
        return;
      }
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        const search = usable("aspire-search");
        if (!search) return;
        e.preventDefault();
        search.click();
        return;
      }
      if (e.code !== "Space") return;
      // Containers that take focus only from script (tabIndex -1) also take it on a click inside them.
      const el = e.target;
      const container = el instanceof HTMLElement && el.tabIndex === -1 && !el.matches("a,button,input,textarea,select,summary,[contenteditable],[role]");
      if (el !== document.body && el !== document.documentElement && !container) return;
      const root = document.scrollingElement;
      if (root && root.scrollHeight > window.innerHeight + 1) return;
      const core = usable("aspire-core");
      if (!core) return;
      e.preventDefault();
      core.click();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ---- live feeds ----
  const coords = ambient?.coords ?? null;
  const erdenet = (!!coords && isErdenet(coords.lat, coords.lng)) || ambient?.nextBus?.source === "erdenet-live";
  // About 110 m is plenty to find the city and sort parking and fuel by distance.
  const cityUrl = coords ? `/api/city?lat=${coords.lat.toFixed(3)}&lng=${coords.lng.toFixed(3)}` : null;
  const [cityEvery, setCityEvery] = useState(CITY_EVERY_MS);
  const cityFeed = usePoll(cityUrl, cityEvery, parseCity);
  const city = cityFeed.data;
  const hasCity = !!city && !!(city.traffic || city.parking || city.fuel || city.down?.length);
  // A city with no feeds at all is not asked every minute.
  const wantEvery = city && !hasCity ? NO_CITY_EVERY_MS : CITY_EVERY_MS;
  if (wantEvery !== cityEvery) setCityEvery(wantEvery);
  const buses = usePoll(erdenet ? "/api/transit?live=1" : null, BUSES_EVERY_MS, parseBuses);

  // Phones: fetch the map library while idle, so the first tap on the map shows a map, not a dark box.
  useEffect(() => {
    if (!ready || desktop) return;
    const load = () => void prefetchMap();
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(load, { timeout: 5000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(load, 2000);
    return () => window.clearTimeout(id);
  }, [ready, desktop]);

  // ---- derived view state ----
  const empty = messages.length === 0;
  const busy = phase !== "idle";
  // Compact panel (the orb in the header row, the opener scrolling with the thread): once a conversation
  // exists, on a short desktop screen, and always with spoken answers off (a text chat has no orb).
  const compact = !empty || !speechOn || (desktop && short);
  const toggleVoice = () => {
    const on = !prefs.voice;
    setPrefs({ voice: on });
    showFlash(on ? t.voiceOn : t.voiceOff); // the status region says it; the header shows it for a moment
  };
  const orbState: VoiceOrbState = orbError && phase === "idle" ? "error" : phase;
  const word = voiceOrbWord(orbState, lang);
  const deviceHour = minute == null ? null : new Date(minute * 60_000).getHours();
  const override = useMemo(() => skyOverride(search), [search]);
  const sky: AmbientSky = override
    ? { kind: override.kind, intensity: override.kind === "clear" ? 0 : 0.85, isDay: !override.night, windKph: override.kind === "storm" ? 40 : 14, cloudCover: null }
    : (ambient?.sky ?? { kind: "clear", intensity: 0, isDay: deviceHour == null || (deviceHour >= 5 && deviceHour < 21), windKph: 0, cloudCover: null, known: false });
  const localHour = override ? (override.night ? 23 : 13) : (ambient?.localHour ?? deviceHour);
  const shown = useMemo(() => (override && ambient ? { ...ambient, sky: { ...ambient.sky, kind: override.kind, known: true } } : ambient), [override, ambient]);
  const greetingText = useMemo(
    () => greeting(lang, title, localHour ?? 12, shown, first, minute == null ? null : minute * 60_000),
    [lang, title, shown, localHour, first, minute],
  );
  const starters = useMemo(
    () => buildSuggestions({ ambient: shown, hour: localHour, lang, tags: deviceTags ? deviceTags.split(",") : [] }),
    [shown, localHour, lang, deviceTags],
  );
  const imperial = isImperial(prefs.units);
  // Erdenet, Ulaanbaatar and Berlin draw their own stops from /api/transit.
  const mapStops = erdenet || ambient?.stopsSource === "u-money" || ambient?.stopsSource === "vbb" ? [] : (ambient?.stops ?? []).flatMap((s) => (s.lat != null && s.lng != null ? [{ name: s.name, lat: s.lat, lng: s.lng }] : []));
  const orbWeather = {
    family: skyFamily(sky.kind),
    windKph: Math.max(0, sky.windKph ?? 0),
    aqiSeverity: ambient?.air ? AQI_ORDER.indexOf(ambient.air.category) + 1 || 1 : 1,
    storm: sky.kind === "storm",
  };
  const pill = orbState !== "idle" ? word : flash;

  // The city photo: this snapshot's, else the last good one on this device unless the snapshot is known
  // to be far from where it was kept. A snapshot without a photo never blanks the one on screen.
  const cached = useCachedPhoto();
  const photo = heroPhoto(ambient, cached);
  const keptPhoto = nearPhoto(ambient, cached);
  // An IP guess is said to be one, and the place picker lets the person fix it.
  const approx = ambient?.locatedBy === "network";
  const place = ambient?.place ? (approx ? `${ambient.place}, ${t.hud.approx}` : ambient.place) : (settings.city ?? null);
  // Loading also before the page has woken up and while the saved settings are still being read (the
  // request waits for them): the server's first frame must not say "no data" about a city it has not
  // asked about yet.
  const loading: CardState | undefined = ambient === null && (ambientOn || !ready || !loaded) ? "loading" : undefined;
  const timeZone = ambient?.timeZone ?? null;

  // Source and age of every figure (each card's source line; the agent's source chips).
  const w = shown?.weather ?? null;
  const weatherProv: Provenance | null = w?.source ? { source: PROVIDER[w.source], ageS: ageS(w.at, now), kind: "estimated" } : null;
  const air = ambient?.air ?? null;
  const airProv: Provenance | null = air?.source ? { source: PROVIDER[air.source], ageS: ageS(air.at, now), kind: "estimated" } : null;
  const transit = ambient && ambientAt != null ? transitFrom(ambient, ambientAt, now) : null;
  const trafficDown = !!city?.down?.includes("traffic") || (erdenet && cityFeed.failed && !city?.traffic);
  // Google's probe route starts at the position: not for an IP guess (Erdenet's cameras are city-wide).
  const google = approx ? null : (ambient?.traffic ?? null);
  const trafficLine = trafficProvenance(city?.traffic, google, google?.at, city?.credit, now);
  const trafficProv = trafficLine?.kind === "none" ? null : trafficLine;
  const sources = (
    [
      [v6.weather, weatherProv],
      [v6.transit, transit?.prov ?? null],
      [v6.traffic, trafficProv],
    ] as const
  ).flatMap(([label, p]) => (p ? [{ ...p, label }] : []));
  const answering = [weatherProv, airProv, transit?.departures.length || ambient?.stops.length ? transit?.prov : null, trafficProv].filter(Boolean).length;
  const clock = now != null ? placeClock(now, timeZone, lang) : null;
  const cityChips = cityTabs(city);
  // The figure on each chip: free spaces (approx., camera vision) and stations with fuel on sale.
  const parkingKnown = (city?.parking?.lots ?? []).filter((l) => l.free != null);
  const chipText = (k: CityTab): string => {
    if (k === "parking") return parkingKnown.length ? `${v6.parking} · ${fill(v6.free, { n: parkingKnown.reduce((n, l) => n + (l.free ?? 0), 0) })} (${v6.approx})` : v6.parking;
    if (!city?.fuel) return v6.fuel;
    const selling = stationsSelling(city.fuel.stations);
    return `${v6.fuel} · ${selling ? fill(v6.fuelSelling, { n: selling }, lang) : v6.fuelUnknown}`;
  };

  // A notable change in conditions is announced at most once per 10 minutes (the first is in the greeting).
  const [conditionsNote, setConditionsNote] = useState("");
  const lastNote = useRef<{ at: number; text: string } | null>(null);
  useEffect(() => {
    if (!ambient) return;
    const n = notableFrom(ambient);
    const text = n ? notableSentence(lang, n) : "";
    const at = Date.now();
    if (!lastNote.current) {
      lastNote.current = { at, text };
      return;
    }
    if (!text || text === lastNote.current.text || at - lastNote.current.at < CONDITIONS_EVERY_MS) return;
    lastNote.current = { at, text };
    setConditionsNote(text);
  }, [ambient, lang]);

  // Only once the screen language is known, so the first request is not wasted on the "en" default.
  // The shown place's country (a typed "Tokyo" reads Japan's news); none -> the server uses the network's.
  const news = langReady ? <NewsStrip lang={lang} country={erdenet ? "mn" : (ambient?.country ?? null)} max={desktop ? 8 : 3} index="004" /> : null;

  const map = (full: boolean, className?: string) => (
    <LiveMap
      center={coords}
      lang={lang}
      stops={mapStops}
      taxis={ambient?.taxis ?? []}
      erdenet={erdenet}
      ub={!erdenet && !!coords && ambient?.locatedBy !== "network" && isUlaanbaatar(coords.lat, coords.lng)}
      berlin={!erdenet && !!coords && ambient?.locatedBy !== "network" && isBerlinBrandenburg(coords.lat, coords.lng)}
      // Elsewhere: GPS vehicles where an open GTFS-realtime feed covers the map (the server says where).
      openGps={!erdenet && !!coords && ambient?.locatedBy !== "network" && !isUlaanbaatar(coords.lat, coords.lng) && !isBerlinBrandenburg(coords.lat, coords.lng)}
      // A typed city's coordinates are its centre, not the person: the map then shows the whole town
      // and draws no "you are here" mark.
      locatedBy={ambient?.locatedBy}
      fullscreen={full}
      onClose={full ? closeFullMap : undefined}
      className={full ? undefined : cn("rounded-[var(--radius-xl)]", className)}
    />
  );

  // Desktop: in the agent panel. Phones: in the dock, whose own padding covers the safe area (pb-0).
  const composer = (className: string) => (
    <Composer
      className={className}
      phase={phase}
      draft={draft}
      onDraft={setDraft}
      onSubmit={send}
      onMic={onCore}
      onPhoto={sendPhoto}
      level={voice.level}
      lang={lang}
      inputRef={input}
      before={
        notice || !consented ? (
          <p className={cn("mb-2 rounded-[var(--radius-sm)] bg-surface-2 px-4 py-2 text-meta", notice ? "text-warn" : "text-ink-muted")} role={notice ? "alert" : undefined}>
            {notice || t.consent}{" "}
            {!notice && (
              <>
                <Link href="/privacy" className="text-ink underline">
                  {t.privacy}
                </Link>{" "}
                ·{" "}
                <Link href="/terms" className="text-ink underline">
                  {t.terms}
                </Link>
              </>
            )}
          </p>
        ) : null
      }
    />
  );

  // Live traffic as its own band (load, busiest roads, cameras, parking, fuel), then the reference row:
  // Nearby transit, Air quality, Tomorrow's sunrise. Columns follow the left column's width (<main> is
  // the container), not the viewport's, so they hold whatever the right column takes.
  const cards = (
    <div className="grid gap-5 @min-[560px]:grid-cols-2 @min-[820px]:grid-cols-3">
      <TrafficCard
        className="@min-[560px]:col-span-2 @min-[820px]:col-span-3"
        lang={lang}
        now={now}
        city={ambient?.place}
        traffic={city?.traffic}
        credit={city?.credit}
        down={trafficDown}
        google={google}
        googleAt={google?.at}
        onCameras={coords ? () => openCameras(coords) : undefined}
        footer={
          cityChips.length > 0 && (
            <ul className="flex flex-wrap gap-2">
              {cityChips.map((k) => (
                <li key={k} className="min-w-0 max-w-full">
                  <button type="button" onClick={() => openCity(k)} className="press v6-chip min-h-11 max-w-full gap-2 px-3">
                    {k === "parking" ? <SquareParking aria-hidden className="size-4 shrink-0" /> : <Fuel aria-hidden className="size-4 shrink-0" />}
                    <span className="num truncate">{chipText(k)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )
        }
        state={loading}
        index="003"
        onRetry={cityFeed.reload}
      />
      <TransitCard
        className="xl:min-h-[240px]"
        lang={lang}
        now={now}
        coverage={transit?.coverage ?? "none"}
        departures={transit?.departures ?? []}
        stopName={transit?.stopName}
        stops={transit?.stops}
        walkMin={transit?.walkMin}
        liveBuses={buses.data}
        city={ambient?.place}
        prov={transit?.prov}
        // No stops or buses "from here" for an IP guess: ask for the place instead.
        state={loading ?? (ambient && (approx || !ambient.locatedBy) ? "denied" : "ready")}
        index="005"
        onRetry={reloadAmbient}
        onViewRoutes={openMap}
      />
      <AirCard className="xl:min-h-[240px]" lang={lang} air={air} pm25={air?.pm25} prov={airProv} state={loading} index="006" onRetry={reloadAmbient} />
      <SunCard
        className="xl:min-h-[240px]"
        lang={lang}
        now={now}
        coords={coords}
        timeZone={timeZone}
        photo={photo}
        autoScene={prefs.skyEffects}
        onAutoScene={(on) => setPrefs({ skyEffects: on })}
        state={loading}
        index="007"
      />
    </div>
  );

  const agent = (
    <AgentPanel
      lang={lang}
      expanded={agentWide}
      onExpand={desktop ? () => setAgentWide((x) => !x) : undefined}
      // Desktop: fills the right column under its tabs; hidden (kept mounted) while Map or News is shown.
      className={cn("lg:min-h-0 lg:flex-1", tabs && rail !== "agent" && "hidden")}
      compact={compact}
      status={pill || undefined}
      voice={{
        on: speechOn,
        label: t.voiceReplies,
        hint: prefs.screenReader ? t.voiceRepliesSr : speechOn ? t.voiceOn : t.voiceOff,
        disabled: prefs.screenReader,
        onToggle: toggleVoice,
      }}
      orb={
        // Spoken answers off: no orb at all (a text chat; the composer keeps its mic for dictation).
        !speechOn ? null : compact ? (
          // Compact: a small orb in the header row; the state word sits beside the name.
          <button id="aspire-core" type="button" onClick={onCore} aria-label={t.voice} aria-pressed={phase === "listening" || phase === "speaking"} aria-keyshortcuts="Space Escape" className="press grid size-11 place-items-center rounded-full">
            <VoiceOrb state={orbState} level={voice.level} bands={voice.bands} size={36} weather={orbWeather} lang={lang} label={word} />
          </button>
        ) : (
          <div className="flex flex-col items-center gap-2">
            {/* A name that never changes while focused (a new name would be read over the open mic); the
                state is aria-pressed, the tones and the status region. */}
            <button id="aspire-core" type="button" onClick={onCore} aria-label={t.voice} aria-pressed={phase === "listening" || phase === "speaking"} aria-keyshortcuts="Space Escape" className="press grid place-items-center rounded-full">
              <VoiceOrb state={orbState} level={voice.level} bands={voice.bands} size={96} weather={orbWeather} lang={lang} label={word} />
            </button>
            <p aria-hidden className={cn("min-h-6 text-meta tracking-[0.12em] text-ink-muted uppercase", !pill && "invisible")}>
              {pill || " "}
            </p>
          </div>
        )
      }
      opener={empty ? <h2 id="aspire-greeting">{minute == null ? " " : greetingText}</h2> : undefined}
      messages={
        <>
          {empty && (
            <>
              <p className="text-copy text-ink-muted">{speechOn ? t.tapOrSay : t.typeBelow}</p>
              <ul aria-label={t.suggestionsLabel} className="ag-starters mt-3 flex flex-col">
                {starters.map((s, i) => (
                  <li key={s.kind} className="hud-row" style={{ "--hud-i": i } as CSSProperties}>
                    <button
                      type="button"
                      // The starters unmount once sent: focus moves to the conversation, not to <body>.
                      onClick={() => {
                        if (busy) return;
                        send(s.label);
                        document.getElementById("aspire-thread")?.focus({ preventScroll: true });
                      }}
                      aria-disabled={busy || undefined}
                      className="press ag-starter min-h-11 w-full py-3 text-left text-copy text-ink aria-disabled:opacity-60"
                    >
                      {/* Lettered like every other row: an orange letter, the question, an arrow. */}
                      <span aria-hidden className="ag-starter-k">{String.fromCharCode(65 + i)}.</span>
                      <span className="min-w-0 flex-1">{s.label}</span>
                      <span aria-hidden className="ag-starter-go">{"->"}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <MessageList
            className="mt-3"
            messages={messages}
            lang={lang}
            busy={busy}
            thinking={phase === "thinking"}
            webhooks={settings.webhooks ?? {}}
            onReplay={speechOn ? (m) => voice.replay(m.text, m.lang) : undefined}
            onOpenConnections={() => openSheet("connections")}
            onCameras={openCameras}
            onRetry={(q) => {
              if (phase !== "idle") return;
              voice.unlock();
              void askBrain(q.text, q.lang);
            }}
            address={title}
            briefing={briefing ? { text: briefing.text, lang: briefing.lang, gmailError: briefing.gmailError, headlines: briefing.headlines } : null}
            onReplayBriefing={
              speechOn
                ? () => {
                    if (!briefing || phase !== "idle") return;
                    voice.unlock();
                    void speak(briefing.text, briefing.lang);
                  }
                : undefined
            }
            alarm={alarm}
            onDismissAlarm={() => setAlarm(null)}
            reducedMotion={prefs.calm || undefined}
            announceReplies={false}
          />
        </>
      }
      // The chips wrap to three rows in a narrow panel: shown before a conversation, not during one.
      sources={empty ? sources : []}
      composer={desktop ? composer("pointer-events-auto w-full pb-0") : null}
    />
  );

  const covered = sheet !== null || whereOpen || mapFull || cityTab !== null || cameraAt !== null;
  // Skip links: the agent panel is hidden while the Map or News tab shows, so it comes back first.
  const skipTo = (id: string) => (e: { preventDefault(): void }) => {
    if (!tabs || rail === "agent") return;
    e.preventDefault();
    setRail("agent");
    requestAnimationFrame(() => document.getElementById(id)?.focus());
  };
  return (
    <MotionConfig reducedMotion={prefs.calm ? "always" : "user"}>
      <div lang={HTML_LANG[lang]} className="min-h-dvh bg-bg">
        <a href="#aspire-thread" inert={covered} onClick={skipTo("aspire-thread")} className="skip-link">
          {t.skipToConversation}
        </a>
        {/* Desktop: the orb. Phones: the composer's mic in the dock. */}
        <a href={desktop && speechOn ? "#aspire-core" : "#aspire-mic"} inert={covered} onClick={skipTo(desktop && speechOn ? "aspire-core" : "aspire-mic")} className="skip-link">
          {t.skipToMic}
        </a>

        {/* Under the full-screen map: inert, and on phones not rendered at all (no hidden canvas loops). The
            bar runs edge to edge and stays at the top (it keeps the notch clear itself); the content
            under it uses the whole width: no side margins beyond the gutters. */}
        <div inert={covered} hidden={mapFull && !desktop} className="w-full">
          <TopNav
            lang={lang}
            view={tabs && rail === "map" ? "map" : "overview"}
            onView={onView}
            onSearch={() => openSheet("where")}
            onSettings={() => openSheet("menu")}
            onMyLocation={settings.city && settings.shareLocation !== true ? backToMe : undefined}
            mac={mac}
          />

          <div className="w-full pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))] pb-[calc(var(--dock-h,200px)+16px)] md:px-6 lg:pb-6 [@media(max-height:30rem)]:pb-4">
            <div
              style={{ "--agent-w": agentWide ? "clamp(480px,40vw,760px)" : "clamp(360px,28vw,520px)" } as CSSProperties}
              className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_var(--agent-w)] min-[112.5rem]:grid-cols-[minmax(0,1fr)_clamp(380px,22vw,600px)_var(--agent-w)]"
            >
              <main tabIndex={-1} className="@container flex min-w-0 flex-col gap-5 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                <HeroCard
                  lang={lang}
                  place={place}
                  sky={sky}
                  weather={w}
                  photo={photo}
                  fallback={keptPhoto}
                  onPhotoError={forgetPhoto}
                  timeZone={timeZone}
                  now={now}
                  coords={coords}
                  imperial={imperial}
                  prov={weatherProv}
                  state={loading}
                  effects={prefs.skyEffects && !mapFull}
                  index="001"
                  onOpenMap={openMap}
                  onPlace={() => openSheet("where")}
                />
                {cards}
                {/* Phones: the news under the cards (desktop: in the right column). */}
                {!desktop && news}
              </main>
              {/* The server cannot know the screen: until the page wakes up, a wide screen gets an empty
                  column of the map's own height (CSS decides whether it shows), so the agent does not jump
                  from the middle column to the right one at hydration. */}
              {!ready && (
                <div aria-hidden className="hidden min-w-0 flex-col gap-5 min-[112.5rem]:flex">
                  <div className="hud-panel fr-map-ph h-[clamp(320px,52dvh,560px)] shrink-0">
                    <span className="hud-readout">{"// MAP"}</span>
                    <span className="fr-map-ph-bar">
                      {Array.from({ length: 12 }, (_, i) => (
                        <i key={i} style={{ "--hud-i": i } as CSSProperties} />
                      ))}
                    </span>
                  </div>
                </div>
              )}
              {/* Wide screens: the map over the news, in their own column. */}
              {desktop && wide && (
                <section aria-label={v6.cityMap} className={cn("flex min-w-0 flex-col gap-5", RAIL)}>
                  {!mapFull && map(false, "h-[clamp(320px,52dvh,560px)] shrink-0")}
                  <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{news}</div>
                </section>
              )}
              {/* Phones: a scroll to the agent's end stops above the dock, so the newest reply shows. */}
              <div id="aspire-agent" className={cn("min-w-0 scroll-mt-4 scroll-mb-[calc(var(--dock-h,220px)+8px)] lg:flex lg:scroll-mb-0 lg:flex-col lg:gap-3", RAIL)}>
                {tabs && (
                  <div role="group" aria-label={v6.rail} style={{ "--fr-i": 3 } as CSSProperties} className="fr-seg">
                    {(
                      [
                        ["agent", t.hud.agent, MessageCircle],
                        ["map", v6.tabMap, MapIcon],
                        ["news", v6.news, Newspaper],
                      ] as const
                    ).map(([id, label, Icon]) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={rail === id}
                        // The orange rule under the shown part grows from the left (hud-rule reads data-active).
                        data-active={rail === id || undefined}
                        onClick={() => setRail(id)}
                        onPointerEnter={id === "map" ? () => void prefetchMap() : undefined}
                        className="press hud-rule fr-seg-btn"
                      >
                        <Icon aria-hidden className="size-4 shrink-0" />
                        <span className="truncate">{label}</span>
                      </button>
                    ))}
                  </div>
                )}
                {agent}
                {tabs && rail === "map" && !mapFull && (
                  <section aria-label={v6.cityMap} className="flex min-h-0 flex-1 flex-col">
                    {map(false, "min-h-[320px] flex-1")}
                  </section>
                )}
                {tabs && rail === "news" && <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{news}</div>}
              </div>
            </div>

            {/* The stamp at the foot of the page: how many sources answer, the address, the time zone. It
                wipes in the first time it is scrolled to. */}
            <Reveal as="footer" data-muted className="fr-foot hud-readout">
              {ambient && (
                <span>
                  <span aria-hidden className={cn("mr-1.5 inline-block size-1.5 rounded-full align-middle", answering ? "bg-live" : "bg-warn")} />
                  {fill(t.hud.status, { n: answering, m: 4 })}
                </span>
              )}
              {ambient?.address && <span className="min-w-0 truncate">{ambient.address}</span>}
              {timeZone && (
                <span className="num">
                  {timeZone}
                  {clock?.zone && ` · ${clock.zone}`}
                </span>
              )}
            </Reveal>
          </div>
        </div>

        {/* ---- phones: the composer and the tab bar, above the on-screen keyboard (--kb) ---- */}
        {!desktop && (
          <div
            ref={dock}
            inert={covered}
            hidden={mapFull}
            // Solid, with a hairline on top: the page never shows through the composer or the tabs, and a
            // tap between them never lands on something hidden behind.
            // lg:hidden: the server cannot know the screen, so its markup holds the dock; a wide screen
            // must not paint it for the moment before the page wakes up and drops it.
            className="fr-dock fixed inset-x-0 z-20 [@media(max-height:30rem)]:static lg:hidden pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))]"
            style={{ bottom: "var(--kb, 0px)", paddingBottom: "var(--kb-pad, max(8px, env(safe-area-inset-bottom)))" }}
          >
            {composer("pointer-events-auto w-full pb-0")}
            <nav aria-label={v6.tabBar} className="v6-dock-nav pointer-events-auto mt-2 grid grid-cols-5 gap-1">
              {(
                [
                  [
                    "overview",
                    v6.overview,
                    LayoutDashboard,
                    () => {
                      window.scrollTo({ top: 0, behavior: smooth });
                      document.querySelector<HTMLElement>("main")?.focus({ preventScroll: true });
                    },
                  ],
                  ["map", v6.tabMap, MapIcon, openFullMap],
                  ["saved", v6.tabSaved, Bookmark, () => openSheet("memory")],
                  ["agent", t.hud.agent, MessageCircle, toAgent],
                  // Spoken answers on/off: the same switch as the speaker button in the agent panel's header.
                  // One name that never changes ("Voice"); the state is aria-pressed, the icon and the colour.
                  ["voice", t.voice, speechOn ? Volume2 : VolumeX, toggleVoice],
                ] as const
              ).map(([id, label, Icon, onClick]) => (
                <button
                  key={id}
                  type="button"
                  onClick={id === "voice" && prefs.screenReader ? undefined : onClick}
                  onPointerDown={id === "map" ? () => void prefetchMap() : undefined}
                  // The part of the page on screen carries the orange mark: the agent once it reaches the
                  // middle of the screen, the overview until then.
                  aria-current={(id === "agent" && atAgent) || (id === "overview" && !atAgent) || undefined}
                  aria-pressed={id === "voice" ? speechOn : undefined}
                  aria-disabled={(id === "voice" && prefs.screenReader) || undefined}
                  title={id === "voice" ? (prefs.screenReader ? t.voiceRepliesSr : speechOn ? t.voiceOn : t.voiceOff) : undefined}
                  // Mono, uppercase, and every colour from the button's own state (frame.css): orange for the
                  // part on screen, full ink for spoken answers on, dimmed when the switch is not available.
                  className="press fr-dock-tab"
                >
                  <Icon aria-hidden className="size-5" />
                  <span className="max-w-full text-center leading-tight [overflow-wrap:anywhere]">{label}</span>
                </button>
              ))}
            </nav>
          </div>
        )}

        {mapFull && map(true)}

        {/* The single status region, outside the inert root so it also speaks while a sheet is open. */}
        <p role="status" className="sr-only">
          {/* Not "Listening": said as the mic opens, it would talk over the person. */}
          <span>{orbState === "listening" ? "" : pill}</span> <span>{sheetWord}</span> <span>{conditionsNote}</span>
        </p>
        {/* Screen reader mode: the reply region, here so it still speaks while the agent panel is hidden
            behind the Map or News tab or the app root is inert under a sheet. Keyed: each reply is new. */}
        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {said && (
            <p key={said.id} lang={HTML_LANG[said.lang]}>
              {said.text}
            </p>
          )}
        </div>

        {cameraAt && <CameraSheet lat={cameraAt.lat} lng={cameraAt.lng} lang={lang} onClose={closeCameras} />}
        <CitySheet open={cityTab !== null} onClose={closeCity} lang={lang} city={city} cityName={ambient?.place} now={now} tab={cityTab ?? undefined} />
        <Sheet open={whereOpen && sheet === null} title={t.hud.whereTitle} index="008" closeLabel={t.hud.notNow} onClose={() => answerWhere(false)} onAnnounce={setSheetWord}>
          <WherePrompt
            t={t}
            onAllow={() =>
              setShareLocation(true, false).then((ok) => {
                if (ok) answerWhere();
                return ok;
              })
            }
            onCity={(c) => {
              if (!c) return;
              setCity(c);
              answerWhere();
            }}
            onLater={() => answerWhere(false)}
          />
        </Sheet>
        <Sheet open={sheet === "where"} title={v6.search} index="008" closeLabel={t.close} onClose={closeSheet} onAnnounce={setSheetWord}>
          <WherePrompt
            t={t}
            onAllow={() =>
              setShareLocation(true, false).then((ok) => {
                if (ok) closeSheet();
                return ok;
              })
            }
            onCity={(c) => {
              if (!c) return;
              // A city picked here is the place the person wants to see: it takes over from the GPS.
              forgetPhoto();
              update((d) => ({ ...d, settings: { ...d.settings, city: c, shareLocation: false } }));
              answerWhere();
              closeSheet();
            }}
            onLater={closeSheet}
          />
        </Sheet>
        <Sheet open={sheet === "menu"} title={t.menu} index="009" closeLabel={t.close} onClose={closeSheet} onAnnounce={setSheetWord}>
          <MenuBody
            t={t}
            onNewChat={
              empty
                ? undefined
                : () => {
                    setMessages([]);
                    if (chatUser) startNewChat(chatUser).catch(() => {});
                    closeSheet();
                  }
            }
            onBriefing={() => {
              closeSheet();
              void refreshBriefing();
            }}
            open={openSheet}
            onTranslate={() => {
              voice.stopHandsFree();
              stopSpeech();
              openSheet("translate");
            }}
            translateLabel={TRANSLATE_TEXT[lang].title}
          />
        </Sheet>
        <Sheet open={sheet === "settings"} title={t.settings} index="010" closeLabel={t.close} onClose={closeSheet} onAnnounce={setSheetWord}>
          <SettingsBody
            t={t}
            lang={lang}
            settings={settings}
            busy={busy}
            prefs={prefs}
            setPrefs={setPrefs}
            update={update}
            sample={(v) => {
              voice.unlock();
              void speak(t.voiceSample, lang, v);
            }}
            chooseLang={chooseLang}
            // The promise is handed on: the lookup can take seconds, and the switch shows that it is working.
            setShareLocation={(on) => setShareLocation(on)}
          />
        </Sheet>
        <Sheet open={sheet === "connections"} title={t.connections} index="011" closeLabel={t.close} onClose={closeSheet} onAnnounce={setSheetWord}>
          <ConnectionsBody t={t} webhooks={settings.webhooks ?? {}} update={update} />
        </Sheet>
        <Sheet open={sheet === "memory"} title={t.memory} index="012" closeLabel={t.close} onClose={closeSheet} onAnnounce={setSheetWord}>
          <MemoryBody t={t} lang={lang} device={device} update={update} />
        </Sheet>
        <TranslateSheet open={sheet === "translate"} lang={lang} voice={settings.voice ?? "jarvis"} muted={!speechOn} onClose={closeSheet} onAnnounce={setSheetWord} />
      </div>
    </MotionConfig>
  );
}
