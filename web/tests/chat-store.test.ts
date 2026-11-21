import { describe, expect, it, vi } from "vitest";
import {
  appendChat,
  askContext,
  ASK_WINDOW,
  CHAT_MAX,
  type ChatBackend,
  type ChatInput,
  cleanSummary,
  clearAllChats,
  clearChat,
  clearSummary,
  idbChatBackend,
  keywords,
  loadChat,
  loadSyncChoice,
  memoryChatBackend,
  recall,
  RECALL_CHARS,
  refreshSummary,
  saveSyncChoice,
  savedTime,
  startNewChat,
  type StoredMessage,
  SUMMARY_MAX,
  WEATHER_FRESH_MS,
} from "@/lib/chat-store";
import type { ClientAction } from "@/lib/tools/types";

const T0 = Date.parse("2026-11-21T10:00:00Z");
const said = (id: string, role: "user" | "assistant", text: string, extra: Partial<ChatInput> = {}): ChatInput => ({ id, role, text, lang: "en", ...extra });

/** A small stand-in for the browser's IndexedDB: one database, requests answered on the next tick. */
function fakeIndexedDb(opts: { failOpen?: boolean; failWrite?: () => boolean; hangOpen?: () => boolean } = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  let upgraded = false;
  let opens = 0;
  /** Connections handed out so far. `closed` is what the browser does to them behind the page. */
  const connections: { closed: boolean; onclose: null | (() => void) }[] = [];
  const request = () => ({ result: undefined as unknown, error: null as unknown, onsuccess: null as null | (() => void), onerror: null as null | (() => void) });
  const transaction = (name: string, conn: { closed: boolean }) => {
    if (conn.closed) throw new DOMException("The database connection is closing.", "InvalidStateError");
    const rows = stores.get(name)!;
    let aborted = false;
    const tx = { error: null as unknown, oncomplete: null as null | (() => void), onabort: null as null | (() => void), onerror: null as null | (() => void), objectStore: () => store };
    const store = {
      get(key: string) {
        const r = request();
        queueMicrotask(() => {
          r.result = rows.has(key) ? structuredClone(rows.get(key)) : undefined;
          r.onsuccess?.();
        });
        return r;
      },
      put(value: unknown, key: string) {
        if (opts.failWrite?.()) {
          aborted = true;
          tx.error = new Error("QuotaExceededError");
        } else rows.set(key, structuredClone(value));
        return request();
      },
      delete(key: string) {
        rows.delete(key);
        return request();
      },
      clear() {
        rows.clear();
        return request();
      },
    };
    setTimeout(() => (aborted ? tx.onabort?.() : tx.oncomplete?.()), 0);
    return tx;
  };
  const factory = {
    open() {
      const req = { ...request(), onupgradeneeded: null as null | (() => void), onblocked: null as null | (() => void) };
      opens++;
      if (opts.hangOpen?.()) return req; // some Safari versions: no event ever comes
      queueMicrotask(() => {
        if (opts.failOpen) {
          req.error = new Error("SecurityError");
          return req.onerror?.();
        }
        const conn = { closed: false, onclose: null as null | (() => void), onversionchange: null as null | (() => void) };
        connections.push(conn);
        req.result = Object.assign(conn, {
          objectStoreNames: { contains: (n: string) => stores.has(n) },
          createObjectStore: (n: string) => void stores.set(n, new Map()),
          transaction: (n: string) => transaction(n, conn),
          close: () => void (conn.closed = true),
        });
        if (!upgraded) {
          upgraded = true;
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };
  return {
    factory: factory as unknown as IDBFactory,
    stores,
    opens: () => opens,
    /** The browser drops every open connection. With `tell` it fires the close event, as it should; without, it stays silent. */
    drop(tell: boolean) {
      for (const c of connections) {
        c.closed = true;
        if (tell) c.onclose?.();
      }
    },
  };
}

describe("chat store: the conversation survives a reload", () => {
  it("gives back what was said, in order, marked as restored and with its time", async () => {
    const db = memoryChatBackend();
    expect(await appendChat("user_A", said("q1", "user", "When is the next bus?"), T0, db)).toBe(true);
    expect(
      await appendChat("user_A", said("a1", "assistant", "In about four minutes, sir.", { steps: [{ tool: "get_next_bus", label: "Next bus", ok: true }], sources: [{ title: "City feed", url: "https://example.org/feed" }] }), T0 + 5000, db),
    ).toBe(true);
    const snap = await loadChat("user_A", T0 + 60_000, db);
    expect(snap.messages.map((m) => [m.id, m.role, m.at, m.restored])).toEqual([
      ["q1", "user", T0, true],
      ["a1", "assistant", T0 + 5000, true],
    ]);
    expect(snap.messages[1].steps).toEqual([{ tool: "get_next_bus", label: "Next bus", ok: true }]);
    expect(snap.messages[1].sources).toEqual([{ title: "City feed", url: "https://example.org/feed" }]);
    expect(snap.older).toEqual([]);
    expect(snap.summary).toBe("");
  });

  it("keeps each person's conversation apart", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", said("q1", "user", "my secret plan"), T0, db);
    expect((await loadChat("user_B", T0, db)).messages).toEqual([]);
    expect((await loadChat(null, T0, db)).messages).toEqual([]);
    expect(await appendChat("", said("q2", "user", "hello"), T0, db)).toBe(false);
  });

  it("keeps the newest 500 messages", async () => {
    const db = memoryChatBackend();
    const many = Array.from({ length: CHAT_MAX + 20 }, (_, i) => said(`m${i}`, i % 2 ? "assistant" : "user", `message ${i}`));
    await appendChat("user_A", many, T0, db);
    const { messages } = await loadChat("user_A", T0 + 10_000, db);
    expect(messages).toHaveLength(CHAT_MAX);
    expect(messages[0].id).toBe("m20");
    expect(messages[CHAT_MAX - 1].id).toBe(`m${CHAT_MAX + 19}`);
  });

  it("never keeps an error line, an empty message or fields it does not know", async () => {
    const db = memoryChatBackend();
    await appendChat(
      "user_A",
      [
        said("e1", "assistant", "Something went wrong. Please try again.", { error: true }),
        said("e2", "user", "   "),
        { ...said("q1", "user", "[photo] what is this?"), image: "data:image/jpeg;base64,AAAA" } as ChatInput,
        { ...said("x1", "user", "hi"), role: "system" } as unknown as ChatInput,
      ],
      T0,
      db,
    );
    const { messages } = await loadChat("user_A", T0, db);
    expect(messages.map((m) => m.id)).toEqual(["q1"]);
    expect(JSON.stringify(messages)).not.toContain("base64");
  });

  it("replaces a message appended twice instead of doubling it", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", said("a1", "assistant", "First half"), T0, db);
    await appendChat("user_A", said("a1", "assistant", "First half, cut short", { interrupted: true }), T0 + 10, db);
    const { messages } = await loadChat("user_A", T0 + 20, db);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ text: "First half, cut short", interrupted: true });
  });

  it("a reply stored again after the next question stays where it was said", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", said("q1", "user", "Tell me about Erdenet"), T0, db);
    await appendChat("user_A", said("a1", "assistant", "Erdenet is a mining city in the north"), T0 + 5000, db);
    await appendChat("user_A", said("q2", "user", "Stop, what time is it?"), T0 + 9000, db);
    // The screen marks the reply as cut short only now, after the question that interrupted it.
    await appendChat("user_A", said("a1", "assistant", "Erdenet is a mining city", { interrupted: true }), T0 + 9500, db);
    const { messages } = await loadChat("user_A", T0 + 10_000, db);
    expect(messages.map((m) => m.id)).toEqual(["q1", "a1", "q2"]);
    expect(messages[1]).toMatchObject({ at: T0 + 5000, interrupted: true, text: "Erdenet is a mining city" });
    // A time handed over with the message is still honoured.
    await appendChat("user_A", said("a1", "assistant", "Erdenet is a mining city", { at: T0 + 9600 }), T0 + 9700, db);
    expect((await loadChat("user_A", T0 + 10_000, db)).messages.map((m) => m.id)).toEqual(["q1", "q2", "a1"]);
  });
});

describe("chat store: cards that come back", () => {
  const cards: ClientAction[] = [
    { type: "call", number: "+97699112233", label: "Daughter", known: true },
    { type: "message", channel: "sms", to: "+97699112233", subject: "", text: "On my way" },
    { type: "calendar", title: "Dentist", start: "2026-11-22T01:00:00.000Z", end: "2026-11-22T02:00:00.000Z", details: "", url: "https://calendar.google.com/calendar/render?action=TEMPLATE" },
    { type: "open_app", id: "spotify", name: "Spotify", scheme: "spotify:", web: "https://open.spotify.com" },
    { type: "cameras", lat: 49.033, lng: 104.084 } as ClientAction,
    { type: "video", videoId: "dQw4w9WgXcQ", title: "A song", channel: "Someone" },
    { type: "spotify", kind: "track", id: "4uLU6hMCjMI75M1A2tKUQC", title: "A song", artist: "Someone" },
    { type: "code", language: "python", title: "hello.py", code: "print('hello')" },
    { type: "form", title: "Library card", fields: [{ label: "Name", value: "Bat" }, { label: "Card number", value: "" }] },
    { type: "map", title: "Pharmacy", url: "https://www.google.com/maps/search/?api=1&query=pharmacy" },
    { type: "map", title: "Not a map", url: "https://evil.example/maps" },
    { type: "weather", place: "Erdenet", tempC: -17, feelsC: -24, kind: "snow", days: [{ date: "2026-11-21", minC: -22, maxC: -12, kind: "snow", precipChance: 60 }] },
  ];

  it("keeps the person's own text and plain links, and drops every card that would act on an old request", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", said("a1", "assistant", "Here you are.", { cards }), T0, db);
    const { messages } = await loadChat("user_A", T0 + 60_000, db);
    expect(messages[0].cards?.map((c) => c.type)).toEqual(["code", "form", "map", "weather"]);
    const stored = JSON.stringify(messages);
    for (const gone of ["+97699112233", "On my way", "49.033", "dQw4w9WgXcQ", "evil.example", "spotify:"]) expect(stored).not.toContain(gone);
  });

  it("drops a weather card once it is an hour old, so old numbers never read as the weather now", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", said("a1", "assistant", "It is minus 17 in Erdenet.", { cards: [cards[cards.length - 1]] }), T0, db);
    const fresh = await loadChat("user_A", T0 + WEATHER_FRESH_MS - 1000, db);
    expect(fresh.messages[0].cards?.[0].type).toBe("weather");
    const stale = await loadChat("user_A", T0 + WEATHER_FRESH_MS + 1000, db);
    expect(stale.messages[0].cards).toBeUndefined();
    // The words stay, and the message still says when it was said.
    expect(stale.messages[0]).toMatchObject({ text: "It is minus 17 in Erdenet.", at: T0, restored: true });
  });

  it("drops the weather card of a message whose time is in the future: its age cannot be known", async () => {
    const db = memoryChatBackend();
    // Written while the device clock was a day ahead; the clock has been put right since.
    await appendChat("user_A", said("a1", "assistant", "It is minus 17 in Erdenet.", { cards: [cards[cards.length - 1]] }), T0 + 86_400_000, db);
    const snap = await loadChat("user_A", T0, db);
    expect(snap.messages[0].text).toBe("It is minus 17 in Erdenet.");
    expect(snap.messages[0].cards).toBeUndefined();
    expect(snap.messages[0].at).toBeLessThanOrEqual(T0);
  });
});

describe("chat store: deleting and starting over", () => {
  it("clearChat removes this person's conversation and summary, and only theirs", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", said("q1", "user", "remember this talk"), T0, db);
    await appendChat("user_B", said("q1", "user", "another person"), T0, db);
    await clearChat("user_A", db);
    expect((await loadChat("user_A", T0, db)).messages).toEqual([]);
    expect((await loadChat("user_B", T0, db)).messages).toHaveLength(1);
    await clearAllChats(db);
    expect((await loadChat("user_B", T0, db)).messages).toEqual([]);
  });

  it("New chat clears the thread but keeps the old talk for recall", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", [said("q1", "user", "My dentist is Doctor Bold on Friday"), said("a1", "assistant", "Noted, sir.")], T0, db);
    await startNewChat("user_A", T0 + 1000, db);
    await appendChat("user_A", said("q2", "user", "Good morning"), T0 + 2000, db);
    const snap = await loadChat("user_A", T0 + 3000, db);
    expect(snap.messages.map((m) => m.id)).toEqual(["q2"]);
    expect(snap.older.map((m) => m.id)).toEqual(["q1", "a1"]);
    const ctx = await askContext("user_A", "Which day is the dentist, Doctor Bold?", T0 + 4000, db);
    expect(ctx.recalled?.[0].text).toContain("Doctor Bold on Friday");
  });
});

describe("chat store: the app works without it", () => {
  const broken: ChatBackend = {
    update: async () => {
      throw new Error("SecurityError");
    },
    clear: async () => {
      throw new Error("SecurityError");
    },
  };

  it("a store that throws means nothing saved, never an error", async () => {
    expect(await loadChat("user_A", T0, broken)).toEqual({ messages: [], older: [], summary: "" });
    expect(await appendChat("user_A", said("q1", "user", "hello"), T0, broken)).toBe(false);
    await expect(clearChat("user_A", broken)).resolves.toBeUndefined();
    await expect(clearAllChats(broken)).resolves.toBeUndefined();
    await expect(startNewChat("user_A", T0, broken)).resolves.toBeUndefined();
    expect(await askContext("user_A", "anything at all", T0, broken)).toEqual({});
    expect(await refreshSummary("user_A", "en", { backend: broken, fetch: vi.fn() })).toBe(false);
  });

  it("with no IndexedDB at all (private window, old browser) it falls back to memory", async () => {
    expect(typeof indexedDB).toBe("undefined");
    expect(await appendChat("user_node", said("q1", "user", "still works"))).toBe(true);
    expect((await loadChat("user_node")).messages[0].text).toBe("still works");
    await clearChat("user_node");
    expect((await loadChat("user_node")).messages).toEqual([]);
  });

  it("a database that refuses to open is the same as an empty one", async () => {
    const db = idbChatBackend(fakeIndexedDb({ failOpen: true }).factory);
    expect((await loadChat("user_A", T0, db)).messages).toEqual([]);
    expect(await appendChat("user_A", said("q1", "user", "hello"), T0, db)).toBe(false);
  });

  it("reads and writes through IndexedDB", async () => {
    const fake = fakeIndexedDb();
    const db = idbChatBackend(fake.factory);
    await appendChat("user_A", [said("q1", "user", "hello there"), said("a1", "assistant", "Good morning, sir.")], T0, db);
    // A second handle, as after a reload.
    const again = idbChatBackend(fake.factory);
    expect((await loadChat("user_A", T0 + 1000, again)).messages.map((m) => m.text)).toEqual(["hello there", "Good morning, sir."]);
    await clearChat("user_A", again);
    expect((await loadChat("user_A", T0 + 2000, db)).messages).toEqual([]);
  });

  it("when the disk is full it keeps a shorter history, and gives up quietly when even that fails", async () => {
    let failures = 1;
    const once = idbChatBackend(fakeIndexedDb({ failWrite: () => failures-- > 0 }).factory);
    expect(await appendChat("user_A", said("q1", "user", "hello"), T0, once)).toBe(true);
    expect((await loadChat("user_A", T0, once)).messages).toHaveLength(1);
    const never = idbChatBackend(fakeIndexedDb({ failWrite: () => true }).factory);
    expect(await appendChat("user_A", said("q1", "user", "hello"), T0, never)).toBe(false);
  });

  it("a store that never answers does not hold a question back", async () => {
    const silent: ChatBackend = { update: () => new Promise(() => undefined), clear: () => new Promise(() => undefined) };
    const started = Date.now();
    expect(await askContext("user_A", "Where does my sister live?", T0, silent, 30)).toEqual({});
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("an open that never answers is given up on, and tried again the next time", async () => {
    let hang = true;
    const fake = fakeIndexedDb({ hangOpen: () => hang });
    const db = idbChatBackend(fake.factory, 30);
    expect(await appendChat("user_A", said("q1", "user", "hello"), T0, db)).toBe(false);
    expect((await loadChat("user_A", T0, db)).messages).toEqual([]);
    hang = false;
    expect(await appendChat("user_A", said("q2", "user", "hello again"), T0 + 1000, db)).toBe(true);
    expect((await loadChat("user_A", T0 + 2000, db)).messages.map((m) => m.id)).toEqual(["q2"]);
  });

  it("goes on saving after the browser closed the connection behind the page", async () => {
    const fake = fakeIndexedDb();
    const db = idbChatBackend(fake.factory);
    expect(await appendChat("user_A", said("q1", "user", "before the phone was put away"), T0, db)).toBe(true);
    expect(fake.opens()).toBe(1);
    // The browser says so: the next call opens a new connection.
    fake.drop(true);
    expect(await appendChat("user_A", said("q2", "user", "after coming back"), T0 + 1000, db)).toBe(true);
    expect(fake.opens()).toBe(2);
    // The browser says nothing: the failed transaction itself leads to a new connection.
    fake.drop(false);
    expect(await appendChat("user_A", said("q3", "user", "and once more"), T0 + 2000, db)).toBe(true);
    expect(fake.opens()).toBe(3);
    expect((await loadChat("user_A", T0 + 3000, db)).messages.map((m) => m.id)).toEqual(["q1", "q2", "q3"]);
  });

  it("a record edited by hand cannot crash the screen", async () => {
    const db = memoryChatBackend();
    await db.update("user_A", () => ({ messages: [null, 7, { id: "ok", role: "user", text: "fine", lang: "xx", at: "soon", cards: "none", steps: [null] }], summary: 12, newChatAt: "never" }));
    const snap = await loadChat("user_A", T0, db);
    expect(snap.messages).toEqual([{ id: "ok", role: "user", text: "fine", lang: "en", at: T0, restored: true }]);
    expect(snap.summary).toBe("");
  });
});

describe("recall: old exchanges that share words with a question", () => {
  const msg = (id: string, role: "user" | "assistant", text: string, at: number): StoredMessage => ({ id, role, text, lang: "en", at });
  const pool: StoredMessage[] = [
    msg("q1", "user", "Suggest a restaurant near the Erdenet market", T0),
    msg("a1", "assistant", "The Modern Nomads restaurant is two streets from the market, sir.", T0 + 1),
    msg("q2", "user", "How do I cook buuz?", T0 + 2),
    msg("a2", "assistant", "Steam them for about twenty minutes.", T0 + 3),
    msg("q3", "user", "What is the weather like?", T0 + 4),
    msg("a3", "assistant", "Minus twelve and clear.", T0 + 5),
  ];

  it("finds the exchange and gives the question with its answer and its time", () => {
    const found = recall("What was that restaurant near the market called?", pool);
    expect(found).toHaveLength(1);
    expect(found[0].text).toBe("They said: Suggest a restaurant near the Erdenet market You answered: The Modern Nomads restaurant is two streets from the market, sir.");
    expect(found[0].at).toBe(new Date(T0).toISOString());
  });

  it("attaches nothing for everyday words or when nothing matches", () => {
    expect(recall("What is this about?", pool)).toEqual([]);
    expect(recall("Tell me about quantum physics", pool)).toEqual([]);
    expect(recall("", pool)).toEqual([]);
    expect(recall("restaurant market", [])).toEqual([]);
  });

  it("gives at most three, oldest first, each at most 300 characters", () => {
    const long = "bus timetable ".repeat(60);
    const many = Array.from({ length: 6 }, (_, i) => [msg(`q${i}`, "user", `Question ${i} about the bus timetable`, T0 + i * 10), msg(`a${i}`, "assistant", long, T0 + i * 10 + 1)]).flat();
    const found = recall("Show me the bus timetable again", many);
    expect(found).toHaveLength(3);
    expect(found.map((r) => r.at)).toEqual([...found.map((r) => r.at)].sort());
    for (const r of found) expect(r.text.length).toBeLessThanOrEqual(RECALL_CHARS);
  });

  it("does not hand the question back to itself", () => {
    const again = [...pool, msg("q4", "user", "Suggest a restaurant near the Erdenet market", T0 + 6)];
    expect(recall("Suggest a restaurant near the Erdenet market", again).every((r) => r.at === new Date(T0 + 1).toISOString() || !r.text.startsWith("They said: Suggest"))).toBe(true);
  });

  it("splits Chinese into character pairs and skips stop words", () => {
    expect(keywords("我女儿的电话")).toEqual(expect.arrayContaining(["女儿", "电话"]));
    expect(keywords("What is the weather and the bus")).toEqual(["weather", "bus"]);
    const zh = [msg("q1", "user", "我女儿的电话是多少", T0), msg("a1", "assistant", "您女儿的电话已保存。", T0 + 1)];
    expect(recall("给我女儿打电话", zh)).toHaveLength(1);
  });
});

describe("askContext and the rolling summary", () => {
  const talk = (n: number, at = T0) =>
    Array.from({ length: n }, (_, i) => said(`m${i}`, i % 2 ? "assistant" : "user", i === 0 ? "My sister Saraa lives in Darkhan" : `turn number ${i} ${"x".repeat(900)}`, { at: at + i }));
  const ok = (summary: string) => vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ summary }), { status: 200 }));

  it("recalls only what is outside the last eight turns, which the question already carries", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", talk(6), T0 + 100, db);
    // All six are inside the window: nothing to recall.
    expect(await askContext("user_A", "Where does my sister Saraa live?", T0 + 200, db)).toEqual({});
    await appendChat("user_A", Array.from({ length: ASK_WINDOW }, (_, i) => said(`n${i}`, i % 2 ? "assistant" : "user", `later turn ${i}`, { at: T0 + 50 + i })), T0 + 300, db);
    const ctx = await askContext("user_A", "Where does my sister Saraa live?", T0 + 400, db);
    expect(ctx.recalled?.[0].text).toContain("My sister Saraa lives in Darkhan");
    expect(ctx.summary).toBeUndefined();
  });

  it("waits until eight turns have left the window, then sends them once, capped", async () => {
    const db = memoryChatBackend();
    const fetchMock = ok("Saraa, the sister, lives in Darkhan.");
    await appendChat("user_A", talk(ASK_WINDOW + 7), T0 + 100, db);
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: fetchMock as unknown as typeof fetch, now: T0 + 200 })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    await appendChat("user_A", talk(ASK_WINDOW + 30), T0 + 100, db);
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: fetchMock as unknown as typeof fetch, now: T0 + 200 })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/summarize");
    const body = JSON.parse(String(init?.body)) as { summary: string; lang: string; turns: { role: string; text: string }[] };
    expect(body.lang).toBe("en");
    expect(body.summary).toBe("");
    expect(body.turns).toHaveLength(16);
    expect(body.turns[0]).toEqual({ role: "user", text: "My sister Saraa lives in Darkhan" });
    for (const t of body.turns) expect(t.text.length).toBeLessThanOrEqual(600);

    expect((await loadChat("user_A", T0 + 300, db)).summary).toBe("Saraa, the sister, lives in Darkhan.");
    expect((await askContext("user_A", "hello", T0 + 300, db)).summary).toBe("Saraa, the sister, lives in Darkhan.");

    // The next call carries the summary so far and only the turns after the ones already folded in.
    await refreshSummary("user_A", "en", { backend: db, fetch: fetchMock as unknown as typeof fetch, now: T0 + 400 });
    const next = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { summary: string; turns: { text: string }[] };
    expect(next.summary).toBe("Saraa, the sister, lives in Darkhan.");
    expect(next.turns[0].text.startsWith("turn number 16 ")).toBe(true);
  });

  it("a refused or failed summary changes nothing", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", talk(ASK_WINDOW + 10), T0 + 100, db);
    const busy = vi.fn(async () => new Response(JSON.stringify({ error: "busy" }), { status: 429 }));
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: busy as unknown as typeof fetch, now: T0 + 200 })).toBe(false);
    const down = vi.fn(async () => {
      throw new TypeError("network");
    });
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: down as unknown as typeof fetch, now: T0 + 200 })).toBe(false);
    const empty = ok("   ");
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: empty as unknown as typeof fetch, now: T0 + 200 })).toBe(false);
    expect((await loadChat("user_A", T0 + 300, db)).summary).toBe("");
  });

  it("a summary call that never answers is given up on, and the next turn can try again", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", talk(ASK_WINDOW + 10), T0 + 100, db);
    const stuck = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: stuck as unknown as typeof fetch, now: T0 + 200, waitMs: 30 })).toBe(false);
    expect(stuck).toHaveBeenCalledTimes(1);
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: ok("Notes at last.") as unknown as typeof fetch, now: T0 + 300 })).toBe(true);
    expect((await loadChat("user_A", T0 + 400, db)).summary).toBe("Notes at last.");
  });

  it("the summary can be deleted on its own, and is not rebuilt from the same turns", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", talk(ASK_WINDOW + 10), T0 + 100, db);
    const fetchMock = ok("Old notes.");
    await refreshSummary("user_A", "en", { backend: db, fetch: fetchMock as unknown as typeof fetch, now: T0 + 200 });
    await clearSummary("user_A", T0 + 300, db);
    expect((await loadChat("user_A", T0 + 300, db)).summary).toBe("");
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: fetchMock as unknown as typeof fetch, now: T0 + 400 })).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a conversation deleted while the summary was being written does not come back as a summary", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", talk(ASK_WINDOW + 10), T0 + 100, db);
    const slow = vi.fn(async () => {
      // The person presses "Delete conversation" and then says something new, all before the model answers.
      await clearChat("user_A", db);
      await appendChat("user_A", said("new1", "user", "Good morning"), T0 + 250, db);
      return new Response(JSON.stringify({ summary: "Saraa, the sister, lives in Darkhan." }), { status: 200 });
    });
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: slow as unknown as typeof fetch, now: T0 + 200 })).toBe(false);
    const snap = await loadChat("user_A", T0 + 300, db);
    expect(snap.summary).toBe("");
    expect(snap.messages.map((m) => m.id)).toEqual(["new1"]);
    expect(await askContext("user_A", "Where does my sister Saraa live?", T0 + 300, db)).toEqual({});
  });

  it("a summary deleted while a new one was being written stays deleted", async () => {
    const db = memoryChatBackend();
    await appendChat("user_A", talk(ASK_WINDOW + 30), T0 + 100, db);
    await refreshSummary("user_A", "en", { backend: db, fetch: ok("Old notes about Saraa.") as unknown as typeof fetch, now: T0 + 200 });
    const slow = vi.fn(async () => {
      await clearSummary("user_A", T0 + 250, db);
      return new Response(JSON.stringify({ summary: "Old notes about Saraa, and more." }), { status: 200 });
    });
    expect(await refreshSummary("user_A", "en", { backend: db, fetch: slow as unknown as typeof fetch, now: T0 + 300 })).toBe(false);
    expect((await loadChat("user_A", T0 + 400, db)).summary).toBe("");
  });

  it("a summary is cut to 1200 characters on a whole sentence", () => {
    const long = "This is one sentence of the notes. ".repeat(60);
    const cut = cleanSummary(long);
    expect(cut.length).toBeLessThanOrEqual(SUMMARY_MAX);
    expect(cut.endsWith("notes.")).toBe(true);
    expect(cleanSummary(42)).toBe("");
  });
});

describe("small helpers for the screen", () => {
  it("savedTime gives the clock for today and the date for another day", () => {
    const now = Date.parse("2026-11-21T15:00:00Z");
    expect(savedTime(Date.parse("2026-11-21T14:05:00Z"), "en", now, "UTC")).toBe("14:05");
    const other = savedTime(Date.parse("2026-11-19T14:05:00Z"), "en", now, "UTC");
    expect(other).toContain("19");
    expect(other).toContain("14:05");
  });

  it("saveSyncChoice sends only the choice and reports whether the server took it", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    expect(await saveSyncChoice(true, fetchMock as unknown as typeof fetch)).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/sync");
    expect(fetchMock.mock.calls[0][1]?.method).toBe("PUT");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ cloudSync: true });
    const refuse = vi.fn(async () => new Response("{}", { status: 503 }));
    expect(await saveSyncChoice(false, refuse as unknown as typeof fetch)).toBe(false);
    const offline = vi.fn(async () => {
      throw new TypeError("network");
    });
    expect(await saveSyncChoice(true, offline as unknown as typeof fetch)).toBe(false);
  });

  it("loadSyncChoice reports what the server holds, and null when it cannot be asked", async () => {
    const answer = (status: number, body?: unknown) => vi.fn(async (_url: string, _init?: RequestInit) => new Response(body === undefined ? null : JSON.stringify(body), { status })) as unknown as typeof fetch;
    const on = answer(200, { state: { memory: {}, reminders: [], cloudSync: { on: true, updatedAt: "2026-11-21T10:00:00.000Z" } } });
    expect(await loadSyncChoice(on)).toBe(true);
    expect((on as unknown as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual(["/api/sync", { cache: "no-store" }]);
    // A linked bot keeps a copy too, but that is not this choice.
    expect(await loadSyncChoice(answer(200, { state: { memory: {}, reminders: [] } }))).toBe(false);
    expect(await loadSyncChoice(answer(200, { state: { memory: {}, reminders: [], cloudSync: { on: false, updatedAt: "2026-11-21T10:00:00.000Z" } } }))).toBe(false);
    expect(await loadSyncChoice(answer(200, { state: null }))).toBe(false);
    // Another device turned it off: the server has nothing.
    expect(await loadSyncChoice(answer(204))).toBe(false);
    expect(await loadSyncChoice(answer(409, { error: "not_linked" }))).toBe(false);
    // Signed out, no database, a server error or no network: unknown, so the switch keeps what the device has.
    for (const status of [401, 429, 500, 503]) expect(await loadSyncChoice(answer(status, { error: "x" })), String(status)).toBeNull();
    const offline = vi.fn(async () => {
      throw new TypeError("network");
    });
    expect(await loadSyncChoice(offline as unknown as typeof fetch)).toBeNull();
  });
});
