// The dashboard data kept for an outage (lib/offline-store.ts): one snapshot per place and person,
// what a stored snapshot may still say once it is old, the "Saved 14:05, offline" label, and the
// device side of it (lib/device-store.ts): who the kept data belongs to when the sign-in service
// cannot be reached and what signing out removes. The hooks themselves run in tests/offline-hooks.test.ts.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ambient } from "@/lib/ambient-types";
import { forgetUser, lastUser, rememberUser, takeDue } from "@/lib/device-store";
import { LANGS } from "@/lib/lang";
import {
  aged,
  AIR_MAX_MS,
  clearOffline,
  forStorage,
  isOffline,
  keepNews,
  keptNews,
  loadNews,
  loadPlace,
  MAX_KEEP_MS,
  MAX_PLACES,
  memoryShelf,
  offlineUser,
  parseStoredPlace,
  saveNews,
  savePlace,
  setOfflineUser,
  setShelf,
  storedLabel,
  TRAFFIC_MAX_MS,
} from "@/lib/offline-store";
import { UI } from "@/lib/ui-text";
import { feedGone, whereKey } from "@/lib/use-ambient";

const MIN = 60_000;
const HOUR = 60 * MIN;
// 21 Nov 2026, 14:05 in Ulaanbaatar (UTC+8).
const T0 = Date.parse("2026-11-21T06:05:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

function snapshot(over: Partial<Ambient> = {}): Ambient {
  return {
    place: "Erdenet",
    country: "MN",
    coords: { lat: 49.03471, lng: 104.08281 },
    locatedBy: "device",
    sky: { kind: "snow", intensity: 0.4, isDay: true, windKph: 12, cloudCover: 90 },
    weather: {
      source: "open-meteo",
      at: iso(T0),
      tempC: -12,
      feelsC: -18,
      text: "Light snow",
      days: [
        { date: "2026-11-20", minC: -20, maxC: -9, text: "Clear", kind: "clear", precipChance: 0 },
        { date: "2026-11-21", minC: -19, maxC: -10, text: "Snow", kind: "snow", precipChance: 70 },
        { date: "2026-11-22", minC: -22, maxC: -12, text: "Cloudy", kind: "cloudy", precipChance: 10 },
      ],
      hourly: [
        { time: "2026-11-21T06:00:00Z", tempC: -12, kind: "snow", precipChance: 70 },
        { time: "2026-11-21T07:00:00Z", tempC: -13, kind: "snow", precipChance: 60 },
        { time: "2026-11-21T08:00:00Z", tempC: -14, kind: "cloudy", precipChance: 20 },
      ],
    },
    air: { aqi: 82, category: "moderate", pm25: 27, source: "open-meteo", at: iso(T0) },
    traffic: { level: "moderate", delayMin: 4, at: iso(T0) },
    stops: [{ name: "Central", distanceM: 120, lat: 49.0341, lng: 104.0822, lines: [{ route: "1", minutes: 4 }] }],
    stopsSource: "erdenet-live",
    photo: { url: "https://lh3.googleusercontent.com/p/x", attribution: { name: "A", uri: "https://maps.google.com/a" } },
    address: "Kuwait street 6-1, Bayan-Undur",
    taxis: [{ name: "Taxi 1950", phone: "1950", distanceM: 300, lat: 49.03, lng: 104.08 }],
    nextBus: { line: "1", departsInMin: 4, source: "erdenet-live", kind: "estimate", at: iso(T0), stop: "Central" },
    timeZone: "Asia/Ulaanbaatar",
    localHour: 14,
    ...over,
  };
}

const HOME = whereKey(true, "");
let shelf: ReturnType<typeof memoryShelf>;
beforeEach(() => {
  shelf = memoryShelf();
  setShelf(shelf);
});
afterEach(() => {
  setShelf(undefined);
  setOfflineUser(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the stored snapshot", () => {
  it("comes back for the same person and place, with the time it was saved", async () => {
    expect(await savePlace("user_a", HOME, "mn", snapshot(), T0)).toBe(true);
    const rec = await loadPlace("user_a", HOME, T0 + 5 * MIN);
    expect(rec).toMatchObject({ user: "user_a", where: HOME, lang: "mn", savedAt: T0 });
    expect(rec?.data.weather?.tempC).toBe(-12);
    expect(rec?.data.stops[0].name).toBe("Central");
  });

  it("is kept without the street address, the photo and the exact position", async () => {
    const kept = forStorage(snapshot());
    expect(kept).not.toHaveProperty("address");
    expect(kept).not.toHaveProperty("photo");
    expect(kept.coords).toEqual({ lat: 49.03, lng: 104.08 });
    await savePlace("user_a", HOME, "en", snapshot(), T0);
    const disk = JSON.stringify([...shelf.map.values()]);
    expect(disk).not.toContain("Kuwait street");
    expect(disk).not.toContain("googleusercontent");
    expect(disk).not.toContain("49.03471");
  });

  it("is never read for another person, another place or with no person", async () => {
    await savePlace("user_a", HOME, "en", snapshot(), T0);
    expect(await loadPlace("user_b", HOME, T0)).toBeNull();
    expect(await loadPlace("user_a", whereKey(false, "Berlin"), T0)).toBeNull();
    expect(await loadPlace(null, HOME, T0)).toBeNull();
    // A record moved under another person's key by hand still names its owner, and is refused.
    shelf.map.set(`p|user_b|${HOME}`, shelf.map.get(`p|user_a|${HOME}`));
    expect(await loadPlace("user_b", HOME, T0)).toBeNull();
    // Nothing is written with no person or with an id that is not an id.
    expect(await savePlace(null, HOME, "en", snapshot(), T0)).toBe(false);
    expect(await savePlace("a|b", HOME, "en", snapshot(), T0)).toBe(false);
    expect(shelf.map.size).toBe(2);
  });

  it("keeps five places a person: the one saved longest ago gives way", async () => {
    const cities = ["Erdenet", "Ulaanbaatar", "Darkhan", "Berlin", "Beijing", "Moscow"];
    for (const [i, c] of cities.entries()) await savePlace("user_a", whereKey(false, c), "en", snapshot({ place: c }), T0 + i * MIN);
    await savePlace("user_b", whereKey(false, "Erdenet"), "en", snapshot(), T0);
    const mine = [...shelf.map.keys()].filter((k) => k.startsWith("p|user_a|"));
    expect(mine).toHaveLength(MAX_PLACES);
    expect(await loadPlace("user_a", whereKey(false, "Erdenet"), T0 + HOUR)).toBeNull();
    expect((await loadPlace("user_a", whereKey(false, "Moscow"), T0 + HOUR))?.data.place).toBe("Moscow");
    // Another person's places are not counted and not touched.
    expect(await loadPlace("user_b", whereKey(false, "Erdenet"), T0 + HOUR)).not.toBeNull();
  });

  it("a newer load of the same place replaces the older one", async () => {
    await savePlace("user_a", HOME, "en", snapshot(), T0);
    await savePlace("user_a", HOME, "de", snapshot({ place: "Erdenet (neu)" }), T0 + 10 * MIN);
    expect(await loadPlace("user_a", HOME, T0 + 11 * MIN)).toMatchObject({ lang: "de", savedAt: T0 + 10 * MIN, data: { place: "Erdenet (neu)" } });
    expect(shelf.map.size).toBe(1);
  });

  it("is not shown at all after a week, and a damaged record is refused", async () => {
    await savePlace("user_a", HOME, "en", snapshot(), T0);
    expect(await loadPlace("user_a", HOME, T0 + MAX_KEEP_MS + MIN)).toBeNull();
    expect(shelf.map.size).toBe(0);
    for (const bad of [null, "text", [], { user: "user_a", where: HOME, lang: "xx", savedAt: T0, data: snapshot() }, { user: "user_a", where: HOME, lang: "en", savedAt: "now", data: snapshot() }, { user: "user_a", where: HOME, lang: "en", savedAt: T0, data: { sky: null, stops: [] } }]) {
      expect(parseStoredPlace(bad, "user_a", HOME)).toBeNull();
    }
  });

  it("a record whose inside is not what the cards walk (another build's, or damaged) is refused whole, so nothing can break on it", () => {
    const rec = (data: unknown) => ({ user: "user_a", where: HOME, lang: "en", savedAt: T0, data });
    expect(parseStoredPlace(rec(forStorage(snapshot())), "user_a", HOME)).not.toBeNull();
    expect(parseStoredPlace(rec({ ...snapshot(), weather: null, air: null, traffic: null, nextBus: null, coords: null, stops: [] }), "user_a", HOME)).not.toBeNull();
    const broken: unknown[] = [
      { ...snapshot(), weather: { tempC: -12 } }, // no forecast days to loop over
      { ...snapshot(), weather: { ...snapshot().weather, days: "none" } },
      { ...snapshot(), weather: { ...snapshot().weather, hourly: [{ tempC: 1 }] } },
      { ...snapshot(), stops: [null] },
      { ...snapshot(), stops: [{ name: "Central", distanceM: 1, lines: "soon" }] },
      { ...snapshot(), stops: [{ name: "Central", distanceM: 1, lines: [{ route: "1", minutes: "4" }] }] },
      { ...snapshot(), nextBus: { line: "1" } },
      { ...snapshot(), air: "bad" },
      { ...snapshot(), timeZone: 8 },
    ];
    for (const data of broken) {
      expect(parseStoredPlace(rec(data), "user_a", HOME)).toBeNull();
    }
    // Everything that is accepted goes through aged() without an error.
    expect(() => aged(parseStoredPlace(rec(forStorage(snapshot())), "user_a", HOME)!.data, T0, T0 + HOUR)).not.toThrow();
  });

  it("works without storage: nothing is kept, nothing throws", async () => {
    setShelf(null);
    expect(await savePlace("user_a", HOME, "en", snapshot(), T0)).toBe(false);
    expect(await loadPlace("user_a", HOME, T0)).toBeNull();
    setShelf({ get: () => Promise.reject(new Error("blocked")), put: () => Promise.reject(new Error("full")), delete: () => Promise.reject(new Error("blocked")), keys: () => Promise.reject(new Error("blocked")) });
    expect(await savePlace("user_a", HOME, "en", snapshot(), T0)).toBe(false);
    expect(await loadPlace("user_a", HOME, T0)).toBeNull();
    await expect(clearOffline("user_a")).resolves.toBeUndefined();
  });

  it("signing out removes one person's places and news, and leaves the other person's", async () => {
    await savePlace("user_a", HOME, "en", snapshot(), T0);
    await saveNews("user_a", "en|MN", [{ title: "Headline", source: "Montsame", url: "https://montsame.mn/a", publishedAt: iso(T0) }], T0);
    await savePlace("user_b", HOME, "en", snapshot(), T0);
    await clearOffline("user_a");
    expect([...shelf.map.keys()]).toEqual([`p|user_b|${HOME}`]);
  });
});

describe("stored news", () => {
  it("comes back with the time it was saved; only web links survive", async () => {
    const list = [
      { title: "Road closed", source: "Montsame", url: "https://montsame.mn/a", publishedAt: iso(T0 - HOUR), category: ["domestic"] },
      { title: "Bad link", source: "X", url: "javascript:alert(1)", publishedAt: null, category: [] },
    ];
    expect(await saveNews("user_a", "en|MN", list, T0)).toBe(true);
    const back = await loadNews("user_a", "en|MN", T0 + HOUR);
    expect(back?.savedAt).toBe(T0);
    expect(back?.headlines).toEqual([list[0]]);
    expect(await loadNews("user_b", "en|MN", T0)).toBeNull();
    expect(await loadNews("user_a", "de|DE", T0)).toBeNull();
    expect(await saveNews("user_a", "en|MN", [], T0)).toBe(false);
  });

  it("the news card keeps and reads for the person on this device, and for nobody when there is none", async () => {
    const list = [{ title: "Road closed", source: "Montsame", url: "https://montsame.mn/a", publishedAt: null, category: [] }];
    expect(await keepNews("en|MN", list)).toBe(false);
    expect(await keptNews("en|MN")).toBeNull();
    setOfflineUser("user_a");
    expect(await keepNews("en|MN", list)).toBe(true);
    expect((await keptNews("en|MN"))?.headlines).toEqual(list);
    setOfflineUser("user_b");
    expect(await keptNews("en|MN")).toBeNull();
  });
});

describe("what a stored snapshot may still say", () => {
  it("drops minutes that came from live vehicle positions, on the stop and as the next bus", () => {
    const now = aged(snapshot(), T0, T0 + MIN);
    expect(now.stops).toEqual([{ name: "Central", distanceM: 120, lat: 49.0341, lng: 104.0822 }]);
    expect(now.nextBus).toBeNull();
  });

  it("drops real-time departures and keeps timetable ones only until they have left", () => {
    const timetable = snapshot({
      stopsSource: "transitous",
      stops: [{ name: "Hbf", distanceM: 200, lines: [{ route: "M10", minutes: 3, live: true }, { route: "S5", minutes: 12 }, { route: "U2", minutes: 2 }] }],
      nextBus: { line: "S5", departsInMin: 12, source: "transitous", kind: "scheduled", at: iso(T0) },
    });
    const soon = aged(timetable, T0, T0 + 5 * MIN);
    // S5 is still counted from the time it was saved (12 minutes then), as the transit card counts it.
    expect(soon.stops[0].lines).toEqual([{ route: "S5", minutes: 12 }]);
    expect(soon.nextBus?.line).toBe("S5");
    const late = aged(timetable, T0, T0 + 13 * MIN);
    expect(late.stops[0]).not.toHaveProperty("lines");
    expect(late.nextBus).toBeNull();
    // A bus marked live is never kept, however fresh.
    expect(aged(snapshot({ nextBus: { line: "7", departsInMin: 9, source: "transitous", kind: "live", at: iso(T0) } }), T0, T0 + MIN).nextBus).toBeNull();
    // Nothing in a stored snapshot says live.
    expect(JSON.stringify(late)).not.toContain('"live"');
    expect(JSON.stringify(soon)).not.toContain('"live":true');
  });

  it("traffic older than 20 minutes and air older than 3 hours are unknown, not their old value", () => {
    expect(aged(snapshot(), T0, T0 + TRAFFIC_MAX_MS - MIN).traffic?.level).toBe("moderate");
    expect(aged(snapshot(), T0, T0 + TRAFFIC_MAX_MS + MIN).traffic).toBeNull();
    expect(aged(snapshot(), T0, T0 + AIR_MAX_MS - MIN).air?.aqi).toBe(82);
    expect(aged(snapshot(), T0, T0 + AIR_MAX_MS + MIN).air).toBeNull();
    // A reading measured before the snapshot was saved is aged from when it was measured.
    expect(aged(snapshot({ traffic: { level: "heavy", delayMin: 9, at: iso(T0 - 15 * MIN) } }), T0, T0 + 10 * MIN).traffic).toBeNull();
  });

  it("drops forecast hours and days that have passed, and keeps the weather with its own time", () => {
    const later = aged(snapshot(), T0, T0 + 2 * HOUR); // 16:05 in Erdenet, 08:05 UTC
    expect(later.weather?.hourly?.map((h) => h.time)).toEqual(["2026-11-21T08:00:00Z"]);
    expect(later.weather?.days.map((d) => d.date)).toEqual(["2026-11-21", "2026-11-22"]);
    expect(later.weather).toMatchObject({ tempC: -12, at: iso(T0) });
    const tomorrow = aged(snapshot(), T0, T0 + 20 * HOUR); // 10:05 on the 22nd in Erdenet
    expect(tomorrow.weather?.days.map((d) => d.date)).toEqual(["2026-11-22"]);
    expect(tomorrow.weather?.hourly).toEqual([]);
  });

  it("after an hour the sky is no longer a claim about the weather outside; the local hour follows the clock", () => {
    expect(aged(snapshot(), T0, T0 + 30 * MIN).sky.known).toBeUndefined();
    expect(aged(snapshot(), T0, T0 + 2 * HOUR).sky).toMatchObject({ kind: "snow", known: false });
    expect(aged(snapshot(), T0, T0 + 2 * HOUR).localHour).toBe(16);
  });

  it("adds nothing and changes no input", () => {
    const before = snapshot();
    const copy = structuredClone(before);
    const out = aged(before, T0, T0 + 5 * HOUR);
    expect(before).toEqual(copy);
    expect(Object.keys(out).sort()).toEqual(Object.keys(before).sort());
    expect(out.taxis).toEqual(before.taxis);
    expect(out.place).toBe("Erdenet");
  });
});

describe("the label on stored data", () => {
  it("says when it was saved, and offline only when the network is gone", () => {
    const tz = { timeZone: "Asia/Ulaanbaatar", now: T0 + 30 * MIN };
    expect(storedLabel("en", T0, tz)).toBe("Saved 14:05, offline");
    expect(storedLabel("en", T0, { ...tz, offline: false })).toBe("Saved 14:05");
    expect(storedLabel("de", T0, tz)).toBe("Gespeichert: 14:05, offline");
    expect(storedLabel("ru", T0, tz)).toBe("Сохранено: 14:05, нет сети");
    expect(storedLabel("mn", T0, tz)).toContain("14:05");
    expect(storedLabel("zh", T0, tz)).toContain("14:05");
  });

  it("carries the date when it was saved on another day", () => {
    const label = storedLabel("en", T0, { timeZone: "Asia/Ulaanbaatar", now: T0 + 26 * HOUR });
    expect(label).toMatch(/^Saved .*21.*14:05, offline$/);
    expect(label).toContain("Nov");
  });

  it("exists in all five languages with the time slot, no long dashes and no word for live", () => {
    for (const lang of LANGS) {
      const t = UI[lang].offline;
      expect(t.savedOffline).toContain("{time}");
      expect(t.savedAt).toContain("{time}");
      for (const s of Object.values(t)) {
        expect(s.length).toBeGreaterThan(5);
        expect(s).not.toMatch(/[\u2013\u2014]/);
        expect(s).not.toMatch(/\blive\b/i);
      }
    }
  });
});

describe("who the kept data belongs to", () => {
  function storage(): Map<string, string> {
    const m = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
    return m;
  }

  it("the last signed-in person is remembered on the device and is the one data is kept for", () => {
    storage();
    expect(lastUser()).toBeNull();
    rememberUser("user_a");
    expect(lastUser()).toBe("user_a");
    expect(offlineUser()).toBe("user_a");
    rememberUser("not an id");
    expect(lastUser()).toBe("user_a");
  });

  it("another person signing in removes what was kept for the one before", async () => {
    storage();
    rememberUser("user_a");
    await savePlace("user_a", HOME, "en", snapshot(), T0);
    rememberUser("user_b");
    await vi.waitFor(() => expect(shelf.map.size).toBe(0));
    expect(lastUser()).toBe("user_b");
    expect(offlineUser()).toBe("user_b");
  });

  it("signing out forgets the person, removes the kept data and tells the service worker to drop the app page", async () => {
    const m = storage();
    const posted: unknown[] = [];
    vi.stubGlobal("navigator", { serviceWorker: { controller: { postMessage: (x: unknown) => void posted.push(x) } } });
    rememberUser("user_a");
    await savePlace("user_a", HOME, "en", snapshot(), T0);
    forgetUser();
    expect(lastUser()).toBeNull();
    expect(offlineUser()).toBeNull();
    expect(m.size).toBe(0);
    // First the app said a signed-in person has it on screen (this page's HTML was not read as the app here), then that they left.
    expect(posted).toEqual([{ type: "aspire:signed-in", page: false }, { type: "aspire:signed-out" }]);
    await vi.waitFor(() => expect(shelf.map.size).toBe(0));
  });

  it("a page the worker does not control yet (the first visit) still gets its word through, once the worker runs", async () => {
    storage();
    const posted: unknown[] = [];
    vi.stubGlobal("navigator", { serviceWorker: { controller: null, ready: Promise.resolve({ active: { postMessage: (x: unknown) => void posted.push(x) } }) } });
    rememberUser("user_a");
    expect(posted).toEqual([]);
    await vi.waitFor(() => expect(posted).toEqual([{ type: "aspire:signed-in", page: false }]));
  });

  it("a tampered or blocked store gives no person", () => {
    const m = storage();
    m.set("aspire-last-user", "../../etc|x");
    expect(lastUser()).toBeNull();
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } });
    expect(lastUser()).toBeNull();
    expect(() => rememberUser("user_a")).not.toThrow();
    expect(() => forgetUser()).not.toThrow();
  });

  it("offline is the browser's own word", () => {
    expect(isOffline()).toBe(false);
    vi.stubGlobal("navigator", { onLine: false });
    expect(isOffline()).toBe(true);
    vi.stubGlobal("navigator", { onLine: true });
    expect(isOffline()).toBe(false);
  });
});

describe("a due reminder with no network", () => {
  // How it sounds, and what a browser that needs a touch first does, is in tests/offline-hooks.test.ts.
  it("is still taken from the device's own list, with no request to anyone", () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    vi.stubGlobal("navigator", { onLine: false });
    const device = { memory: {}, reminders: [{ id: "r1", text: "Take the pills", at: iso(T0 - MIN), repeatDaily: false }, { id: "r2", text: "Later", at: iso(T0 + HOUR), repeatDaily: false }] };
    const { due, next } = takeDue(device, new Date(T0));
    expect(due.map((r) => r.text)).toEqual(["Take the pills"]);
    expect(next.reminders.map((r) => r.id)).toEqual(["r2"]);
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("the live feeds (bus positions, parking, fuel)", () => {
  // The poll itself, losing its value while the feed is silent, runs in tests/offline-hooks.test.ts.
  it("lose their last value after three missed polls, and never sooner than two minutes", () => {
    // Erdenet's buses are asked every 30 seconds: gone after two minutes of silence.
    expect(feedGone(T0, 30_000, T0 + 119_000)).toBe(false);
    expect(feedGone(T0, 30_000, T0 + 121_000)).toBe(true);
    // The city feed is asked every minute: gone after three.
    expect(feedGone(T0, 60_000, T0 + 179_000)).toBe(false);
    expect(feedGone(T0, 60_000, T0 + 181_000)).toBe(true);
    // A feed that never answered has nothing to keep.
    expect(feedGone(0, 60_000, T0)).toBe(true);
  });
});

describe("the device hook's lines the screens rely on", () => {
  // What these lines do is run in tests/offline-hooks.test.ts; here only that the anchors are still there.
  it("the sign-in line stays, and the cloud copy is used only for a person the sign-in service named", () => {
    const device = readFileSync(new URL("../lib/device-store.ts", import.meta.url), "utf8");
    expect(device).toContain("const { userId } = useAuth();");
    expect(device).toContain("const known = useKnownUser(userId);");
    expect(device).toContain("useUserState(known, !!userId)");
  });
});

describe("the browser's own storage (IndexedDB)", () => {
  /** A small IndexedDB: one store, and a connection the test can cut. */
  function fakeIdb() {
    const data = new Map<string, unknown>();
    const state = { opens: 0, cut: false };
    type Req = { result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null; onblocked: (() => void) | null; onupgradeneeded: (() => void) | null; error: unknown };
    const connection = () => ({
      onclose: null,
      onversionchange: null,
      close: () => undefined,
      createObjectStore: () => undefined,
      transaction: () => {
        if (state.cut) {
          state.cut = false;
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        }
        const tx: { oncomplete: (() => void) | null; onerror: (() => void) | null; onabort: (() => void) | null; error: unknown; objectStore: () => unknown } = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          error: null,
          objectStore: () => {
            const req = (fn: () => unknown) => {
              const r: { result: unknown } = { result: undefined };
              queueMicrotask(() => {
                r.result = fn();
                tx.oncomplete?.();
              });
              return r;
            };
            return {
              get: (k: string) => req(() => structuredClone(data.get(k))),
              put: (v: unknown, k: string) => req(() => void data.set(k, structuredClone(v))),
              delete: (k: string) => req(() => void data.delete(k)),
              getAllKeys: () => req(() => [...data.keys()]),
            };
          },
        };
        return tx;
      },
    });
    const idb = {
      open: () => {
        state.opens++;
        const r: Req = { result: connection(), onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null, error: null };
        queueMicrotask(() => r.onsuccess?.());
        return r;
      },
    };
    return { idb, state, data };
  }

  it("keeps and reads through one connection, and opens a new one after the browser closed it", async () => {
    const f = fakeIdb();
    vi.stubGlobal("indexedDB", f.idb);
    setShelf(undefined);
    expect(await savePlace("user_a", HOME, "en", snapshot(), T0)).toBe(true);
    expect((await loadPlace("user_a", HOME, T0))?.data.place).toBe("Erdenet");
    expect(f.state.opens).toBe(1);
    // The browser closes the connection (its storage was cleared): that one write is lost, the next works again.
    f.state.cut = true;
    expect(await savePlace("user_a", HOME, "en", snapshot({ place: "Lost" }), T0 + MIN)).toBe(false);
    expect(await savePlace("user_a", HOME, "en", snapshot({ place: "Kept again" }), T0 + 2 * MIN)).toBe(true);
    expect(f.state.opens).toBe(2);
    expect((await loadPlace("user_a", HOME, T0 + 3 * MIN))?.data.place).toBe("Kept again");
  });

  it("a browser that forbids even looking at its storage (private mode, blocked site data) breaks nothing", async () => {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      get: () => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    try {
      setShelf(undefined);
      expect(await savePlace("user_a", HOME, "en", snapshot(), T0)).toBe(false);
      expect(await loadPlace("user_a", HOME, T0)).toBeNull();
      expect(await keptNews("en|MN")).toBeNull();
      await expect(clearOffline("user_a")).resolves.toBeUndefined();
    } finally {
      delete (globalThis as { indexedDB?: unknown }).indexedDB;
    }
  });
});
