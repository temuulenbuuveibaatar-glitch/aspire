"use client";
// The person's memory, reminders, routines, lessons and settings. They live on the device
// (localStorage, one key per signed-in user: `aspire:<userId>:v2`) as a stamped UserState
// (lib/state.ts). When the person linked a bot (cloud sync on), the device pulls the cloud copy
// on open and pushes after changes; both sides merge item by item, so nothing is overwritten.
// The id of the person who last used Aspire here is remembered too: with no network the sign-in
// service cannot answer, and without an id nothing saved on the device could be shown. An id that
// is only remembered opens what is on the device and nothing else: the cloud copy is neither read
// nor written until the sign-in service has named the person, because the server goes by the
// session cookie, which may belong to somebody else by now.
import { useAuth } from "@clerk/nextjs";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { beep } from "@/lib/earcon";
import { clearOffline, isOffline, setOfflineUser } from "@/lib/offline-store";
import {
  emptyState,
  fromDevice,
  keepLocalOnly,
  mergeState,
  nextDaily,
  parseState,
  stripLocalOnly,
  toDevice,
  type UserState,
} from "@/lib/state";
import type { ClientAction, DeviceContext, Reminder } from "@/lib/tools/types";

export const LEGACY_KEYS = ["aspire-device-v1", "emee-device-v1"] as const; // emee = before the rename
export const stateKey = (userId: string) => `aspire:${userId}:v2`;
/** Window event that asks every useUserState to pull/push now (e.g. right after linking a bot). */
export const SYNC_EVENT = "aspire:sync";

const PUSH_DELAY_MS = 1500;

// ---------------------------------------------------------------------------
// DeviceContext helpers (kept for existing callers; the stamping happens in useDevice's update).

export function applyActions(d: DeviceContext, actions: ClientAction[]): DeviceContext {
  let memory = { ...d.memory };
  let reminders = [...d.reminders];
  let routines = [...(d.routines ?? [])];
  let lessons = [...(d.lessons ?? [])];
  let lists = [...(d.lists ?? [])];
  for (const a of actions) {
    if (a.type === "remember") memory[a.key] = a.value;
    if (a.type === "forget") {
      const { [a.key]: _gone, ...rest } = memory;
      void _gone;
      memory = rest;
    }
    if (a.type === "reminder") reminders = [...reminders.filter((r) => r.id !== a.id), { id: a.id, text: a.text, at: a.at, repeatDaily: a.repeatDaily }];
    if (a.type === "cancel_reminder") reminders = reminders.filter((r) => r.id !== a.id);
    if (a.type === "routine") routines = [...routines.filter((r) => r.id !== a.id), { id: a.id, trigger: a.trigger, steps: a.steps }];
    if (a.type === "delete_routine") routines = routines.filter((r) => r.id !== a.id);
    if (a.type === "lesson")
      lessons = [...lessons.filter((l) => l.id !== a.id), { id: a.id, topic: a.topic, level: a.level, step: a.step, score: a.score }];
    if (a.type === "list_add") lists = [...lists.filter((x) => x.id !== a.item.id), a.item];
    if (a.type === "list_remove") lists = lists.filter((x) => x.id !== a.id);
    if (a.type === "list_clear") lists = lists.filter((x) => x.list !== a.list);
  }
  reminders.sort((a, b) => a.at.localeCompare(b.at));
  return { ...d, memory, reminders, routines, lessons, lists };
}

/** Reminders that are due now, and the list with them rescheduled (daily) or removed. */
export function takeDue(d: DeviceContext, now: Date): { due: Reminder[]; next: DeviceContext } {
  const due = d.reminders.filter((r) => new Date(r.at).getTime() <= now.getTime());
  if (!due.length) return { due, next: d };
  const reminders = d.reminders
    .flatMap((r) => {
      if (!due.includes(r)) return [r];
      if (!r.repeatDaily) return [];
      return [{ ...r, at: nextDaily(r.at, now) }];
    })
    .sort((a, b) => a.at.localeCompare(b.at));
  return { due, next: { ...d, reminders } };
}

// ---------------------------------------------------------------------------
// Storage

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** v1 storage (a plain DeviceContext) -> stamped state, every item stamped `now`. */
export function migrateLegacy(raw: unknown, now: Date): UserState {
  if (!isObj(raw) || !isObj(raw.memory) || !Array.isArray(raw.reminders)) return emptyState();
  const when = now.toISOString();
  // Stamp everything, then let parseState drop anything malformed.
  const stampAll = (l: unknown) => (Array.isArray(l) ? l.filter(isObj).map((x) => ({ ...x, updatedAt: when })) : []);
  const memory: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw.memory)) if (typeof v === "string") memory[k] = { value: v, updatedAt: when };
  const settings = isObj(raw.settings) && Object.keys(raw.settings).length ? { ...raw.settings, updatedAt: when } : undefined;
  return (
    parseState({
      memory,
      reminders: stampAll(raw.reminders),
      routines: stampAll(raw.routines),
      lessons: stampAll(raw.lessons),
      settings,
    }) ?? emptyState()
  );
}

function readJson(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null; // storage blocked or corrupt
  }
}

/** This user's saved state; on first load the old single-user storage is moved in (once). */
export function loadState(userId: string, now = new Date()): UserState {
  const saved = parseState(readJson(stateKey(userId)));
  if (saved) return saved;
  for (const key of LEGACY_KEYS) {
    const legacy = readJson(key);
    if (!legacy) continue;
    const migrated = migrateLegacy(legacy, now);
    saveState(userId, migrated);
    try {
      for (const k of LEGACY_KEYS) localStorage.removeItem(k); // so a second account on this device starts clean
    } catch {
      /* ignore */
    }
    return migrated;
  }
  return emptyState();
}

export function saveState(userId: string, s: UserState): void {
  try {
    localStorage.setItem(stateKey(userId), JSON.stringify(s));
  } catch {
    /* storage unavailable: keep in memory for this visit */
  }
}

// ---------------------------------------------------------------------------
// The person on this device, for when the sign-in service cannot be reached

const LAST_USER_KEY = "aspire-last-user";
/** The sign-in service gets this long to answer before the person who last used Aspire here is assumed. */
export const AUTH_WAIT_MS = 6_000;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** The id of the person who last used Aspire on this device, or null (none, signed out, storage blocked). */
export function lastUser(): string | null {
  try {
    const v = localStorage.getItem(LAST_USER_KEY);
    return v && USER_ID_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** A word to the service worker (public/sw.js). Without one, or before it runs, nothing is kept and nothing needs saying. */
function tellWorker(message: { type: "aspire:signed-in"; page: boolean } | { type: "aspire:signed-out" }): void {
  try {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    // A first visit is not controlled by the worker yet: the message waits until it runs.
    if (sw.controller) sw.controller.postMessage(message);
    else void sw.ready.then((reg) => reg.active?.postMessage(message)).catch(() => undefined);
  } catch {
    /* no service worker here: no page is kept */
  }
}

// Did this page's own HTML hold the app? React reads the server's snapshot only while it takes over
// HTML the server made, so that read is the answer. The app reached by a link from the opening page
// (signing in without a page load) is drawn in the browser, and the HTML underneath is the opening
// page: the service worker must not keep that as the app page.
let serverMade = false;
const neverChanges = () => () => undefined;
const snapshot = () => 0;
const serverSnapshot = () => {
  if (typeof window !== "undefined") serverMade = true;
  return 0;
};
/** Tests only. */
export const setServerMade = (v: boolean): void => {
  serverMade = v;
};

/**
 * Notes who is signed in, as the sign-in service named them. When it is someone else than before,
 * what was kept offline for the other person goes. The service worker is told that the app is on
 * screen for a signed-in person, so it keeps the app page for opening with no network.
 */
export function rememberUser(userId: string): void {
  if (!USER_ID_RE.test(userId)) return;
  const before = lastUser();
  if (before && before !== userId) void clearOffline(before);
  try {
    if (before !== userId) localStorage.setItem(LAST_USER_KEY, userId);
  } catch {
    /* storage blocked: offline opening is not available on this device */
  }
  setOfflineUser(userId);
  tellWorker({ type: "aspire:signed-in", page: serverMade });
}

/**
 * Sign out: the remembered id, the dashboard data kept for offline use and the app page the service
 * worker kept all go, so the next person on this device is not shown the last one's screen offline.
 * Memory and reminders stay under the person's own key, as they did before.
 */
export function forgetUser(): void {
  const before = lastUser();
  try {
    localStorage.removeItem(LAST_USER_KEY);
  } catch {
    /* storage blocked: nothing was remembered */
  }
  setOfflineUser(null);
  void clearOffline(before);
  tellWorker({ type: "aspire:signed-out" });
}

/**
 * The signed-in person's id, or, while the sign-in service has not answered, the id remembered on
 * this device: at once with no network, after AUTH_WAIT_MS otherwise. Signed out (the service said
 * so, with a network) is null and forgets the remembered id. The service's "nobody" counts only
 * with a network: said without one it may only mean the service could not ask, so the remembered
 * person stays until the network is back and the service has had AUTH_WAIT_MS to say otherwise.
 */
export function useKnownUser(userId: string | null | undefined): string | null | undefined {
  const [assumed, setAssumed] = useState<string | null>(null);
  useEffect(() => {
    if (userId) {
      rememberUser(userId);
      // The service has spoken: an id assumed earlier never comes back in its place.
      return () => setAssumed(null);
    }
    const assume = () => {
      const last = lastUser();
      setOfflineUser(last);
      setAssumed(last);
    };
    const signedOut = () => {
      forgetUser();
      setAssumed(null);
    };
    // No network: the remembered person, at once. A network and "nobody": signed out, at once.
    // A network and no answer yet: the remembered person, once the service has had its time.
    const gone = isOffline();
    let timer = setTimeout(!gone && userId === null ? signedOut : assume, gone || userId === null ? 0 : AUTH_WAIT_MS);
    const onOffline = () => {
      clearTimeout(timer);
      assume();
    };
    const onOnline = () => {
      if (userId !== null) return;
      clearTimeout(timer);
      timer = setTimeout(signedOut, AUTH_WAIT_MS);
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, [userId]);
  return userId || assumed;
}

// ---------------------------------------------------------------------------
// A due reminder's own sound

type AudioCtor = typeof AudioContext;
const audioCtor = (): AudioCtor | undefined =>
  typeof window === "undefined" ? undefined : (window.AudioContext ?? (window as { webkitAudioContext?: AudioCtor }).webkitAudioContext);

let bell: AudioContext | null = null;
/** The bell was started inside a touch once: no later touch needs to do it again. */
let bellPrimed = false;
let bellRest: ReturnType<typeof setTimeout> | undefined;
/** How long a browser gets to start the sound before the ring counts as not heard. */
const BELL_START_MS = 500;
/** The three tones take under a second; after this the sound is put to sleep again. */
const BELL_REST_MS = 1_500;

/**
 * Call inside a tap or a key press. Safari on a phone lets a page make sound only when the sound
 * was first started by a touch, and a reminder comes from a timer: so the bell is started once in
 * a touch and put straight back to sleep, and can then ring later by itself. Nothing is heard here.
 */
export function primeReminderSound(): void {
  try {
    const Ctx = audioCtor();
    if (!Ctx) return;
    if (bellPrimed) return;
    const ctx = (bell ??= new Ctx());
    if (ctx.state !== "suspended") return;
    void ctx
      .resume()
      // Asleep again at once unless a ring is on its way out: an open sound path would keep the device's audio awake.
      .then(() => {
        bellPrimed = true;
        return bellRest === undefined ? ctx.suspend() : undefined;
      })
      .catch(() => undefined);
  } catch {
    /* no sound on this device */
  }
}

/** Runs `fn` inside the person's next tap or key press, once. Returns the undo. */
function onNextTouch(fn: () => void): () => void {
  const run = () => {
    off();
    fn();
  };
  const off = () => {
    window.removeEventListener("pointerdown", run);
    window.removeEventListener("keydown", run);
  };
  window.addEventListener("pointerdown", run, { passive: true });
  window.addEventListener("keydown", run);
  return off;
}

/**
 * Three rising tones made on this device: a due reminder is heard with no network and no speech
 * service. Resolves true only when the sound really started. False: the browser has no sound, or
 * blocks it because the page has not been touched yet (the banner still shows the reminder). The
 * sound is put to sleep again once the tones are out.
 */
export async function ringReminder(): Promise<boolean> {
  try {
    const Ctx = audioCtor();
    if (!Ctx) return false;
    const ctx = (bell ??= new Ctx());
    // A browser that will not start sound without a touch leaves resume() waiting for ever: it gets half a second.
    if (ctx.state !== "running") await Promise.race([ctx.resume(), new Promise((resolve) => setTimeout(resolve, BELL_START_MS))]);
    if (ctx.state !== "running") return false;
    [660, 880, 1100].forEach((hz, i) => beep(ctx, hz, 180, i * 0.25));
    clearTimeout(bellRest);
    bellRest = setTimeout(() => {
      bellRest = undefined;
      void ctx.suspend().catch(() => undefined);
    }, BELL_REST_MS);
    return true;
  } catch {
    return false;
  }
}

/** Tests only: forget the bell made for an earlier test. */
export const resetReminderSound = (): void => {
  clearTimeout(bellRest);
  bellRest = undefined;
  bell = null;
  bellPrimed = false;
};

// ---------------------------------------------------------------------------
// Hooks

type SyncMode = "unknown" | "linked" | "off";

/**
 * The signed-in person's stamped state. `userId` null = not known yet (state stays empty and
 * nothing is stored). When a bot is linked, changes are pushed to /api/sync and the cloud copy
 * is pulled on open, on SYNC_EVENT and when the tab becomes visible again. `loaded` turns true once
 * this user's saved copy has been read from the device: until then the empty state means "not known
 * yet", not "nothing saved" (no place, never briefed).
 * `cloud` false = the id is only the one remembered on this device, not yet named by the sign-in
 * service: the state is read and changed on the device, and /api/sync is not called at all. The
 * server answers for whoever the session cookie names, and mixing that person's cloud copy into
 * the remembered person's state would hand one person's memory to another.
 */
export function useUserState(userId: string | null | undefined, cloud = true) {
  const [state, setState] = useState<UserState>(emptyState);
  const [loaded, setLoaded] = useState(false);
  const ref = useRef(state);
  const sync = useRef<SyncMode>("unknown");
  const pushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [linked, setLinked] = useState(false);

  const commit = useCallback(
    (next: UserState) => {
      if (next === ref.current) return;
      ref.current = next;
      setState(next);
      if (userId) saveState(userId, next);
    },
    [userId],
  );

  /** Merge a cloud copy into the device copy (device-only settings stay as they are). */
  const absorb = useCallback(
    (remote: UserState | null) => {
      if (!remote) return;
      const local = ref.current;
      const merged = keepLocalOnly(mergeState(local, remote, new Date()), local);
      if (JSON.stringify(merged) !== JSON.stringify(local)) commit(merged);
    },
    [commit],
  );

  const setMode = useCallback((mode: SyncMode) => {
    sync.current = mode;
    setLinked(mode === "linked");
  }, []);

  const push = useCallback(async () => {
    if (!userId || !cloud || sync.current !== "linked") return;
    try {
      const res = await fetch("/api/sync", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: stripLocalOnly(ref.current) }),
      });
      if (res.status === 409) return setMode("off");
      if (!res.ok) return;
      const body = (await res.json().catch(() => null)) as { state?: unknown } | null;
      absorb(parseState(body?.state));
    } catch {
      /* offline: the next change or pull tries again */
    }
  }, [userId, cloud, absorb, setMode]);

  const pull = useCallback(async () => {
    if (!userId || !cloud) return;
    try {
      const res = await fetch("/api/sync", { cache: "no-store" });
      if (res.status === 204 || res.status === 409 || res.status === 401 || res.status === 503) return setMode("off");
      if (!res.ok) return;
      setMode("linked");
      const body = (await res.json().catch(() => null)) as { state?: unknown } | null;
      const remote = parseState(body?.state);
      absorb(remote);
      // Send what only this device has (e.g. everything, right after linking).
      if (!remote || JSON.stringify(stripLocalOnly(ref.current)) !== JSON.stringify(remote)) await push();
    } catch {
      /* offline */
    }
  }, [userId, cloud, absorb, push, setMode]);

  // Load this user's copy when the id becomes known.
  useEffect(() => {
    const saved = userId ? loadState(userId) : emptyState();
    ref.current = saved;
    /* eslint-disable react-hooks/set-state-in-effect -- browser-only storage is read after mount */
    setState(saved);
    setLoaded(!!userId);
    /* eslint-enable react-hooks/set-state-in-effect */
    setMode("unknown");
  }, [userId, setMode]);

  // Then pull the cloud copy: at once for a named person, and for a remembered one only when the
  // sign-in service names the same id (the device copy is not read a second time for that).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- pull() changes state only after the server has answered
    if (userId) void pull();
  }, [userId, pull]);

  useEffect(() => {
    if (!userId) return;
    const onSync = () => void pull();
    // Back to the tab: pick up what the bots changed (only when sync is on; linking fires SYNC_EVENT).
    const onVisible = () => document.visibilityState === "visible" && sync.current === "linked" && void pull();
    window.addEventListener(SYNC_EVENT, onSync);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener(SYNC_EVENT, onSync);
      document.removeEventListener("visibilitychange", onVisible);
      if (pushTimer.current) clearTimeout(pushTimer.current);
    };
  }, [userId, pull]);

  const update = useCallback(
    (fn: (s: UserState) => UserState) => {
      const before = ref.current;
      commit(fn(before));
      if (ref.current === before || sync.current !== "linked") return;
      if (pushTimer.current) clearTimeout(pushTimer.current);
      pushTimer.current = setTimeout(() => void push(), PUSH_DELAY_MS);
    },
    [commit, push],
  );

  return { state, update, linked, loaded };
}

/** The signed-in person's device context (plain, unstamped) for the assistant UI; `loaded` as in useUserState. */
export function useDevice() {
  const { userId } = useAuth();
  // Read only for its side: it notes that this page's HTML was the app (see serverMade).
  useSyncExternalStore(neverChanges, snapshot, serverSnapshot);
  // With no network the sign-in service stays silent: the person who last used Aspire here is assumed.
  const known = useKnownUser(userId);
  // The cloud copy belongs to the session: it is used only for an id the sign-in service named.
  const { state, update, loaded } = useUserState(known, !!userId);
  const device = useMemo(() => toDevice(state), [state]);
  // Someone with a reminder waiting: their next touch makes the bell able to ring from a timer.
  const waiting = device.reminders.length > 0;
  useEffect(() => (waiting ? onNextTouch(primeReminderSound) : undefined), [waiting]);
  const updateDevice = useCallback(
    (fn: (d: DeviceContext) => DeviceContext) => update((s) => fromDevice(s, fn(toDevice(s)), new Date())),
    [update],
  );
  return { device, update: updateDevice, loaded };
}
