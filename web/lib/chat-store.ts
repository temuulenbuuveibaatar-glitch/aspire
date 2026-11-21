// The conversation, kept on the person's own device so it is still there after the tab is closed.
// One IndexedDB record per signed-in person: the last CHAT_MAX messages, a short summary of the
// older ones and the time "New chat" was last pressed. Nothing here is sent anywhere except the
// two small pieces a question carries (askContext) and the turns a summary is made from.
//
// The app has to work without this store: private windows, a full disk and old browsers all make
// IndexedDB fail, so every function here resolves to "nothing saved" instead of throwing.
// No browser object is touched at import time, so the server may import the pure helpers below.
import { isLang, type Lang } from "@/lib/lang";
import { isGoogleMapsUrl } from "@/lib/links";
import type { ClientAction } from "@/lib/tools/types";

/** Messages kept per person. Older ones fall off the end. */
export const CHAT_MAX = 500;
/** The rolling summary of older talk, in characters (the same cap /api/summarize and /api/ask apply). */
export const SUMMARY_MAX = 1200;
/** Old exchanges attached to one question, and the length of each. */
export const RECALL_MAX = 3;
export const RECALL_CHARS = 300;
/** Turns /api/ask reads word for word. Anything older reaches the model only as summary or recall. */
export const ASK_WINDOW = 8;
/** A summary is refreshed once this many turns have left the window, and reads at most twice that in one call. */
export const SUMMARY_EVERY = 8;
const SUMMARY_BATCH = 16;
const SUMMARY_TURN_CHARS = 600;
/** A weather card shows numbers with no time beside them, so it comes back only while it is this fresh. */
export const WEATHER_FRESH_MS = 60 * 60_000;

const TEXT_MAX = 8000;
const CODE_MAX = 20_000;
/** The browser gets this long to open the store. Some Safari versions never answer, and a call that never ends would never save again. */
const OPEN_WAIT_MS = 3000;
/** A question waits this long for older talk and then goes without it: storage never holds a question back. */
export const CONTEXT_WAIT_MS = 1500;

export interface StoredStep {
  tool: string;
  label: string;
  ok: boolean;
}

export interface StoredSource {
  title: string;
  url: string;
}

/** What the screen hands over after a turn. It has the shape of the message list's own message type. */
export interface ChatInput {
  id: string;
  role: "user" | "assistant";
  text: string;
  lang: Lang;
  steps?: StoredStep[];
  cards?: ClientAction[];
  sources?: StoredSource[];
  /** Error lines are never kept: they describe a moment, not the conversation. */
  error?: boolean;
  interrupted?: boolean;
  /** When it was said, in milliseconds. Missing = now. */
  at?: number;
}

/** A kept message. It can be put straight into the message list; `at` says how old it is. */
export interface StoredMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  lang: Lang;
  steps?: StoredStep[];
  cards?: ClientAction[];
  sources?: StoredSource[];
  interrupted?: boolean;
  /** When it was said (milliseconds since 1970). The screen shows this as the message's age. */
  at: number;
  /** Set on everything loadChat returns: it comes from storage, not from this visit. */
  restored?: true;
}

export interface ChatSnapshot {
  /** The current chat: everything said since "New chat" was last pressed, oldest first. */
  messages: StoredMessage[];
  /** Earlier chats. Kept for recall and for an "Earlier" view, not part of the current thread. */
  older: StoredMessage[];
  /** Summary of the talk that no longer fits in a question, "" when there is none yet. */
  summary: string;
}

/** An old exchange sent along with a question. `at` is an ISO time so the model knows its age. */
export interface Recalled {
  text: string;
  at: string;
}

interface ChatRecord {
  v: 1;
  messages: StoredMessage[];
  summary: string;
  /** `at` of the newest message the summary covers. */
  summarizedTo: number;
  newChatAt: number;
}

// ---------------------------------------------------------------------------
// Cleaning. The same checks run on the way in and on the way out: what is in storage may have been
// written by an older version of the app, or edited by hand.

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const cut = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const isHttp = (v: unknown): v is string => typeof v === "string" && v.length <= 2000 && /^https?:\/\//i.test(v);

/**
 * The card as it may be shown again, or null. Kept: code and filled-in forms (the person's own
 * text), a Google Maps link and the weather numbers (dropped again on load once stale). Not kept:
 * call, message, calendar and open-app cards, which would come back as buttons that act on an old
 * request; the camera card, which holds a position; and the music and video players.
 */
export function keepCard(raw: unknown): ClientAction | null {
  if (!isObj(raw)) return null;
  switch (raw.type) {
    case "code": {
      const code = cut(raw.code, CODE_MAX);
      return code ? { type: "code", language: cut(raw.language, 30) || "text", title: cut(raw.title, 200), code } : null;
    }
    case "form": {
      const fields = (Array.isArray(raw.fields) ? raw.fields : [])
        .filter(isObj)
        .slice(0, 40)
        .map((f) => ({ label: cut(f.label, 100), value: cut(f.value, 500) }));
      return fields.length ? { type: "form", title: cut(raw.title, 200), fields } : null;
    }
    case "map":
      return typeof raw.url === "string" && raw.url.length <= 2000 && isGoogleMapsUrl(raw.url) ? { type: "map", title: cut(raw.title, 200), url: raw.url } : null;
    case "weather": {
      const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
      if (!num(raw.tempC) || typeof raw.kind !== "string") return null;
      const days = (Array.isArray(raw.days) ? raw.days : [])
        .filter(isObj)
        .filter((d) => typeof d.date === "string" && num(d.minC) && num(d.maxC) && typeof d.kind === "string")
        .slice(0, 10)
        .map((d) => ({ date: cut(d.date, 10), minC: d.minC, maxC: d.maxC, kind: d.kind, precipChance: num(d.precipChance) ? d.precipChance : null }));
      return { type: "weather", place: cut(raw.place, 120), tempC: raw.tempC, feelsC: num(raw.feelsC) ? raw.feelsC : null, kind: raw.kind, days } as ClientAction;
    }
    default:
      return null;
  }
}

/** One clean message, or null when it is not worth keeping (an error line, no text, no id). */
function cleanMessage(raw: unknown, now: number): StoredMessage | null {
  if (!isObj(raw) || raw.error === true) return null;
  const id = cut(raw.id, 64);
  const text = cut(raw.text, TEXT_MAX);
  if (!id || !text.trim() || (raw.role !== "user" && raw.role !== "assistant")) return null;
  const given = typeof raw.at === "number" && Number.isFinite(raw.at) && raw.at > 0 ? raw.at : 0;
  // A clock set wrong must not park a message in the future, where it would never age.
  const ahead = given > now + 60_000;
  const at = given && !ahead ? given : now;
  const out: StoredMessage = { id, role: raw.role, text, lang: isLang(raw.lang) ? raw.lang : "en", at };
  const steps = (Array.isArray(raw.steps) ? raw.steps : [])
    .filter(isObj)
    .slice(0, 12)
    .map((s) => ({ tool: cut(s.tool, 60), label: cut(s.label, 80), ok: s.ok === true }))
    .filter((s) => s.tool);
  if (steps.length) out.steps = steps;
  const cards = (Array.isArray(raw.cards) ? raw.cards : [])
    .map(keepCard)
    // Nobody knows how old a message with a time in the future really is, so its weather numbers do not come back.
    .filter((c): c is ClientAction => c !== null && !(ahead && c.type === "weather"))
    .slice(0, 6);
  if (cards.length) out.cards = cards;
  const sources = (Array.isArray(raw.sources) ? raw.sources : [])
    .filter(isObj)
    .filter((s) => isHttp(s.url))
    .slice(0, 8)
    .map((s) => ({ title: cut(s.title, 200), url: s.url as string }));
  if (sources.length) out.sources = sources;
  if (raw.interrupted === true) out.interrupted = true;
  return out;
}

const emptyRecord = (): ChatRecord => ({ v: 1, messages: [], summary: "", summarizedTo: 0, newChatAt: 0 });

function parseRecord(raw: unknown, now: number): ChatRecord {
  if (!isObj(raw) || !Array.isArray(raw.messages)) return emptyRecord();
  const seen = new Set<string>();
  const messages: StoredMessage[] = [];
  for (const m of raw.messages) {
    const clean = cleanMessage(m, now);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    messages.push(clean);
  }
  const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return { v: 1, messages: messages.slice(-CHAT_MAX), summary: cleanSummary(raw.summary), summarizedTo: time(raw.summarizedTo), newChatAt: time(raw.newChatAt) };
}

/** A summary as one tidy paragraph of at most SUMMARY_MAX characters, ending on a whole sentence when it had to be cut. */
export function cleanSummary(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length <= SUMMARY_MAX) return text;
  const head = text.slice(0, SUMMARY_MAX);
  const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("。"), head.lastIndexOf("\n"));
  return (end > SUMMARY_MAX / 2 ? head.slice(0, end + 1) : head).trim();
}

// ---------------------------------------------------------------------------
// Storage

/** Where the records live. The real one is IndexedDB; tests and browsers without it use memory. */
export interface ChatBackend {
  /**
   * Read one person's record, let `change` decide what replaces it, and write that, all in one step,
   * so two open tabs cannot lose each other's messages. `change` returns the new record, null to
   * delete it, or undefined to leave it alone. Resolves to the record as it now is.
   */
  update(userId: string, change: (old: unknown) => unknown): Promise<unknown>;
  /** Remove every person's record. */
  clear(): Promise<void>;
}

/** Records in memory only: gone with the tab. Used when the browser has no usable IndexedDB, and in tests. */
export function memoryChatBackend(): ChatBackend {
  const rows = new Map<string, unknown>();
  return {
    async update(userId, change) {
      const old = rows.get(userId);
      const next = change(old === undefined ? undefined : structuredClone(old));
      if (next === undefined) return old;
      if (next === null) rows.delete(userId);
      else rows.set(userId, structuredClone(next));
      return next ?? undefined;
    },
    async clear() {
      rows.clear();
    },
  };
}

const DB_NAME = "aspire-chat";
const STORE = "chat";

/**
 * The IndexedDB store. Each call opens its own transaction. A failed open is tried again next time,
 * and so is a connection the browser closed behind the page (iOS does that to an app left in the
 * background), so one bad moment does not stop the conversation being saved until the next reload.
 */
export function idbChatBackend(factory: IDBFactory, openWaitMs = OPEN_WAIT_MS): ChatBackend {
  let opening: Promise<IDBDatabase> | null = null;
  /** The connection in use. A close reported for an earlier one must not throw this one away. */
  let current: IDBDatabase | null = null;
  const open = () =>
    (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(DB_NAME, 1);
      let gaveUp = false;
      const timer = setTimeout(() => {
        gaveUp = true;
        reject(new Error("chat store did not answer"));
      }, openWaitMs);
      const fail = (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      };
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        const db = req.result;
        // Answered after the wait ran out: nobody is waiting for this connection any more.
        if (gaveUp) return db.close();
        const lost = () => {
          if (current === db) opening = current = null;
        };
        db.onclose = lost;
        db.onversionchange = () => {
          db.close();
          lost();
        };
        current = db;
        resolve(db);
      };
      req.onerror = () => fail(req.error ?? new Error("chat store did not open"));
      req.onblocked = () => fail(new Error("chat store is blocked"));
    }).catch((e) => {
      opening = null;
      throw e;
    }));
  const inStore = async <T>(work: (store: IDBObjectStore, done: (value: T) => void) => void, again = true): Promise<T> => {
    const db = await open();
    let tx: IDBTransaction;
    try {
      tx = db.transaction(STORE, "readwrite");
    } catch (e) {
      // The connection is closed and the browser did not say so: open a new one, once.
      if (current === db) opening = current = null;
      if (!again) throw e;
      return inStore(work, false);
    }
    return new Promise<T>((resolve, reject) => {
      let result: T;
      tx.oncomplete = () => resolve(result);
      // A full disk shows up here as an aborted transaction.
      tx.onabort = () => reject(tx.error ?? new Error("chat store write was aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("chat store write failed"));
      work(tx.objectStore(STORE), (value) => {
        result = value;
      });
    });
  };
  return {
    update: (userId, change) =>
      inStore<unknown>((store, done) => {
        const read = store.get(userId);
        read.onsuccess = () => {
          const old: unknown = read.result;
          const next = change(old);
          if (next === undefined) return done(old);
          if (next === null) store.delete(userId);
          else store.put(next, userId);
          done(next ?? undefined);
        };
      }),
    clear: () =>
      inStore<void>((store, done) => {
        store.clear();
        done();
      }),
  };
}

let shared: ChatBackend | null = null;
/** IndexedDB when the browser has it, memory otherwise (the server, private windows of some browsers). */
function defaultBackend(): ChatBackend {
  if (shared) return shared;
  let factory: IDBFactory | undefined;
  try {
    factory = typeof indexedDB === "undefined" ? undefined : indexedDB;
  } catch {
    factory = undefined; // some browsers throw on the mere mention of it in a private window
  }
  return (shared = factory ? idbChatBackend(factory) : memoryChatBackend());
}

async function read(userId: string, now: number, backend: ChatBackend): Promise<ChatRecord> {
  try {
    return parseRecord(await backend.update(userId, () => undefined), now);
  } catch {
    return emptyRecord();
  }
}

/** Everything kept for this person. Never throws: with no storage it is an empty snapshot. */
export async function loadChat(userId: string | null | undefined, now = Date.now(), backend = defaultBackend()): Promise<ChatSnapshot> {
  if (!userId) return { messages: [], older: [], summary: "" };
  const rec = await read(userId, now, backend);
  const shown = (m: StoredMessage): StoredMessage => {
    // Weather numbers older than an hour would read as the weather now: the text stays, the card goes.
    const cards = m.cards?.filter((c) => c.type !== "weather" || now - m.at < WEATHER_FRESH_MS);
    const { cards: _dropped, ...rest } = m;
    void _dropped;
    return { ...rest, ...(cards?.length ? { cards } : {}), restored: true };
  };
  return {
    messages: rec.messages.filter((m) => m.at > rec.newChatAt).map(shown),
    older: rec.messages.filter((m) => m.at <= rec.newChatAt).map(shown),
    summary: rec.summary,
  };
}

/**
 * Keep one or more messages (a message with an id already kept is replaced). Returns false when
 * nothing could be written; the conversation on screen is not affected either way.
 */
export async function appendChat(
  userId: string | null | undefined,
  messages: ChatInput | ChatInput[],
  now = Date.now(),
  backend = defaultBackend(),
): Promise<boolean> {
  if (!userId) return false;
  const fresh: StoredMessage[] = [];
  /** Ids handed over with their own time. Any other message gets the clock, or keeps the place it already has. */
  const timed = new Set<string>();
  (Array.isArray(messages) ? messages : [messages]).forEach((m, i) => {
    // Messages handed over together keep their order even though they share one clock reading.
    const clean = cleanMessage(m, now + i);
    if (!clean) return;
    fresh.push(clean);
    if (typeof m.at === "number") timed.add(clean.id);
  });
  if (!fresh.length) return false;
  const write = (keep: number) =>
    backend.update(userId, (old) => {
      const rec = parseRecord(old, now);
      const saidAt = new Map(rec.messages.map((m) => [m.id, m.at]));
      // A reply stored a second time (cut short by the next question) stays where it was said. Stamped
      // with the clock again it would land after the question that interrupted it.
      const placed = fresh.map((m) => (timed.has(m.id) || !saidAt.has(m.id) ? m : { ...m, at: saidAt.get(m.id)! }));
      const ids = new Set(placed.map((m) => m.id));
      const all = [...rec.messages.filter((m) => !ids.has(m.id)), ...placed].sort((a, b) => a.at - b.at);
      return { ...rec, messages: all.slice(-keep) };
    });
  try {
    await write(CHAT_MAX);
    return true;
  } catch {
    // Most often the disk is full. A shorter history is better than none, so try once more with the newest fifth.
    try {
      await write(CHAT_MAX / 5);
      return true;
    } catch {
      return false;
    }
  }
}

/** Delete this person's conversation and its summary from the device. Sign-out and "Delete conversation" call this. */
export async function clearChat(userId: string | null | undefined, backend = defaultBackend()): Promise<void> {
  if (!userId) return;
  try {
    await backend.update(userId, () => null);
  } catch {
    /* no storage: there is nothing to delete */
  }
}

/** Delete every person's conversation on this device (a sign-out where the user id is already gone). */
export async function clearAllChats(backend = defaultBackend()): Promise<void> {
  try {
    await backend.clear();
  } catch {
    /* no storage */
  }
}

/** "New chat": what was said so far moves to `older` and stays there for recall. Nothing is deleted. */
export async function startNewChat(userId: string | null | undefined, now = Date.now(), backend = defaultBackend()): Promise<void> {
  if (!userId) return;
  try {
    await backend.update(userId, (old) => {
      const rec = parseRecord(old, now);
      return rec.messages.length ? { ...rec, newChatAt: now } : undefined;
    });
  } catch {
    /* no storage */
  }
}

// ---------------------------------------------------------------------------
// Recall: finding old exchanges that share words with a question. It runs on the device, so the
// conversation is searched without being sent anywhere.

// Words too common to say what a sentence is about, in the five languages. Short on purpose:
// the rarity weighting below does most of the work once there is some history.
const STOP = new Set(
  (
    "the and for you your are was were with that this what when where which who how can could would should have has had not but from about into there their them they " +
    "und der die das den dem ein eine ist sind war mit für auf nicht was wie wer ich sie wir ihr von dass oder aber auch noch " +
    "что это как так для или его она они мне меня тебя был была были есть нет где когда кто чтобы при про уже ещё еще " +
    "энэ тэр юу вэ байна байгаа гэж гэдэг бол ба мөн над чамд та би чи бид нар руу аль хэн хэзээ хаана яаж"
  ).split(" "),
);
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * The words of a text that can tell one topic from another: lower case, three letters or more,
 * no stop words. Chinese has no spaces, so it is cut into overlapping pairs of characters.
 */
export function keywords(text: string): string[] {
  const out = new Set<string>();
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (NO_SPACES.test(word)) {
      const chars = Array.from(word);
      for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1]);
    } else if (word.length >= 3 && !STOP.has(word)) {
      out.add(word);
    }
  }
  return [...out];
}

/**
 * Up to `max` old exchanges (a question and its answer) that share the most telling words with
 * `question`, oldest first. An exchange needs two shared words, or one long uncommon word, so a
 * chance match on a single everyday word attaches nothing.
 */
export function recall(question: string, pool: StoredMessage[], max = RECALL_MAX): Recalled[] {
  const asked = keywords(question);
  if (!asked.length || !pool.length) return [];
  const same = question.trim().toLowerCase();
  const exchanges: { at: number; user: string; reply: string; words: Set<string> }[] = [];
  for (const m of [...pool].sort((a, b) => a.at - b.at)) {
    const last = exchanges[exchanges.length - 1];
    if (m.role === "assistant" && last && !last.reply) last.reply = m.text;
    else if (m.role === "user" && m.text.trim().toLowerCase() !== same) exchanges.push({ at: m.at, user: m.text, reply: "", words: new Set() });
    else if (m.role === "assistant") exchanges.push({ at: m.at, user: "", reply: m.text, words: new Set() });
  }
  const seenIn = new Map<string, number>();
  for (const e of exchanges) {
    e.words = new Set(keywords(`${e.user} ${e.reply}`));
    for (const w of e.words) seenIn.set(w, (seenIn.get(w) ?? 0) + 1);
  }
  const scored = exchanges
    .map((e) => {
      const hits = asked.filter((w) => e.words.has(w));
      const score = hits.reduce((n, w) => n + Math.log(1 + exchanges.length / (seenIn.get(w) ?? 1)), 0);
      const telling = hits.some((w) => Array.from(w).length >= 6 && (seenIn.get(w) ?? 0) <= Math.max(1, exchanges.length / 5));
      return { e, score, ok: hits.length >= 2 || telling };
    })
    .filter((x) => x.ok)
    .sort((a, b) => b.score - a.score || b.e.at - a.e.at)
    .slice(0, Math.max(0, max));
  const one = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);
  return scored
    .sort((a, b) => a.e.at - b.e.at)
    .map(({ e }) => {
      const user = one(e.user, 120);
      const text = user && e.reply ? `They said: ${user} You answered: ${e.reply}` : user ? `They said: ${user}` : `You said: ${e.reply}`;
      return { at: new Date(e.at).toISOString(), text: one(text, RECALL_CHARS) };
    });
}

/** The current chat, and everything outside the turns a question already carries word for word. */
function split(rec: ChatRecord): { outside: StoredMessage[] } {
  const current = rec.messages.filter((m) => m.at > rec.newChatAt);
  const window = new Set(current.slice(-ASK_WINDOW).map((m) => m.id));
  return { outside: rec.messages.filter((m) => !window.has(m.id)) };
}

/**
 * What a question should carry besides its last turns: the summary of older talk and the old
 * exchanges that share words with it. Spread the result into the /api/ask body. Call it before the
 * question itself is appended. Empty when nothing is kept, and empty when the store has not answered
 * within `waitMs`: the question is then asked without older talk instead of waiting.
 */
export async function askContext(
  userId: string | null | undefined,
  question: string,
  now = Date.now(),
  backend = defaultBackend(),
  waitMs = CONTEXT_WAIT_MS,
): Promise<{ summary?: string; recalled?: Recalled[] }> {
  if (!userId) return {};
  const rec = await new Promise<ChatRecord | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), waitMs);
    void read(userId, now, backend).then((r) => {
      clearTimeout(timer);
      resolve(r);
    });
  });
  if (!rec) return {};
  const recalled = recall(question, split(rec).outside);
  return { ...(rec.summary ? { summary: rec.summary } : {}), ...(recalled.length ? { recalled } : {}) };
}

// ---------------------------------------------------------------------------
// The rolling summary

const summarizing = new Set<string>();
/** A little longer than /api/summarize may run (its maxDuration is 60 seconds). */
const SUMMARY_WAIT_MS = 70_000;

/**
 * Fold the turns that have left the question window into the summary, once SUMMARY_EVERY of them
 * are waiting. One call to /api/summarize at most; a failed or refused call changes nothing and the
 * next turn tries again. Call it after appending an answer. Resolves to true when the summary changed.
 */
export async function refreshSummary(
  userId: string | null | undefined,
  lang: Lang,
  opts: { fetch?: typeof fetch; backend?: ChatBackend; now?: number; waitMs?: number } = {},
): Promise<boolean> {
  const backend = opts.backend ?? defaultBackend();
  const now = opts.now ?? Date.now();
  if (!userId || summarizing.has(userId)) return false;
  summarizing.add(userId);
  try {
    const rec = await read(userId, now, backend);
    const waiting = split(rec).outside.filter((m) => m.at > rec.summarizedTo);
    if (waiting.length < SUMMARY_EVERY) return false;
    const batch = waiting.slice(0, SUMMARY_BATCH);
    // A call that never ends would leave this person marked as "being summarised" until the tab is
    // closed, and no summary would be made again. The server gives up after a minute; so does this.
    const stop = typeof AbortController === "undefined" ? null : new AbortController();
    const timer = setTimeout(() => stop?.abort(), opts.waitMs ?? SUMMARY_WAIT_MS);
    let summary = "";
    try {
      const res = await (opts.fetch ?? fetch)("/api/summarize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ summary: rec.summary, lang, turns: batch.map((m) => ({ role: m.role, text: m.text.slice(0, SUMMARY_TURN_CHARS) })) }),
        ...(stop ? { signal: stop.signal } : {}),
      });
      if (!res.ok) return false;
      summary = cleanSummary(((await res.json()) as { summary?: unknown } | null)?.summary);
    } finally {
      clearTimeout(timer);
    }
    if (!summary) return false;
    const last = batch[batch.length - 1];
    let written = false;
    await backend.update(userId, (old) => {
      const cur = parseRecord(old, now);
      // "Delete conversation" or the summary's own delete button may have been pressed while the
      // model was writing. The new summary was made from what is now deleted, so it is thrown away,
      // also when the person has already said something new.
      written = cur.summary === rec.summary && cur.messages.some((m) => m.id === last.id);
      return written ? { ...cur, summary, summarizedTo: Math.max(cur.summarizedTo, last.at) } : undefined;
    });
    return written;
  } catch {
    return false;
  } finally {
    summarizing.delete(userId);
  }
}

/** Forget the summary but keep the messages (the Memory sheet's delete button beside the summary). */
export async function clearSummary(userId: string | null | undefined, now = Date.now(), backend = defaultBackend()): Promise<void> {
  if (!userId) return;
  try {
    await backend.update(userId, (old) => {
      const rec = parseRecord(old, now);
      // The turns it covered stay covered, so the same text is not summarised straight back in.
      return rec.summary ? { ...rec, summary: "" } : undefined;
    });
  } catch {
    /* no storage */
  }
}

/**
 * When a kept message was said, for its age label: the clock time for today, the date and the
 * time for any other day. `locale` is a BCP 47 tag (HTML_LANG[lang]).
 */
export function savedTime(at: number, locale: string, now = Date.now(), timeZone?: string): string {
  const day = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(new Date(t));
  const sameDay = day(at) === day(now);
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(sameDay ? {} : { day: "numeric", month: "short" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(at));
}

/**
 * Send the "keep my memory on all my devices" choice to the server, which is the only place it
 * counts. true starts the cloud copy, false deletes it. Resolves to true when the server took it;
 * the screen then fires the sync event so the device store pulls or stops.
 */
export async function saveSyncChoice(on: boolean, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl("/api/sync", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cloudSync: on }) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * What the server holds for "keep my memory on all my devices": true when a copy is kept by that
 * choice, false when it is not, null when it cannot be asked right now (offline, signed out, an
 * error). The switch shows this and not only the flag kept on the device: another device may have
 * turned it off, and this one would go on showing "on" with nothing being copied.
 */
export async function loadSyncChoice(fetchImpl: typeof fetch = fetch): Promise<boolean | null> {
  try {
    const res = await fetchImpl("/api/sync", { cache: "no-store" });
    if (res.status === 204 || res.status === 409) return false;
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { state?: { cloudSync?: { on?: unknown } } | null } | null;
    return body?.state?.cloudSync?.on === true;
  } catch {
    return null;
  }
}
