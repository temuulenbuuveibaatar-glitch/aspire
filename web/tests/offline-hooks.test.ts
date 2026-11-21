// The hooks behind opening with no network, run for real (tests/hook-harness.ts): who the device
// takes the person to be while the sign-in service is silent (lib/device-store.ts useKnownUser),
// that a person who is only remembered never reaches the cloud copy (useDevice), and what the
// dashboard shows when the network is gone, slow, failing or says signed out (lib/use-ambient.ts).
// The sign-in service, the server and the storage are fakes: nothing leaves the test.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ambient } from "@/lib/ambient-types";
import { AUTH_WAIT_MS, lastUser, primeReminderSound, resetReminderSound, ringReminder, setServerMade, stateKey, useDevice, useKnownUser } from "@/lib/device-store";
import { loadPlace, memoryShelf, offlineUser, savePlace, setOfflineUser, setShelf } from "@/lib/offline-store";
import { emptyState, type UserState } from "@/lib/state";
import { useAmbient, usePoll, whereKey } from "@/lib/use-ambient";
import { fakePage, mountHook, type FakePage } from "./hook-harness";

// What the sign-in service says: undefined = no answer yet, null = nobody, a string = that person.
const auth = vi.hoisted(() => ({ userId: undefined as string | null | undefined }));
vi.mock("@clerk/nextjs", () => ({ useAuth: () => ({ userId: auth.userId }) }));

// 21 Nov 2026, 14:05 in Ulaanbaatar.
const T0 = Date.parse("2026-11-21T06:05:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const ERDENET = whereKey(false, "Erdenet");

function snapshot(over: Partial<Ambient> = {}): Ambient {
  return {
    place: "Erdenet",
    country: "MN",
    coords: { lat: 49.03471, lng: 104.08281 },
    locatedBy: "city",
    sky: { kind: "snow", intensity: 0.4, isDay: true, windKph: 12, cloudCover: 90 },
    weather: { source: "open-meteo", at: iso(T0), tempC: -12, feelsC: -18, text: "Light snow", days: [{ date: "2026-11-21", minC: -19, maxC: -10, text: "Snow", kind: "snow", precipChance: 70 }] },
    air: { aqi: 82, category: "moderate", at: iso(T0) },
    traffic: { level: "moderate", delayMin: 4, at: iso(T0) },
    stops: [{ name: "Central", distanceM: 120, lines: [{ route: "1", minutes: 4 }] }],
    stopsSource: "erdenet-live",
    address: "Kuwait street 6-1",
    nextBus: { line: "1", departsInMin: 4, source: "erdenet-live", kind: "estimate", at: iso(T0) },
    timeZone: "Asia/Ulaanbaatar",
    localHour: 14,
    ...over,
  };
}

const withMemory = (key: string, value: string): UserState => ({ ...emptyState(), memory: { [key]: { value, updatedAt: iso(T0) } } });

let page: FakePage;
let shelf: ReturnType<typeof memoryShelf>;
/** Every request the page made, and what the fake server answers (one entry per path; a function is asked each time). */
let asked: { url: string; method: string }[];
let server: Record<string, () => Response | Promise<Response>>;

function open(opts: Parameters<typeof fakePage>[0] = {}) {
  page = fakePage(opts);
  asked = [];
  server = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      asked.push({ url, method: init?.method ?? "GET" });
      const answer = server[url];
      if (!answer) throw new TypeError("no network");
      return answer();
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  auth.userId = undefined;
  shelf = memoryShelf();
  setShelf(shelf);
  setServerMade(false);
});
afterEach(() => {
  setShelf(undefined);
  setOfflineUser(null);
  resetReminderSound();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("who the device takes the person to be", () => {
  it("with no network: the person who last used Aspire here, at once", async () => {
    open({ online: false });
    page.storage.set("aspire-last-user", "user_a");
    const h = await mountHook(() => useKnownUser(auth.userId));
    await page.wait();
    expect(h.current).toBe("user_a");
    expect(offlineUser()).toBe("user_a");
  });

  it("with a network the sign-in service gets its time first, and going offline ends the wait", async () => {
    open();
    page.storage.set("aspire-last-user", "user_a");
    const h = await mountHook(() => useKnownUser(auth.userId));
    await page.wait(AUTH_WAIT_MS - 100);
    expect(h.current).toBeFalsy();
    expect(offlineUser()).toBeNull();
    await page.wait(100);
    expect(h.current).toBe("user_a");
    await h.unmount();

    const again = await mountHook(() => useKnownUser(auth.userId));
    await page.wait(1_000);
    expect(again.current).toBeFalsy();
    await page.online(false);
    expect(again.current).toBe("user_a");
  });

  it("nobody was ever here: nobody is assumed", async () => {
    open({ online: false });
    const h = await mountHook(() => useKnownUser(auth.userId));
    await page.wait(AUTH_WAIT_MS);
    expect(h.current).toBeFalsy();
  });

  it("the sign-in service names the person: remembered, and the worker is told the app is on screen", async () => {
    open();
    auth.userId = "user_a";
    setServerMade(true);
    const h = await mountHook(() => useKnownUser(auth.userId));
    expect(h.current).toBe("user_a");
    expect(lastUser()).toBe("user_a");
    expect(page.posted).toEqual([{ type: "aspire:signed-in", page: true }]);
  });

  it("tells the worker whether this page's own HTML was the app: yes after a page load, no when the app was reached by a link", async () => {
    open();
    auth.userId = "user_a";
    server["/api/sync"] = () => new Response(null, { status: 204 });
    // Signing in from the opening page: the app is drawn in the browser, over HTML that was the opening page.
    const drawn = await mountHook(() => useDevice());
    await page.wait();
    expect(page.posted).toEqual([{ type: "aspire:signed-in", page: false }]);
    await drawn.unmount();
    // A page load of the app: React takes over the server's HTML.
    page.posted.length = 0;
    await mountHook(() => useDevice(), { serverHtml: true });
    await page.wait();
    expect(page.posted).toEqual([{ type: "aspire:signed-in", page: true }]);
  });

  it("signed out, said with a network: the person, their saved dashboard and the kept page all go", async () => {
    open();
    page.storage.set("aspire-last-user", "user_a");
    await savePlace("user_a", ERDENET, "en", snapshot(), T0);
    auth.userId = null;
    const h = await mountHook(() => useKnownUser(auth.userId));
    await page.wait();
    expect(h.current).toBeNull();
    expect(lastUser()).toBeNull();
    expect(shelf.map.size).toBe(0);
    expect(page.posted).toEqual([{ type: "aspire:signed-out" }]);
  });

  it("nobody, said with no network, forgets nothing; back online it counts once the service has had its time", async () => {
    open({ online: false });
    page.storage.set("aspire-last-user", "user_a");
    await savePlace("user_a", ERDENET, "en", snapshot(), T0);
    auth.userId = null;
    const h = await mountHook(() => useKnownUser(auth.userId));
    await page.wait();
    expect(h.current).toBe("user_a");
    expect(shelf.map.size).toBe(1);
    await page.online(true);
    await page.wait(AUTH_WAIT_MS - 100);
    expect(h.current).toBe("user_a");
    expect(lastUser()).toBe("user_a");
    await page.wait(100);
    expect(h.current).toBeNull();
    expect(lastUser()).toBeNull();
    expect(shelf.map.size).toBe(0);
  });

  it("back online and the service names the same person in time: nothing is forgotten", async () => {
    open({ online: false });
    page.storage.set("aspire-last-user", "user_a");
    await savePlace("user_a", ERDENET, "en", snapshot(), T0);
    auth.userId = null;
    const h = await mountHook(() => useKnownUser(auth.userId));
    await page.wait();
    await page.online(true);
    await page.wait(2_000);
    auth.userId = "user_a";
    await h.rerender();
    await page.wait(AUTH_WAIT_MS * 2);
    expect(h.current).toBe("user_a");
    expect(lastUser()).toBe("user_a");
    expect(shelf.map.size).toBe(1);
    expect(page.posted).not.toContainEqual({ type: "aspire:signed-out" });
  });

  it("an id assumed earlier never comes back once the service has named someone else", async () => {
    open();
    page.storage.set("aspire-last-user", "user_a");
    const h = await mountHook(() => useKnownUser(auth.userId));
    await page.wait(AUTH_WAIT_MS);
    expect(h.current).toBe("user_a");
    auth.userId = "user_b";
    await h.rerender();
    expect(h.current).toBe("user_b");
    // The service falls silent again (a reload of its script): the device now knows user_b, never user_a.
    auth.userId = undefined;
    await h.rerender();
    expect(h.current).not.toBe("user_a");
    await page.wait(AUTH_WAIT_MS);
    expect(h.current).toBe("user_b");
  });
});

describe("a person who is only remembered, and the cloud copy", () => {
  // The session cookie on this device belongs to user_b by now; the server answers for the cookie.
  const cloudOfB = () => Response.json({ state: withMemory("secret of b", "from the cloud") });

  it("opens what is on the device and never asks the server for the cloud copy, nor sends theirs", async () => {
    open();
    page.storage.set("aspire-last-user", "user_a");
    page.storage.set(stateKey("user_a"), JSON.stringify(withMemory("sister", "Sarnai")));
    server["/api/sync"] = cloudOfB;
    const h = await mountHook(() => useDevice());
    expect(h.current.loaded).toBe(false);
    await page.wait(AUTH_WAIT_MS);
    expect(h.current.loaded).toBe(true);
    expect(h.current.device.memory).toEqual({ sister: "Sarnai" });
    // A change is kept on the device, and still nothing goes to the server.
    await act(async () => h.current.update((d) => ({ ...d, memory: { ...d.memory, city: "Erdenet" } })));
    await page.wait(5_000);
    page.win.dispatchEvent(new Event("aspire:sync"));
    await page.wait(5_000);
    expect(asked).toEqual([]);
    expect(JSON.parse(page.storage.get(stateKey("user_a"))!).memory.city.value).toBe("Erdenet");
    expect(JSON.stringify([...page.storage.values()])).not.toContain("secret of b");
  });

  it("the service then names someone else: that person's own state loads, and the first one's is left as it was", async () => {
    open();
    page.storage.set("aspire-last-user", "user_a");
    page.storage.set(stateKey("user_a"), JSON.stringify(withMemory("sister", "Sarnai")));
    server["/api/sync"] = cloudOfB;
    const h = await mountHook(() => useDevice());
    await page.wait(AUTH_WAIT_MS);
    const before = page.storage.get(stateKey("user_a"));
    auth.userId = "user_b";
    await h.rerender();
    await page.wait(3_000);
    expect(h.current.device.memory).toEqual({ "secret of b": "from the cloud" });
    expect(page.storage.get(stateKey("user_a"))).toBe(before);
    expect(JSON.stringify(asked)).toContain("/api/sync");
    // Nothing of user_a went up with user_b's session.
    expect(asked.filter((a) => a.method === "PUT")).toEqual([]);
    expect(lastUser()).toBe("user_b");
  });

  it("the service names the same person: the cloud copy is read then, once", async () => {
    open();
    page.storage.set("aspire-last-user", "user_a");
    page.storage.set(stateKey("user_a"), JSON.stringify(withMemory("sister", "Sarnai")));
    server["/api/sync"] = () => new Response(null, { status: 204 });
    const h = await mountHook(() => useDevice());
    await page.wait(AUTH_WAIT_MS);
    expect(asked).toEqual([]);
    auth.userId = "user_a";
    await h.rerender();
    await page.wait(1_000);
    expect(asked).toEqual([{ url: "/api/sync", method: "GET" }]);
    expect(h.current.device.memory).toEqual({ sister: "Sarnai" });
  });

  it("a person the service named at once is synced as before", async () => {
    open();
    auth.userId = "user_a";
    server["/api/sync"] = () => new Response(null, { status: 204 });
    await mountHook(() => useDevice());
    await page.wait();
    expect(asked).toEqual([{ url: "/api/sync", method: "GET" }]);
  });
});

describe("the dashboard with no answer from the server", () => {
  const args = { lang: "en" as const, shareLocation: false, city: "Erdenet" };
  const good = (over: Partial<Ambient> = {}) => () => Response.json(snapshot(over));

  it("no network on open: nothing is asked, and the saved snapshot is shown as saved, with what is wrong by now dropped", async () => {
    open({ online: false });
    setOfflineUser("user_a");
    const then = T0 - 30 * MIN;
    await savePlace("user_a", ERDENET, "en", snapshot({ traffic: { level: "moderate", delayMin: 4, at: iso(then) }, nextBus: { line: "1", departsInMin: 4, source: "erdenet-live", kind: "estimate", at: iso(then) } }), then);
    const h = await mountHook(() => useAmbient(args));
    await page.wait();
    expect(asked).toEqual([]);
    expect(h.current.savedAt).toBe(T0 - 30 * MIN);
    expect(h.current.at).toBe(T0 - 30 * MIN);
    expect(h.current.offline).toBe(true);
    expect(h.current.data?.weather?.tempC).toBe(-12);
    // Half an hour on, the minutes from bus positions and the traffic are gone.
    expect(h.current.data?.nextBus).toBeNull();
    expect(h.current.data?.traffic).toBeNull();
    expect(h.current.data?.stops[0]).not.toHaveProperty("lines");
  });

  it("no network and nothing saved, or only another person's snapshot: nothing is shown", async () => {
    open({ online: false });
    setOfflineUser("user_a");
    await savePlace("user_b", ERDENET, "en", snapshot(), T0);
    const h = await mountHook(() => useAmbient(args));
    await page.wait(10_000);
    expect(h.current).toMatchObject({ data: null, savedAt: null, offline: false });
  });

  it("a live answer is shown as live and kept for the person; when the network goes it turns into the saved copy, and back", async () => {
    open();
    setOfflineUser("user_a");
    server["/api/ambient"] = good();
    const h = await mountHook(() => useAmbient(args));
    await page.wait();
    expect(h.current).toMatchObject({ savedAt: null, offline: false, at: T0 });
    expect(h.current.data?.nextBus?.line).toBe("1");
    const kept = await loadPlace("user_a", ERDENET, T0);
    expect(kept?.savedAt).toBe(T0);
    expect(JSON.stringify([...shelf.map.values()])).not.toContain("Kuwait street");

    await page.wait(2 * MIN);
    await page.online(false);
    expect(asked).toHaveLength(1);
    expect(h.current).toMatchObject({ savedAt: T0, offline: true });
    expect(h.current.data?.nextBus).toBeNull();
    expect(h.current.data?.weather?.tempC).toBe(-12);

    server["/api/ambient"] = good({ place: "Erdenet again" });
    await page.online(true);
    expect(asked).toHaveLength(2);
    expect(h.current).toMatchObject({ savedAt: null, offline: false });
    expect(h.current.data?.place).toBe("Erdenet again");
  });

  it("the request fails though the browser says online: the saved copy, marked as saved", async () => {
    open();
    setOfflineUser("user_a");
    await savePlace("user_a", ERDENET, "en", snapshot(), T0 - 5 * MIN);
    const h = await mountHook(() => useAmbient(args));
    await page.wait();
    expect(asked).toHaveLength(1);
    expect(h.current).toMatchObject({ savedAt: T0 - 5 * MIN, offline: true });
  });

  it("the server is failing: the saved copy without the word offline, and a live snapshot on screen is not replaced by it", async () => {
    open();
    setOfflineUser("user_a");
    await savePlace("user_a", ERDENET, "en", snapshot(), T0 - 5 * MIN);
    server["/api/ambient"] = () => new Response("down", { status: 503 });
    const h = await mountHook(() => useAmbient(args));
    await page.wait();
    expect(h.current).toMatchObject({ savedAt: T0 - 5 * MIN, offline: false });
    await h.unmount();

    server["/api/ambient"] = good();
    const live = await mountHook(() => useAmbient(args));
    await page.wait();
    expect(live.current.savedAt).toBeNull();
    server["/api/ambient"] = () => new Response("down", { status: 503 });
    await page.wait(3 * MIN + 1_000);
    expect(asked.length).toBeGreaterThanOrEqual(3);
    expect(live.current.savedAt).toBeNull();
  });

  it("a first answer slower than four seconds: the saved copy meanwhile, then the live one", async () => {
    open();
    setOfflineUser("user_a");
    await savePlace("user_a", ERDENET, "en", snapshot(), T0 - 5 * MIN);
    server["/api/ambient"] = () => new Promise((resolve) => setTimeout(() => resolve(Response.json(snapshot({ place: "Fresh" }))), 9_000));
    const h = await mountHook(() => useAmbient(args));
    await page.wait(3_900);
    expect(h.current.data).toBeNull();
    await page.wait(200);
    expect(h.current).toMatchObject({ savedAt: T0 - 5 * MIN, offline: false });
    await page.wait(5_000);
    expect(h.current).toMatchObject({ savedAt: null, offline: false });
    expect(h.current.data?.place).toBe("Fresh");
  });

  it("signed out (401): no saved data comes up, and a saved copy already on screen is taken down", async () => {
    open();
    setOfflineUser("user_a");
    await savePlace("user_a", ERDENET, "en", snapshot(), T0 - 5 * MIN);
    server["/api/ambient"] = () => new Response(null, { status: 401 });
    const h = await mountHook(() => useAmbient(args));
    await page.wait();
    expect(h.current.data).toBeNull();
    await h.unmount();

    server["/api/ambient"] = () => new Promise((resolve) => setTimeout(() => resolve(new Response(null, { status: 401 })), 9_000));
    const slow = await mountHook(() => useAmbient(args));
    await page.wait(4_100);
    expect(slow.current.savedAt).toBe(T0 - 5 * MIN);
    await page.wait(5_000);
    expect(slow.current).toMatchObject({ data: null, savedAt: null });
  });

  it("gives every request a time limit, so a dead connection cannot hold the dashboard for good", async () => {
    open();
    const init: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, i: RequestInit) => (init.push(i), Response.json(snapshot()))));
    await mountHook(() => useAmbient(args));
    await page.wait();
    expect(init[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("stops asking and listening when it is switched off", async () => {
    open();
    server["/api/ambient"] = good();
    const h = await mountHook(() => useAmbient(args));
    await page.wait();
    await h.unmount();
    const n = asked.length;
    await page.online(false);
    await page.online(true);
    await page.wait(10 * MIN);
    expect(asked).toHaveLength(n);
  });
});

describe("a live feed with no answer (bus positions, parking, fuel)", () => {
  const parse = (j: unknown) => (j && typeof j === "object" && typeof (j as { buses?: unknown }).buses === "number" ? (j as { buses: number }) : null);

  it("keeps its last value over a short gap, marked as failed, and drops it once it has been silent for three polls", async () => {
    open();
    server["/api/transit?live=1"] = () => Response.json({ buses: 7 });
    const h = await mountHook(() => usePoll("/api/transit?live=1", 30_000, parse));
    await page.wait();
    expect(h.current).toMatchObject({ data: { buses: 7 }, failed: false });
    // The network goes: the count stays for the moment, and the card is told the feed is not answering.
    delete server["/api/transit?live=1"];
    await page.wait(30_000);
    expect(h.current).toMatchObject({ data: { buses: 7 }, failed: true });
    await page.wait(60_000);
    expect(h.current).toMatchObject({ data: { buses: 7 }, failed: true });
    // Two minutes of silence: seven buses is no longer something the screen may say.
    await page.wait(60_000);
    expect(h.current).toMatchObject({ data: null, at: null, failed: true });
    // The feed answers again: the new count, as live.
    server["/api/transit?live=1"] = () => Response.json({ buses: 5 });
    await page.wait(30_000);
    expect(h.current).toMatchObject({ data: { buses: 5 }, failed: false });
  });

  it("asks nothing while the page is hidden, and drops a stale value on coming back to a dead network", async () => {
    open();
    server["/api/transit?live=1"] = () => Response.json({ buses: 7 });
    const h = await mountHook(() => usePoll("/api/transit?live=1", 30_000, parse));
    await page.wait();
    page.doc.visibilityState = "hidden";
    const n = asked.length;
    await page.wait(10 * MIN);
    expect(asked).toHaveLength(n);
    delete server["/api/transit?live=1"];
    page.doc.visibilityState = "visible";
    await act(async () => void page.doc.dispatchEvent(new Event("visibilitychange")));
    await page.wait();
    expect(h.current).toMatchObject({ data: null, failed: true });
  });
});

describe("a due reminder's sound", () => {
  /** A browser's sound: asleep until started; `locked` = it will not start outside a touch (Safari on a phone). */
  function sound({ locked = false } = {}) {
    const log: string[] = [];
    let inTouch = false;
    class Ctx {
      state = "suspended";
      currentTime = 0;
      destination = {};
      unlocked = !locked;
      resume() {
        if (inTouch) this.unlocked = true;
        if (!this.unlocked) return new Promise<void>(() => undefined);
        this.state = "running";
        log.push("resume");
        return Promise.resolve();
      }
      suspend() {
        this.state = "suspended";
        log.push("suspend");
        return Promise.resolve();
      }
      createOscillator() {
        const osc = { frequency: { value: 0 }, connect: (n: unknown) => n, start: () => void log.push(`tone ${osc.frequency.value}`), stop: () => undefined };
        return osc;
      }
      createGain() {
        return { gain: { value: 0 }, connect: (n: unknown) => n };
      }
    }
    Object.assign(window, { AudioContext: Ctx });
    return { log, touch: (fn: () => void) => ((inTouch = true), fn(), (inTouch = false)) };
  }
  const ring = async () => {
    const r = ringReminder();
    await vi.advanceTimersByTimeAsync(600);
    return r;
  };

  it("rings with three tones made on the device, asks the network for nothing, and goes back to sleep", async () => {
    open({ online: false });
    const s = sound();
    expect(await ring()).toBe(true);
    expect(s.log).toEqual(["resume", "tone 660", "tone 880", "tone 1100"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.log.at(-1)).toBe("suspend");
    expect(asked).toEqual([]);
  });

  it("a browser that will not start sound outside a touch: the ring says it was not heard, and plays no tone", async () => {
    open({ online: false });
    const s = sound({ locked: true });
    expect(await ring()).toBe(false);
    expect(s.log).toEqual([]);
  });

  it("after one touch while a reminder is waiting, the same browser rings from a timer", async () => {
    open({ online: false });
    const s = sound({ locked: true });
    s.touch(primeReminderSound);
    await vi.advanceTimersByTimeAsync(0);
    // Started inside the touch and put straight back to sleep: nothing is heard, nothing stays open.
    expect(s.log).toEqual(["resume", "suspend"]);
    expect(await ring()).toBe(true);
    expect(s.log.filter((x) => x.startsWith("tone"))).toHaveLength(3);
  });

  it("the device hook arms the bell on the next touch only while a reminder is waiting", async () => {
    open();
    auth.userId = "user_a";
    server["/api/sync"] = () => new Response(null, { status: 204 });
    const s = sound({ locked: true });
    const h = await mountHook(() => useDevice());
    await page.wait();
    const tap = async () => {
      await act(async () => s.touch(() => void page.win.dispatchEvent(new Event("pointerdown"))));
      await page.wait();
    };
    await tap();
    expect(s.log).toEqual([]);
    await act(async () => h.current.update((d) => ({ ...d, reminders: [{ id: "r1", text: "Take the pills", at: iso(T0 + 60 * MIN), repeatDaily: false }] })));
    await tap();
    expect(s.log).toEqual(["resume", "suspend"]);
    // One touch is enough: the next ones start nothing.
    await tap();
    expect(s.log).toEqual(["resume", "suspend"]);
  });

  it("no sound on the device: false, and nothing throws", async () => {
    open();
    expect(await ring()).toBe(false);
  });
});
