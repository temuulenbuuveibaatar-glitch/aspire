"use client";
// The live "world around you" snapshot (POST /api/ambient) for the dashboard. Fetched on open, every
// 3 minutes while visible (the server keeps the costly parts cached, so this mostly refreshes buses),
// and again when the tab comes back into view. usePoll keeps the faster live feeds (city cameras,
// parking and fuel every 60 s; Erdenet's live buses every 30 s) fresh while the page is visible. The device position is sent
// in the request body (never the URL, so it stays out of request logs) only when the person turned
// location sharing on; otherwise the city they set, if any; otherwise the server falls back to its
// approximate network location. The last good photo is kept on this device so the hero shows a
// photo the moment the app opens, and keeps showing it when a snapshot comes without one (heroPhoto).
// Every good snapshot is also kept on this device (lib/offline-store). When the network is gone, or
// the server does not answer and nothing is on screen yet, the kept one is shown with `savedAt` set:
// the screen labels it "Saved 14:05, offline", and what would be wrong by now has been dropped.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Ambient, AmbientPhoto } from "@/lib/ambient-types";
import { haversineKm } from "@/lib/geo";
import type { Lang } from "@/lib/lang";
import { aged, isOffline, loadPlace, offlineUser, savePlace } from "@/lib/offline-store";
import { httpsUrl } from "@/lib/utils";

const REFRESH_MS = 3 * 60_000;
/** A tab that comes back sooner than this keeps what it has. */
const STALE_ON_SHOW_MS = 60_000;
/** A fix younger than this is reused: no GPS wake-up per question or refresh. */
const FIX_MAX_AGE_MS = 10 * 60_000;
/** The longest the browser may look for a GPS-grade fix, and then for whatever fix the device has. */
const PRECISE_TIMEOUT_MS = 6_000;
const COARSE_TIMEOUT_MS = 4_000;
/** A lookup that found nothing is not repeated for this long, unless the person asks for it. */
const NO_FIX_REST_MS = 10 * 60_000;
/** The dashboard waits this long for the position, then loads without it (and once more if it arrives). */
const FIX_WAIT_MS = 1_500;
/** After a refusal (429) the dashboard asks again no sooner than this, whatever Retry-After says. */
const MIN_RETRY_MS = 5_000;
/** A place's first answer still not here after this: what was kept is shown, as saved, while the request goes on. */
const STORED_WAIT_MS = 4_000;
/** A request with no answer after this is given up, so the next one can run (a dead network can hold one open for minutes). */
const ASK_MAX_MS = 30_000;

type Fix = { lat: number; lng: number };
let lastFix: (Fix & { at: number }) | null = null;
/** The lookup in flight: every caller meanwhile shares it (one GPS wake-up, one permission question). */
let looking: Promise<Fix | null> | null = null;
/** The last lookup found nothing: when, and whether the person or the browser refused it. */
let noFix: { at: number; refused: boolean } | null = null;
const round = (p: Fix, decimals: number): Fix => {
  const k = 10 ** decimals;
  return { lat: Math.round(p.lat * k) / k, lng: Math.round(p.lng * k) / k };
};

/**
 * The device position rounded to `decimals` (4 = about 11 m), or null when unavailable or refused.
 * A fix from the last 10 minutes is reused, and callers share the one lookup in flight. Phones and
 * tablets are asked for GPS-grade accuracy first (a coarse Wi-Fi/IP fix can be kilometres off and gave
 * wrong stops) and, if that times out, for whatever fix the device has. A device without touch has no
 * GPS, so it gets the coarse try alone. A lookup that found nothing is not repeated for 10 minutes: the
 * dashboard and every question would wait for it again. `retry` is for a location button the person
 * pressed: it asks anyway.
 */
export function devicePosition(decimals = 4, { retry = false }: { retry?: boolean } = {}): Promise<Fix | null> {
  if (lastFix && Date.now() - lastFix.at < FIX_MAX_AGE_MS) return Promise.resolve(round(lastFix, decimals));
  if (typeof navigator === "undefined" || !navigator.geolocation) return Promise.resolve(null);
  if (!looking) {
    if (!retry && noFix && Date.now() - noFix.at < NO_FIX_REST_MS) return Promise.resolve(null);
    let refused = false;
    const ask = (high: boolean) =>
      new Promise<GeolocationPosition | null>((resolve) =>
        navigator.geolocation.getCurrentPosition(
          resolve,
          (e) => {
            refused = e.code === e.PERMISSION_DENIED;
            resolve(null);
          },
          { enableHighAccuracy: high, maximumAge: high ? 60_000 : FIX_MAX_AGE_MS, timeout: high ? PRECISE_TIMEOUT_MS : COARSE_TIMEOUT_MS },
        ),
      );
    // A refusal is final: asking again for a coarse fix would only put the browser's question up twice.
    const found = navigator.maxTouchPoints > 0 ? ask(true).then((p) => p ?? (refused ? null : ask(false))) : ask(false);
    looking = found
      .catch(() => null)
      .then((p) => {
        looking = null;
        lastFix = p ? { lat: p.coords.latitude, lng: p.coords.longitude, at: Date.now() } : null;
        noFix = p ? null : { at: Date.now(), refused };
        return lastFix;
      });
  }
  return looking.then((fix) => fix && round(fix, decimals));
}

/** True when the last lookup failed because the person or the browser said no, not because no fix came in time. */
export const positionRefused = (): boolean => noFix?.refused === true;

/** Tests only. */
export const resetDevicePosition = () => {
  lastFix = null;
  looking = null;
  noFix = null;
};

/** `lookup`, or null once `ms` have passed: the lookup goes on, and its result is kept for the next caller. */
export const within = <T>(lookup: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([lookup, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);

/** About 1 km: enough for the morning briefing's weather. */
export const roundedPosition = () => devicePosition(2);

/* ---- the last good photo, per device (localStorage) ---- */

export interface CachedPhoto extends AmbientPhoto {
  /** The place's label when it was kept (display only: it is translated, so never compared). */
  place: string | null;
  /** When it was kept (ms): Google Places content is kept a day at most. */
  savedAt?: number;
  /** Where it was kept, to 1 decimal (about 10 km): the photo is only reused near there. */
  at?: { lat: number; lng: number };
}

/** A kept photo is reused within this distance of where it was kept (a city and its edges). */
const NEAR_KM = 30;
const latLng = (v: unknown): { lat: number; lng: number } | undefined => {
  const p = v as { lat?: unknown; lng?: unknown } | null;
  return p && typeof p.lat === "number" && typeof p.lng === "number" && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 ? { lat: p.lat, lng: p.lng } : undefined;
};

const GOOGLE_HOST = /(^|\.)(googleusercontent|googleapis|google)\.com$/;
const DAY_MS = 24 * 3600_000;

const PHOTO_KEY = "aspire-photo-v1";
const PHOTO_EVENT = "aspire:photo";
const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/**
 * Trust boundary: whatever sits in storage (or arrives from the API) is checked before it is kept or shown.
 * A Google photo older than a day (or of unknown age) is dropped: Google limits caching Places content.
 */
export function parseCachedPhoto(raw: string | null, now = Date.now()): CachedPhoto | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<CachedPhoto> | null;
    const a = v?.attribution;
    if (!v || !str(v.url, 2048) || !v.url.startsWith("https://") || !a || typeof a.name !== "string" || typeof a.uri !== "string") return null;
    const savedAt = typeof v.savedAt === "number" && Number.isFinite(v.savedAt) ? v.savedAt : undefined;
    if (GOOGLE_HOST.test(new URL(v.url).hostname) && !(savedAt !== undefined && now - savedAt < DAY_MS)) return null;
    const at = latLng(v.at);
    return { url: v.url, attribution: { name: a.name.slice(0, 80), uri: a.uri.slice(0, 512) }, place: str(v.place, 120) ? v.place : null, ...(savedAt !== undefined && { savedAt }), ...(at && { at }) };
  } catch {
    return null;
  }
}

let photoRaw: string | null | undefined;
let photoSnap: CachedPhoto | null = null;
function photoSnapshot(): CachedPhoto | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(PHOTO_KEY);
  } catch {
    // storage blocked: no cache, the hero shows the sky until the photo loads
  }
  if (raw !== photoRaw) {
    photoRaw = raw;
    photoSnap = parseCachedPhoto(raw);
  }
  return photoSnap;
}
function writePhoto(raw: string | null) {
  try {
    if (raw) localStorage.setItem(PHOTO_KEY, raw);
    else localStorage.removeItem(PHOTO_KEY);
  } catch {
    return;
  }
  window.dispatchEvent(new Event(PHOTO_EVENT));
}
function subscribePhoto(cb: () => void): () => void {
  const onStorage = (e: StorageEvent) => e.key === PHOTO_KEY && cb();
  window.addEventListener(PHOTO_EVENT, cb);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(PHOTO_EVENT, cb);
    window.removeEventListener("storage", onStorage);
  };
}

/** Keeps a good photo (with its credit, place and rough position) for the next open. */
export function rememberPhoto(photo: AmbientPhoto | null | undefined, place: string | null, coords?: { lat: number; lng: number } | null) {
  const at = coords ? { lat: Math.round(coords.lat * 10) / 10, lng: Math.round(coords.lng * 10) / 10 } : undefined;
  const p = parseCachedPhoto(JSON.stringify({ ...photo, place, savedAt: Date.now(), at }));
  const cur = photoSnapshot();
  if (p && (p.url !== cur?.url || p.place !== cur?.place || p.at?.lat !== cur?.at?.lat || p.at?.lng !== cur?.at?.lng)) writePhoto(JSON.stringify(p));
}

/** Drops the kept photo: when the person picks another place, or (with its URL) when it fails to load. */
export function forgetPhoto(url?: string) {
  const cur = photoSnapshot();
  if (cur && (url === undefined || httpsUrl(cur.url) === httpsUrl(url))) writePhoto(null);
}

/**
 * The kept photo, unless the snapshot is known to be somewhere else (more than NEAR_KM from where it
 * was kept). A snapshot with no photo, no place or a place label in another language keeps it: the
 * label is translated and the server's photo search can miss, so neither may blank the hero.
 */
export function nearPhoto(ambient: Pick<Ambient, "coords"> | null, cached: CachedPhoto | null): CachedPhoto | null {
  if (!cached) return null;
  const here = ambient?.coords;
  return here && cached.at && haversineKm(here, cached.at) > NEAR_KM ? null : cached;
}

/** The hero's photo: this snapshot's, else the kept one (before the first snapshot and after it alike). */
export const heroPhoto = (ambient: Pick<Ambient, "photo" | "coords"> | null, cached: CachedPhoto | null): AmbientPhoto | null =>
  ambient?.photo ?? nearPhoto(ambient, cached);

/** The last good photo on this device; null on the server and during hydration. */
export function useCachedPhoto(): CachedPhoto | null {
  return useSyncExternalStore(subscribePhoto, photoSnapshot, () => null);
}

function isAmbient(x: unknown): x is Ambient {
  if (!x || typeof x !== "object") return false;
  const a = x as Partial<Ambient>;
  return !!a.sky && typeof a.sky === "object" && typeof a.sky.kind === "string" && Array.isArray(a.stops);
}

/** When to ask again after a refusal (429): its Retry-After in seconds, else (and at most) the normal refresh. */
export function retryAfterMs(res: { headers: { get(name: string): string | null } }): number {
  const s = Number(res.headers.get("Retry-After"));
  return Number.isFinite(s) && s > 0 ? Math.min(Math.max(s * 1000, MIN_RETRY_MS), REFRESH_MS) : REFRESH_MS;
}

/** The place a snapshot was asked for: the device's own position or the typed city. The language is not part of it. */
export const whereKey = (shareLocation: boolean, city: string): string => `${shareLocation ? 1 : 0}|${city}`;

/**
 * The snapshot to show for the place `where`: none while the one in hand was asked for another place.
 * The dashboard then shows its loading state, not the last city's weather, photo and buses under the new name.
 */
export const snapshotFor = <T extends { where: string }>(snap: T | null, where: string): T | null => (snap?.where === where ? snap : null);

/** The snapshot on screen: `savedAt` null = it arrived live; a number = it is a saved copy from then. */
interface Shown {
  data: Ambient;
  at: number;
  where: string;
  savedAt: number | null;
  offline: boolean;
}

export function useAmbient({
  lang,
  shareLocation,
  city = null,
  enabled = true,
}: {
  lang: Lang;
  shareLocation: boolean;
  /** The city the person set (used when location sharing is off or the fix fails). */
  city?: string | null;
  enabled?: boolean;
}): {
  data: Ambient | null;
  at: number | null;
  reload: () => void;
  /** When the snapshot on screen was saved (ms), or null for a live one. Set = show it as "Saved 14:05", never as live. */
  savedAt: number | null;
  /** The saved snapshot is on screen because the network is gone (the label then ends in "offline"). */
  offline: boolean;
} {
  const [snap, setSnap] = useState<Shown | null>(null);
  // The place of the snapshot in hand, and whether it is a saved copy, for load() to read (it cannot see the state).
  const shown = useRef("");
  const stored = useRef(false);
  // Counts what was put on screen, so a kept snapshot that is still being read never replaces a newer one.
  const turn = useRef(0);
  const show = useCallback((s: Shown | null) => {
    shown.current = s?.where ?? "";
    stored.current = s != null && s.savedAt !== null;
    turn.current++;
    setSnap(s);
  }, []);
  const last = useRef(0);
  const inFlight = useRef(false);
  // A load asked for while one is in flight (say, a language switch) runs once it settles,
  // instead of being dropped until the next 10-minute tick.
  const pendingReload = useRef(false);
  // A load went ahead without the position and is waiting to load once more if the fix does arrive.
  const awaitingFix = useRef(false);
  // Per-language snapshots: the language is auto-detected on every message, so switching back
  // and forth must not refetch (or ask for a new geolocation fix) each time.
  const byLang = useRef(new Map<string, { at: number; data: Ambient }>());
  const timer = useRef<number | null>(null);
  const place = city?.trim() || "";
  const opts = useRef({ lang, shareLocation, place, enabled });
  useEffect(() => {
    opts.current = { lang, shareLocation, place, enabled };
  });

  // No answer came: the snapshot in memory or the one kept on this device is shown as saved, with what
  // would be wrong by now dropped. Never as live, and never for a place the person has left meanwhile.
  const showStored = useCallback(
    async (key: string, l: Lang, offline: boolean): Promise<void> => {
      const mine = ++turn.current;
      const held = byLang.current.get(`${l}|${key}`);
      const kept = held ? null : await loadPlace(offlineUser(), key);
      const other = held || kept ? null : [...byLang.current].find(([k]) => k.slice(k.indexOf("|") + 1) === key)?.[1];
      const from = held ?? (kept && { at: kept.savedAt, data: kept.data }) ?? other;
      if (!from || mine !== turn.current || whereKey(opts.current.shareLocation, opts.current.place) !== key) return;
      let data: Ambient;
      try {
        data = aged(from.data, from.at);
      } catch {
        return; // a kept snapshot this build cannot read is not shown at all
      }
      show({ data, at: from.at, where: key, savedAt: from.at, offline });
    },
    [show],
  );

  // The refresh timer and a queued reload call the latest load through this ref (no self-reference).
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const load = useCallback(async (): Promise<void> => {
    if (inFlight.current) {
      pendingReload.current = true;
      return;
    }
    inFlight.current = true;
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    let next = REFRESH_MS;
    try {
      const { lang: l, shareLocation: share, place: c } = opts.current;
      const key = whereKey(share, c);
      // A place's first load gives the position FIX_WAIT_MS: a slow lookup must not hold the dashboard
      // back. Without it the snapshot is the typed city's (or the network's place), and one more load
      // follows if the fix arrives. A refresh has this place on screen already, so it waits for the
      // lookup to end rather than swap good data for a guess.
      const lookup = share ? devicePosition() : null;
      const pos = lookup && (await (shown.current === key ? lookup : within(lookup, FIX_WAIT_MS)));
      if (lookup && !pos && !awaitingFix.current) {
        awaitingFix.current = true;
        void lookup.then((fix) => {
          awaitingFix.current = false;
          if (fix && opts.current.enabled && opts.current.shareLocation) void loadRef.current();
        });
      }
      const where = pos ? { lat: pos.lat, lng: pos.lng } : c ? { city: c.slice(0, 80) } : {};
      // With no network at all nothing is asked: the request could only fail.
      const asked = isOffline()
        ? null
        : fetch("/api/ambient", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ lang: l, ...where }),
            ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" && { signal: AbortSignal.timeout(ASK_MAX_MS) }),
          }).catch(() => null);
      const slow = asked && shown.current !== key ? window.setTimeout(() => void showStored(key, l, false), STORED_WAIT_MS) : null;
      const res = await asked;
      if (slow !== null) window.clearTimeout(slow);
      last.current = Date.now();
      // 401 is handled by the shell's fetch guard (sign in again); 429 and errors keep the last snapshot.
      // A 429 is asked again when the server says so, not a whole refresh later.
      if (res?.status === 429) next = retryAfterMs(res);
      if (res?.ok) {
        const json: unknown = await res.json().catch(() => null);
        if (isAmbient(json)) {
          byLang.current.set(`${l}|${key}`, { at: Date.now(), data: json });
          // Kept for the next outage (without the street address, the exact position and the photo).
          void savePlace(offlineUser(), key, l, json);
          // An answer for a place the person has left meanwhile is kept for a way back, never shown: not
          // its data, and not its photo under the new place's name.
          if (whereKey(opts.current.shareLocation, opts.current.place) === key) {
            if (json.photo) rememberPhoto(json.photo, json.place, json.coords);
            if (opts.current.lang === l) show({ data: json, at: Date.now(), where: key, savedAt: null, offline: false });
          }
        }
      }
      // The network is gone: whatever is shown from now on is the saved copy. The server answered with
      // an error: a live snapshot on screen stays (a 429 is asked again in seconds), and a place with
      // nothing live on screen gets the saved copy. A 401 is a signed-out person: nothing is shown,
      // and a saved copy that came up while the answer was on its way is taken down again.
      if (!res) await showStored(key, l, true);
      else if (res.status === 401) {
        if (stored.current) show(null);
      } else if (!res.ok && (shown.current !== key || stored.current)) await showStored(key, l, false);
    } finally {
      inFlight.current = false;
      // The next refresh always comes REFRESH_MS after the last completed one, whatever triggered it
      // (sooner after a 429).
      if (opts.current.enabled) {
        timer.current = window.setTimeout(() => {
          if (document.visibilityState === "visible") void loadRef.current();
        }, next);
      }
      if (pendingReload.current) {
        pendingReload.current = false;
        void loadRef.current();
      }
    }
  }, [show, showStored]);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  // On open, and again when the language, the location choice or the city changes; a language that was
  // fetched less than REFRESH_MS ago is shown from memory.
  useEffect(() => {
    if (!enabled) return;
    const where = whereKey(shareLocation, place);
    const hit = byLang.current.get(`${lang}|${where}`);
    if (hit && Date.now() - hit.at < REFRESH_MS) {
      show({ ...hit, where, savedAt: null, offline: false });
      return;
    }
    void load();
  }, [enabled, lang, shareLocation, place, load, show]);

  useEffect(() => {
    if (!enabled) return;
    const onShow = () => {
      if (document.visibilityState === "visible" && Date.now() - last.current > STALE_ON_SHOW_MS) void load();
    };
    // The network came back: ask at once. It went away: the label changes to "saved" at once.
    const onNetwork = () => void load();
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("online", onNetwork);
    window.addEventListener("offline", onNetwork);
    return () => {
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("online", onNetwork);
      window.removeEventListener("offline", onNetwork);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
      // Switched off or gone: a fix that arrives late starts no further load.
      opts.current.enabled = false;
    };
  }, [enabled, load]);

  const reload = useCallback(() => void loadRef.current(), []);
  const mine = snapshotFor(snap, whereKey(shareLocation, place));
  return { data: mine?.data ?? null, at: mine?.at ?? null, reload, savedAt: mine?.savedAt ?? null, offline: mine?.savedAt != null && mine.offline };
}

/** A feed that last answered longer ago than this many polls (and at least FEED_GONE_MIN_MS) no longer shows its old value. */
const FEED_GONE_POLLS = 3;
const FEED_GONE_MIN_MS = 2 * 60_000;

/** True once a live feed has been silent too long for its last value (bus positions, free parking spaces) to be shown. */
export const feedGone = (lastAnswerAt: number, everyMs: number, now = Date.now()): boolean => now - lastAnswerAt > Math.max(FEED_GONE_POLLS * everyMs, FEED_GONE_MIN_MS);

/**
 * GET `url` now and every `everyMs` while the page is visible (and on coming back into view); null
 * url = off. `parse` is the trust boundary: it returns null for anything malformed. A failure keeps
 * the last good value and sets `failed`, so a card can say the feed is not answering. After three
 * missed polls in a row (two minutes at least) the last value is dropped: these feeds are live
 * positions and counts, and with no network they must not stay on screen as if they were current.
 * An answer equal to the last one changes nothing (no re-render), so `at` is when the data last changed.
 */
export function usePoll<T>(url: string | null, everyMs: number, parse: (json: unknown) => T | null): { data: T | null; at: number | null; failed: boolean; reload: () => void } {
  const [state, setState] = useState<{ url: string; data: T | null; at: number | null; failed: boolean } | null>(null);
  const parseRef = useRef(parse);
  useEffect(() => {
    parseRef.current = parse;
  });
  const [tick, setTick] = useState(0);
  const last = useRef("");
  // When this feed last gave a good answer, and for which url.
  const answered = useRef({ url: "", at: 0 });
  useEffect(() => {
    if (!url) return;
    let live = true;
    let timer = 0;
    const get = async () => {
      window.clearTimeout(timer);
      if (document.visibilityState === "visible") {
        const res = await fetch(url).catch(() => null);
        const value = res?.ok ? parseRef.current(await res.json().catch(() => null)) : null;
        if (!live) return;
        if (value === null) {
          last.current = "";
          const keep = answered.current.url === url && !feedGone(answered.current.at, everyMs);
          setState((s) => ({ url, data: keep && s?.url === url ? s.data : null, at: keep && s?.url === url ? s.at : null, failed: true }));
        } else {
          answered.current = { url, at: Date.now() };
          const key = `${url}
${JSON.stringify(value)}`;
          if (key !== last.current) {
            last.current = key;
            setState({ url, data: value, at: Date.now(), failed: false });
          }
        }
      }
      if (live) timer = window.setTimeout(get, everyMs);
    };
    const onShow = () => document.visibilityState === "visible" && void get();
    void get();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      live = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [url, everyMs, tick]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  const mine = state && state.url === url ? state : null;
  return { data: mine?.data ?? null, at: mine?.at ?? null, failed: mine?.failed ?? false, reload };
}
