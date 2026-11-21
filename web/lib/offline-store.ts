// What the dashboard last showed, kept on this device (IndexedDB) so Aspire can open with no network.
// One snapshot per place and one news list per query, per signed-in person, written on every good
// load. Nothing here is ever shown as live: a stored snapshot goes through aged() first, which drops
// what would be wrong by now (bus minutes worked out from vehicle positions, old traffic, old air,
// hours that have passed), and the screen labels the rest with the time it was saved.
// The street address, the exact position and the photo are not kept: a kilometre is enough to name
// the place, and Google limits how long its photos may be stored. The nearest stops and taxi ranks
// are kept with their distances, because they are what the transit card shows: someone who reads
// this device's storage can still tell the neighbourhood from them, though not the address.
import type { Ambient, AmbientNextBus, AmbientStop } from "@/lib/ambient-types";
import { HTML_LANG, isLang, type Lang } from "@/lib/lang";
import { UI } from "@/lib/ui-text";

/** The few storage calls this file needs: IndexedDB in the browser, a Map in the tests. */
export interface Shelf {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export interface StoredPlace {
  user: string;
  /** whereKey() of the place it was asked for. */
  where: string;
  lang: Lang;
  /** When the server's answer arrived (ms). */
  savedAt: number;
  data: Ambient;
}

/** One stored headline: the same fields the news card reads. */
export interface StoredHeadline {
  title: string;
  source: string;
  url: string;
  publishedAt: string | null;
  category: string[];
}

export interface StoredNews {
  user: string;
  key: string;
  savedAt: number;
  headlines: StoredHeadline[];
}

/** A person keeps this many places; the one saved longest ago gives way. */
export const MAX_PLACES = 5;
const MAX_NEWS = 5;
const MAX_HEADLINES = 10;
/** A snapshot older than this is not shown at all: even its forecast days have passed. */
export const MAX_KEEP_MS = 7 * 24 * 3600_000;
/** Traffic measured longer ago than this is unknown, not "light". */
export const TRAFFIC_MAX_MS = 20 * 60_000;
/** Air measured longer ago than this is unknown. */
export const AIR_MAX_MS = 3 * 3600_000;
/** After this the sky is no claim about the weather outside right now. */
export const SKY_MAX_MS = 3600_000;
const HOUR_MS = 3600_000;
const MAX_BYTES = 200_000;

const DB = "aspire-offline";
const STORE = "kept";
// Clerk ids are "user_..." with letters and digits; anything else is not used as part of a key.
const USER_RE = /^[A-Za-z0-9_-]{1,128}$/;
const placeKey = (user: string, where: string) => `p|${user}|${where}`;
const newsKey = (user: string, key: string) => `n|${user}|${key}`;

function idbShelf(): Shelf | null {
  if (typeof indexedDB === "undefined") return null;
  let db: Promise<IDBDatabase> | null = null;
  const open = () =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => void req.result.createObjectStore(STORE);
      req.onsuccess = () => {
        const d = req.result;
        // A connection the browser closed (storage cleared, another tab upgrading) is opened again by the next call.
        d.onclose = () => void (db = null);
        d.onversionchange = () => {
          d.close();
          db = null;
        };
        resolve(d);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("blocked"));
    }).catch((e: unknown) => {
      // A failed open is tried again by the next call, not remembered for the whole visit.
      db = null;
      throw e;
    }));
  const run = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) =>
    open().then(
      (d) =>
        new Promise<T>((resolve, reject) => {
          let tx: IDBTransaction;
          try {
            tx = d.transaction(STORE, mode);
          } catch (e) {
            db = null; // the connection is gone: the next call opens a new one
            throw e;
          }
          const req = fn(tx.objectStore(STORE));
          tx.oncomplete = () => resolve(req.result);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        }),
    );
  return {
    get: (key) => run("readonly", (s) => s.get(key)),
    put: (key, value) => run("readwrite", (s) => s.put(value, key)).then(() => undefined),
    delete: (key) => run("readwrite", (s) => s.delete(key)).then(() => undefined),
    keys: () => run("readonly", (s) => s.getAllKeys()).then((all) => all.filter((k): k is string => typeof k === "string")),
  };
}

let shelf: Shelf | null | undefined;
function kept(): Shelf | null {
  if (shelf !== undefined) return shelf;
  try {
    return (shelf = idbShelf());
  } catch {
    return (shelf = null); // a browser that forbids even looking at its storage: the app works without it
  }
}

/** Tests only: run the store on another shelf (null = no storage on this device). */
export const setShelf = (s: Shelf | null | undefined): void => {
  shelf = s;
};

/** A Shelf on a Map, for the tests and for nothing else. */
export function memoryShelf(): Shelf & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    get: async (k) => structuredClone(map.get(k)),
    put: async (k, v) => void map.set(k, structuredClone(v)),
    delete: async (k) => void map.delete(k),
    keys: async () => [...map.keys()],
  };
}

/* ---- the person these snapshots belong to ---- */

// Set by lib/device-store once the signed-in person is known (or remembered while the sign-in service
// cannot be reached), so the dashboard hook needs no user id passed in.
let person: string | null = null;
export const setOfflineUser = (userId: string | null | undefined): void => {
  person = typeof userId === "string" && USER_RE.test(userId) ? userId : null;
};
export const offlineUser = (): string | null => person;

/** True when the browser says there is no network at all. A network with no internet still says false. */
export const isOffline = (): boolean => typeof navigator !== "undefined" && navigator.onLine === false;

/* ---- what goes to disk ---- */

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** The snapshot as it is kept: no street address, no photo, the position to about a kilometre. */
export function forStorage(data: Ambient): Ambient {
  const { address: _address, photo: _photo, ...rest } = data;
  void _address;
  void _photo;
  return { ...rest, coords: data.coords ? { lat: round2(data.coords.lat), lng: round2(data.coords.lng) } : null };
}

const objOrNone = (v: unknown): boolean => v == null || isObj(v);
const listOf = (v: unknown, ok: (x: Record<string, unknown>) => boolean): boolean => Array.isArray(v) && v.every((x) => isObj(x) && ok(x));

/**
 * Trust boundary: whatever sits in storage is checked before it is shown. The shape is checked as
 * far as aged() and the cards walk it (the lists they loop over, the times they read), so a record
 * from another build or a damaged one is refused whole and never half shown.
 */
export function parseStoredPlace(raw: unknown, user: string, where: string): StoredPlace | null {
  if (!isObj(raw) || raw.user !== user || raw.where !== where || !isLang(raw.lang)) return null;
  if (typeof raw.savedAt !== "number" || !Number.isFinite(raw.savedAt)) return null;
  const d = raw.data;
  if (!isObj(d) || !isObj(d.sky) || typeof d.sky.kind !== "string") return null;
  if (!listOf(d.stops, (s) => typeof s.name === "string" && (s.lines === undefined || listOf(s.lines, (l) => typeof l.route === "string" && typeof l.minutes === "number")))) return null;
  const w = d.weather;
  if (w != null && !(isObj(w) && typeof w.tempC === "number" && listOf(w.days, (x) => typeof x.date === "string") && (w.hourly === undefined || listOf(w.hourly, (h) => typeof h.time === "string")))) return null;
  if (!objOrNone(d.air) || !objOrNone(d.traffic) || !objOrNone(d.coords)) return null;
  if (d.nextBus != null && !(isObj(d.nextBus) && typeof d.nextBus.at === "string" && typeof d.nextBus.departsInMin === "number")) return null;
  if (d.timeZone != null && typeof d.timeZone !== "string") return null;
  return { user, where, lang: raw.lang, savedAt: raw.savedAt, data: d as unknown as Ambient };
}

/**
 * Keeps this place's snapshot for `user`, replacing the one before it. A person keeps MAX_PLACES
 * places. Resolves false when nothing was written (no storage, a bad id, a snapshot too large).
 */
export async function savePlace(user: string | null, where: string, lang: Lang, data: Ambient, now = Date.now()): Promise<boolean> {
  const s = kept();
  if (!s || !user || !USER_RE.test(user) || where.length > 120) return false;
  try {
    const record: StoredPlace = { user, where, lang, savedAt: now, data: forStorage(data) };
    if (JSON.stringify(record).length > MAX_BYTES) return false;
    await s.put(placeKey(user, where), record);
    await trim(s, `p|${user}|`, MAX_PLACES);
    return true;
  } catch {
    return false; // storage full or blocked: the app works without it
  }
}

/** Drops the entries saved longest ago until `max` are left under `prefix`. */
async function trim(s: Shelf, prefix: string, max: number): Promise<void> {
  const mine = (await s.keys()).filter((k) => k.startsWith(prefix));
  if (mine.length <= max) return;
  const aged = await Promise.all(mine.map(async (k) => ({ k, at: Number((await s.get(k).catch(() => null) as { savedAt?: unknown } | null)?.savedAt) || 0 })));
  aged.sort((a, b) => a.at - b.at);
  for (const { k } of aged.slice(0, aged.length - max)) await s.delete(k);
}

/** This person's stored snapshot for the place, or null. Another person's is never read. */
export async function loadPlace(user: string | null, where: string, now = Date.now()): Promise<StoredPlace | null> {
  const s = kept();
  if (!s || !user || !USER_RE.test(user)) return null;
  try {
    const rec = parseStoredPlace(await s.get(placeKey(user, where)), user, where);
    if (!rec) return null;
    if (now - rec.savedAt > MAX_KEEP_MS || rec.savedAt > now + HOUR_MS) {
      await s.delete(placeKey(user, where));
      return null;
    }
    return rec;
  } catch {
    return null;
  }
}

const cut = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const headline = (h: Record<string, unknown>): StoredHeadline => ({
  title: cut(h.title, 300),
  source: cut(h.source, 80),
  url: cut(h.url, 2048),
  publishedAt: typeof h.publishedAt === "string" ? h.publishedAt.slice(0, 40) : null,
  category: Array.isArray(h.category) ? h.category.filter((c): c is string => typeof c === "string").slice(0, 5).map((c) => c.slice(0, 30)) : [],
});

/** Keeps the news list last shown for `key` (the card's own query, say "en|MN"). */
export async function saveNews(user: string | null, key: string, headlines: readonly Partial<StoredHeadline>[], now = Date.now()): Promise<boolean> {
  const s = kept();
  if (!s || !user || !USER_RE.test(user) || !key || key.length > 80 || !headlines.length) return false;
  try {
    const list = headlines.slice(0, MAX_HEADLINES).map((h) => headline(h as Record<string, unknown>));
    await s.put(newsKey(user, key), { user, key, savedAt: now, headlines: list } satisfies StoredNews);
    await trim(s, `n|${user}|`, MAX_NEWS);
    return true;
  } catch {
    return false;
  }
}

/** The stored news list for `key`, or null. Links are checked again: only http(s) ones come back. */
export async function loadNews(user: string | null, key: string, now = Date.now()): Promise<StoredNews | null> {
  const s = kept();
  if (!s || !user || !USER_RE.test(user)) return null;
  try {
    const raw = await s.get(newsKey(user, key));
    if (!isObj(raw) || raw.user !== user || raw.key !== key || typeof raw.savedAt !== "number" || !Array.isArray(raw.headlines)) return null;
    if (now - raw.savedAt > MAX_KEEP_MS) return null;
    const headlines = raw.headlines
      .filter(isObj)
      .map(headline)
      .filter((h) => h.title && /^https?:\/\//i.test(h.url))
      .slice(0, MAX_HEADLINES);
    return headlines.length ? { user, key, savedAt: raw.savedAt, headlines } : null;
  } catch {
    return null;
  }
}

/** The news card's two calls, for the person on this device: keep a good list, and get it back when the network is gone. */
export const keepNews = (key: string, headlines: readonly Partial<StoredHeadline>[]): Promise<boolean> => saveNews(offlineUser(), key, headlines);
export const keptNews = (key: string): Promise<StoredNews | null> => loadNews(offlineUser(), key);

/** Removes everything kept for `user` (sign out, or another person signing in on this device). */
export async function clearOffline(user: string | null | undefined): Promise<void> {
  const s = kept();
  if (!s || !user || !USER_RE.test(user)) return;
  try {
    for (const k of await s.keys()) if (k.startsWith(`p|${user}|`) || k.startsWith(`n|${user}|`)) await s.delete(k);
  } catch {
    /* storage blocked: there was nothing to remove */
  }
}

/* ---- what a stored snapshot may still say ---- */

const since = (at: string | undefined, fallback: number): number => {
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? t : fallback;
};

/** YYYY-MM-DD today in `timeZone` (the device's zone when it is unknown or not a valid name). */
function today(timeZone: string | null, now: number): string {
  const parts = (zone?: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  try {
    return parts(timeZone || undefined);
  } catch {
    return parts();
  }
}

function hourNow(timeZone: string | null, now: number): number | null {
  if (!timeZone) return null;
  try {
    const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(now));
    return Number.isInteger(h) && h >= 0 && h <= 23 ? h : null;
  } catch {
    return null;
  }
}

/** A timetable departure that has not left yet. Minutes worked out from a vehicle position are never kept. */
function scheduledBus(b: AmbientNextBus | null | undefined, now: number): AmbientNextBus | null {
  if (!b) return null;
  const timetable = b.kind === "scheduled" || (!b.kind && b.source !== "erdenet-live");
  const at = Date.parse(b.at);
  if (!timetable || !Number.isFinite(at) || !Number.isFinite(b.departsInMin)) return null;
  return at + b.departsInMin * 60_000 > now ? b : null;
}

/**
 * A stored snapshot as it may be shown `now`. Dropped: arrival minutes that came from live vehicle
 * positions or a real-time feed, timetable departures that have left, traffic older than 20 minutes,
 * air older than 3 hours, forecast hours and days that have passed. The stop minutes that stay are
 * still counted from `savedAt`, the way the transit card counts every snapshot. The sky stops being
 * a claim about the weather outside after an hour. Nothing is added or guessed.
 */
export function aged(data: Ambient, savedAt: number, now = Date.now()): Ambient {
  const age = now - savedAt;
  // Erdenet's minutes are estimates from where the buses were; only another source's timetable lines stay.
  const timetable = data.stopsSource !== "erdenet-live";
  const stops: AmbientStop[] = data.stops.map((s) => {
    if (!s.lines) return s;
    const { lines, ...stop } = s;
    const left = timetable ? lines.filter((l) => !l.live && Number.isFinite(l.minutes) && savedAt + l.minutes * 60_000 > now) : [];
    return left.length ? { ...stop, lines: left } : stop;
  });
  const w = data.weather;
  const day = today(data.timeZone, now);
  const weather = w && {
    ...w,
    days: w.days.filter((d) => d.date >= day),
    ...(w.hourly && { hourly: w.hourly.filter((h) => since(h.time, 0) + HOUR_MS > now) }),
  };
  const traffic = data.traffic && now - since(data.traffic.at, savedAt) <= TRAFFIC_MAX_MS ? data.traffic : null;
  const air = data.air && now - since(data.air.at, savedAt) <= AIR_MAX_MS ? data.air : null;
  return {
    ...data,
    sky: age > SKY_MAX_MS ? { ...data.sky, known: false } : data.sky,
    weather,
    air,
    traffic,
    stops,
    nextBus: scheduledBus(data.nextBus, now),
    localHour: hourNow(data.timeZone, now) ?? data.localHour,
  };
}

/* ---- the label ---- */

const clocks = new Map<string, Intl.DateTimeFormat>();
function clock(lang: Lang, timeZone: string | null | undefined, withDay: boolean): Intl.DateTimeFormat {
  const key = `${lang}|${timeZone ?? ""}|${withDay}`;
  let f = clocks.get(key);
  if (!f) {
    const opts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(withDay && { day: "numeric", month: "short" }) };
    try {
      f = new Intl.DateTimeFormat(HTML_LANG[lang], { ...opts, timeZone: timeZone || undefined });
    } catch {
      f = new Intl.DateTimeFormat(HTML_LANG[lang], opts);
    }
    clocks.set(key, f);
  }
  return f;
}

/**
 * The line a screen shows beside stored data: "Saved 14:05, offline", or "Saved 14:05" while the
 * network is there but the server did not answer. A snapshot from another day carries its date.
 */
export function storedLabel(lang: Lang, savedAt: number, { offline = true, timeZone = null, now = Date.now() }: { offline?: boolean; timeZone?: string | null; now?: number } = {}): string {
  const otherDay = today(timeZone, savedAt) !== today(timeZone, now);
  const time = clock(lang, timeZone, otherDay).format(savedAt);
  const t = UI[lang].offline;
  return (offline ? t.savedOffline : t.savedAt).replace("{time}", time);
}
