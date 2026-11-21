// The person's state with a time stamp on every item, so the phone and the cloud copy (for
// linked bots) can be merged item by item: memory per key, reminders/routines/lessons per id,
// settings as one object. The newer `updatedAt` wins; deletions are kept as tombstones for 30
// days so an old copy cannot bring a deleted item back. Pure functions, safe on server and client.
import { applyListActions, capItems, keepPrivate, type ListItem, MAX_ITEMS, MAX_LISTS, parseListItem, withoutPrivate } from "@/lib/lists";
import {
  LESSON_LEVELS,
  type ClientAction,
  type DeviceContext,
  type Lesson,
  type Reminder,
  type Routine,
  type Settings,
} from "@/lib/tools/types";

export type Stamp = { updatedAt: string; deleted?: boolean };
export type MemoryItem = { value: string } & Stamp;
export type StampedSettings = Settings & { updatedAt: string };
/** The person's choice to keep a copy of their memory in the cloud for all their devices. Stamped on its own so a settings edit on another device cannot flip it. */
export type CloudSync = { on: boolean; updatedAt: string };

/** Most facts the assistant keeps for one person. The remember tool refuses the next one, and /api/ask reads no more than this. */
export const MEMORY_MAX = 150;

export interface UserState {
  memory: Record<string, MemoryItem>;
  reminders: (Reminder & Stamp)[];
  routines: (Routine & Stamp)[];
  lessons: (Lesson & Stamp)[];
  /** List items (lib/lists.ts), merged by id like reminders. Missing in older copies = none. */
  lists?: (ListItem & Stamp)[];
  settings: StampedSettings;
  /** Missing = never chosen, which means off. The cloud row carrying `on: true` is the consent record (app/api/sync/route.ts). */
  cloudSync?: CloudSync;
}

export const TOMBSTONE_TTL_MS = 30 * 86_400_000;
/** Settings that never leave the device (secrets, and location sharing, which is a per-device choice). */
export const LOCAL_ONLY_SETTINGS = ["gmailRefreshToken", "webhooks", "shareLocation"] as const;

const EPOCH = new Date(0).toISOString();

export function emptyState(): UserState {
  return { memory: {}, reminders: [], routines: [], lessons: [], settings: { updatedAt: EPOCH } };
}

const byAt = (a: { at: string }, b: { at: string }) => a.at.localeCompare(b.at) || 0;

// ---------------------------------------------------------------------------
// Actions from the assistant

function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  return [...list.filter((x) => x.id !== item.id), item];
}

function tombstone<T extends { id: string } & Stamp>(list: T[], id: string, when: string): T[] {
  return list.map((x) => (x.id === id && !x.deleted ? { ...x, deleted: true, updatedAt: when } : x));
}

/** Apply the assistant's actions. Forget/cancel/delete leave tombstones. Card-only actions are ignored. */
export function applyActions(s: UserState, actions: ClientAction[], now: Date): UserState {
  const when = now.toISOString();
  let { memory, reminders, routines, lessons } = s;
  let lists = s.lists ?? [];
  let changed = false;
  for (const a of actions) {
    switch (a.type) {
      case "remember":
        memory = { ...memory, [a.key]: { value: a.value, updatedAt: when } };
        break;
      case "forget":
        if (!memory[a.key] || memory[a.key].deleted) continue;
        memory = { ...memory, [a.key]: { ...memory[a.key], deleted: true, updatedAt: when } };
        break;
      case "reminder":
        reminders = upsert(reminders, { id: a.id, text: a.text, at: a.at, repeatDaily: a.repeatDaily, updatedAt: when });
        break;
      case "cancel_reminder":
        reminders = tombstone(reminders, a.id, when);
        break;
      case "routine":
        routines = upsert(routines, { id: a.id, trigger: a.trigger, steps: a.steps, updatedAt: when });
        break;
      case "delete_routine":
        routines = tombstone(routines, a.id, when);
        break;
      case "lesson":
        lessons = upsert(lessons, { id: a.id, topic: a.topic, level: a.level, step: a.step, score: a.score, updatedAt: when });
        break;
      case "list_add":
      case "list_remove":
      case "list_clear":
        lists = applyListActions(lists, [a], now);
        break;
      default:
        continue; // call / message / calendar are cards, not state
    }
    changed = true;
  }
  if (!changed) return s;
  return { ...s, memory, reminders: [...reminders].sort(byAt), routines, lessons, lists };
}

const plainReminder = ({ id, text, at, repeatDaily }: Reminder): Reminder => ({ id, text, at, repeatDaily });

/** Reminders due now, and the state with daily ones moved to their next time and one-offs tombstoned. */
export function takeDue(s: UserState, now: Date): { due: Reminder[]; next: UserState } {
  const t = now.getTime();
  const due = s.reminders.filter((r) => !r.deleted && new Date(r.at).getTime() <= t);
  if (!due.length) return { due: [], next: s };
  const when = now.toISOString();
  const reminders = s.reminders
    .map((r) => {
      if (!due.includes(r)) return r;
      if (!r.repeatDaily) return { ...r, deleted: true, updatedAt: when };
      return { ...r, at: nextDaily(r.at, now), updatedAt: when };
    })
    .sort(byAt);
  return { due: due.map(plainReminder), next: { ...s, reminders } };
}

/** The first daily occurrence of `at` that is after `now`. */
export function nextDaily(at: string, now: Date): string {
  let t = new Date(at).getTime();
  while (t <= now.getTime()) t += 86_400_000;
  return new Date(t).toISOString();
}

// ---------------------------------------------------------------------------
// Merge

/** a vs b: the newer stamp wins; on a tie a deletion wins, then the larger JSON (deterministic). */
function newer<T extends Stamp>(a: T, b: T): T {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  if (!!a.deleted !== !!b.deleted) return a.deleted ? a : b;
  return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
}

function live<T extends Stamp>(x: T, cutoff: string): boolean {
  return !x.deleted || x.updatedAt >= cutoff;
}

function mergeById<T extends { id: string } & Stamp>(a: T[], b: T[], cutoff: string): T[] {
  const out = new Map<string, T>();
  for (const x of [...a, ...b]) {
    const have = out.get(x.id);
    out.set(x.id, have ? newer(have, x) : x);
  }
  return [...out.values()].filter((x) => live(x, cutoff));
}

/** Item-level merge: per key/id the larger `updatedAt` wins; tombstones older than 30 days are dropped. */
export function mergeState(a: UserState, b: UserState, now: Date): UserState {
  const cutoff = new Date(now.getTime() - TOMBSTONE_TTL_MS).toISOString();
  const memory: Record<string, MemoryItem> = {};
  for (const key of [...new Set([...Object.keys(a.memory), ...Object.keys(b.memory)])].sort()) {
    const x = a.memory[key];
    const y = b.memory[key];
    const winner = x && y ? newer(x, y) : (x ?? y);
    if (live(winner, cutoff)) memory[key] = winner;
  }
  const sortId = <T extends { id: string }>(l: T[]) => l.sort((p, q) => p.id.localeCompare(q.id));
  return {
    memory,
    reminders: sortId(mergeById(a.reminders, b.reminders, cutoff)).sort(byAt),
    routines: sortId(mergeById(a.routines, b.routines, cutoff)),
    lessons: sortId(mergeById(a.lessons, b.lessons, cutoff)),
    lists: sortId(mergeById(a.lists ?? [], b.lists ?? [], cutoff)),
    settings: newer(a.settings, b.settings),
    ...mergedSync(a.cloudSync, b.cloudSync),
  };
}

/** The newer choice wins. The key is left out when neither side ever chose, so older copies keep their shape. */
function mergedSync(a: CloudSync | undefined, b: CloudSync | undefined): { cloudSync?: CloudSync } {
  const winner = a && b ? newer(a, b) : (a ?? b);
  return winner ? { cloudSync: winner } : {};
}

/** True when the person chose to keep their memory on all their devices. */
export function cloudSyncOn(s: UserState | DeviceContext): boolean {
  if ("cloudSync" in s && s.cloudSync) return s.cloudSync.on === true;
  return (s.settings as { cloudSync?: unknown } | undefined)?.cloudSync === true;
}

/**
 * The settings toggle, for the screen's `update((d) => withCloudSync(d, on))`. The flag rides in the
 * device's settings so existing screen code can set it; fromDevice moves it to its own stamped field.
 */
export function withCloudSync(d: DeviceContext, on: boolean): DeviceContext {
  const settings = { ...(d.settings ?? {}) } as Settings & { cloudSync?: boolean };
  if (on) settings.cloudSync = true;
  else delete settings.cloudSync;
  return { ...d, settings };
}

// ---------------------------------------------------------------------------
// Conversions

/** What the assistant sees: no tombstones, no stamps. `connected` is filled in by the caller. */
export function toDevice(s: UserState): DeviceContext {
  const memory: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.memory)) if (!v.deleted) memory[k] = v.value;
  const { updatedAt: _u, ...stored } = s.settings;
  void _u;
  // The screen reads and sets the sync choice as a plain setting. It is listed only when on.
  const settings: Settings = s.cloudSync?.on ? ({ ...stored, cloudSync: true } as Settings) : stored;
  const lists = (s.lists ?? []).filter((x) => !x.deleted).map(plainItem);
  return {
    memory,
    reminders: s.reminders.filter((r) => !r.deleted).map(plainReminder),
    routines: s.routines.filter((r) => !r.deleted).map(({ id, trigger, steps }) => ({ id, trigger, steps })),
    lessons: s.lessons.filter((l) => !l.deleted).map(({ id, topic, level, step, score }) => ({ id, topic, level, step, score })),
    ...(lists.length ? { lists } : {}),
    settings,
  };
}

const plainItem = ({ id, list, text, amount, at, private: p }: ListItem): ListItem => ({ id, list, text, ...(amount !== undefined ? { amount } : {}), at, ...(p ? { private: p } : {}) });

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function diffById<T extends { id: string }>(prev: (T & Stamp)[], next: T[], when: string, plain: (x: T) => T): (T & Stamp)[] {
  const nextById = new Map(next.map((x) => [x.id, plain(x)]));
  const out: (T & Stamp)[] = [];
  for (const old of prev) {
    const now = nextById.get(old.id);
    if (!now) out.push(old.deleted ? old : { ...old, deleted: true, updatedAt: when });
    else if (old.deleted || !same(plain(old), now)) out.push({ ...now, updatedAt: when });
    else out.push(old);
    nextById.delete(old.id);
  }
  for (const x of nextById.values()) out.push({ ...x, updatedAt: when });
  return out;
}

/**
 * Stamp a plain DeviceContext edit (what existing UI code produces) onto the previous state:
 * changed or new items get `now`, removed ones become tombstones. Unchanged input returns `prev`.
 */
export function fromDevice(prev: UserState, d: DeviceContext, now: Date): UserState {
  const when = now.toISOString();
  let changed = false;
  const memory: Record<string, MemoryItem> = {};
  for (const [k, old] of Object.entries(prev.memory)) {
    if (k in d.memory) {
      if (old.deleted || old.value !== d.memory[k]) {
        memory[k] = { value: d.memory[k], updatedAt: when };
        changed = true;
      } else memory[k] = old;
    } else if (!old.deleted) {
      memory[k] = { ...old, deleted: true, updatedAt: when };
      changed = true;
    } else memory[k] = old;
  }
  for (const [k, v] of Object.entries(d.memory)) {
    if (!(k in prev.memory)) {
      memory[k] = { value: v, updatedAt: when };
      changed = true;
    }
  }
  const reminders = diffById(prev.reminders, d.reminders, when, plainReminder).sort(byAt);
  // A context without routines/lessons (older callers) leaves them untouched instead of deleting them.
  const routines =
    d.routines === undefined ? prev.routines : diffById(prev.routines, d.routines, when, ({ id, trigger, steps }: Routine) => ({ id, trigger, steps }));
  const lessons =
    d.lessons === undefined
      ? prev.lessons
      : diffById(prev.lessons, d.lessons, when, ({ id, topic, level, step, score }: Lesson) => ({ id, topic, level, step, score }));
  const prevLists = prev.lists ?? [];
  const lists = d.lists === undefined ? prevLists : diffById(prevLists, d.lists, when, plainItem);
  const { updatedAt: _u, ...oldSettings } = prev.settings;
  void _u;
  // The sync choice is not a setting in storage: it has its own stamp, so it is taken out before comparing.
  const { cloudSync: wantSync, ...newSettings } = (d.settings ?? {}) as Settings & { cloudSync?: unknown };
  // A context with no settings at all (older callers) leaves the choice as it was.
  const syncChanged = d.settings !== undefined && (wantSync === true) !== (prev.cloudSync?.on === true);
  const cloudSync: CloudSync | undefined = syncChanged ? { on: wantSync === true, updatedAt: when } : prev.cloudSync;
  const settingsChanged = !same(oldSettings, newSettings);
  const settings = settingsChanged ? { ...newSettings, updatedAt: when } : prev.settings;
  changed =
    changed ||
    settingsChanged ||
    syncChanged ||
    !same(reminders, prev.reminders) ||
    !same(routines, prev.routines) ||
    !same(lessons, prev.lessons) ||
    !same(lists, prevLists);
  if (!changed) return prev;
  return { memory, reminders, routines, lessons, lists, settings, ...(cloudSync ? { cloudSync } : {}) };
}

/** The copy that may leave the device: no Gmail refresh token, no webhook URLs, no medicine items; lists capped to fit a sync body. */
export function stripLocalOnly(s: UserState): UserState {
  const settings = { ...s.settings };
  for (const k of LOCAL_ONLY_SETTINGS) delete settings[k];
  return { ...s, settings, lists: capItems(withoutPrivate(s.lists ?? [])) };
}

/** Put the device-only settings of `local` back onto a merged state. */
export function keepLocalOnly(merged: UserState, local: UserState): UserState {
  const settings = { ...merged.settings };
  for (const k of LOCAL_ONLY_SETTINGS) {
    if (local.settings[k] !== undefined) (settings as Record<string, unknown>)[k] = local.settings[k];
    else delete settings[k];
  }
  const lists = keepPrivate(merged.lists ?? [], local.lists ?? []);
  return same(settings, merged.settings) && same(lists, merged.lists ?? []) ? merged : { ...merged, settings, lists };
}

// ---------------------------------------------------------------------------
// Parsing untrusted input (PUT /api/sync bodies, localStorage, database rows)

// Memory: MEMORY_MAX live facts plus room for the tombstones of deleted ones (kept 30 days).
const LIMITS = { memory: MEMORY_MAX * 2, reminders: 100, routines: 50, lessons: 50 };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : null);
const clampInt = (v: unknown, min: number, max: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : min;

function stamp(raw: Record<string, unknown>): Stamp | null {
  if (!isTime(raw.updatedAt)) return null;
  return raw.deleted === true ? { updatedAt: raw.updatedAt, deleted: true } : { updatedAt: raw.updatedAt };
}

/** A typed city name: no control characters or markup, at most 80 characters. */
export function cleanCity(v: string): string {
  return v.replace(/[\u0000-\u001f\u007f<>{}]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
}

function parseSettings(raw: unknown): StampedSettings {
  if (!isObj(raw) || !isTime(raw.updatedAt)) return { updatedAt: EPOCH };
  const s: StampedSettings = { updatedAt: raw.updatedAt };
  if (raw.voice === "jarvis" || raw.voice === "friday") s.voice = raw.voice;
  if (raw.title === "mr" || raw.title === "mrs" || raw.title === "") s.title = raw.title;
  if (typeof raw.gmailRefreshToken === "string") s.gmailRefreshToken = raw.gmailRefreshToken.slice(0, 2000);
  if (typeof raw.gmailConnected === "boolean") s.gmailConnected = raw.gmailConnected;
  if (typeof raw.shareLocation === "boolean") s.shareLocation = raw.shareLocation;
  const city = typeof raw.city === "string" ? cleanCity(raw.city) : "";
  if (city) s.city = city;
  if (typeof raw.lastBriefingDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastBriefingDate)) s.lastBriefingDate = raw.lastBriefingDate;
  if (isObj(raw.webhooks)) {
    const w: { discord?: string; slack?: string } = {};
    if (typeof raw.webhooks.discord === "string") w.discord = raw.webhooks.discord.slice(0, 500);
    if (typeof raw.webhooks.slack === "string") w.slack = raw.webhooks.slack.slice(0, 500);
    s.webhooks = w;
  }
  return s;
}

function parseList<T>(raw: unknown, max: number, item: (x: Record<string, unknown>) => T | null): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const x of raw) {
    if (out.length >= max) break;
    const v = isObj(x) ? item(x) : null;
    if (v) out.push(v);
  }
  return out;
}

/** A clean UserState from untrusted JSON, or null when it is not one at all. */
export function parseState(raw: unknown): UserState | null {
  if (!isObj(raw) || !isObj(raw.memory) || !Array.isArray(raw.reminders)) return null;
  let found: [string, MemoryItem][] = [];
  for (const [k, v] of Object.entries(raw.memory)) {
    if (found.length >= LIMITS.memory * 4) break; // a bound on the work, whatever the body holds
    if (!isObj(v) || typeof v.value !== "string") continue;
    const st = stamp(v);
    if (st) found.push([k.slice(0, 60), { value: v.value.slice(0, 500), ...st }]);
  }
  if (found.length > LIMITS.memory) {
    // More than fits. The oldest tombstones go first: cutting at a fixed count, as this used to,
    // dropped whatever came last, and after many deletions that was a fact the person still had.
    const gone = found.filter(([, m]) => m.deleted).sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
    const drop = new Set(gone.slice(0, found.length - LIMITS.memory).map(([k]) => k));
    found = found.filter(([k, m]) => !(m.deleted && drop.has(k))).slice(0, LIMITS.memory);
  }
  const memory: Record<string, MemoryItem> = Object.fromEntries(found);
  const reminders = parseList(raw.reminders, LIMITS.reminders, (r) => {
    const st = stamp(r);
    const id = text(r.id, 40);
    const t = text(r.text, 300);
    if (!st || !id || t === null || !isTime(r.at)) return null;
    return { id, text: t, at: new Date(r.at).toISOString(), repeatDaily: r.repeatDaily === true, ...st };
  }).sort(byAt);
  const routines = parseList(raw.routines, LIMITS.routines, (r) => {
    const st = stamp(r);
    const id = text(r.id, 40);
    const trigger = text(r.trigger, 60);
    const steps = text(r.steps, 500);
    if (!st || !id || trigger === null || steps === null) return null;
    return { id, trigger, steps, ...st };
  });
  const lessons = parseList(raw.lessons, LIMITS.lessons, (l) => {
    const st = stamp(l);
    const id = text(l.id, 40);
    const topic = text(l.topic, 120);
    if (!st || !id || topic === null) return null;
    const level = (LESSON_LEVELS as readonly unknown[]).includes(l.level) ? (l.level as string) : "beginner";
    return { id, topic, level, step: clampInt(l.step, 1, 1000), score: clampInt(l.score, 0, 100), ...st };
  });
  const lists = capItems(
    parseList(raw.lists, MAX_LISTS * MAX_ITEMS, (x) => {
      const st = stamp(x);
      const item = parseListItem(x);
      return st && item ? { ...item, ...st } : null;
    }),
  );
  const sync = raw.cloudSync;
  const cloudSync: CloudSync | undefined =
    isObj(sync) && typeof sync.on === "boolean" && isTime(sync.updatedAt) ? { on: sync.on, updatedAt: sync.updatedAt } : undefined;
  return { memory, reminders, routines, lessons, lists, settings: parseSettings(raw.settings), ...(cloudSync ? { cloudSync } : {}) };
}
