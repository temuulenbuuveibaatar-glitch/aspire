// public/sw.js run against a fake worker scope. Kept on the device: hashed build files, the static
// offline page and one copy of the app page ("/"). "/" is also the public opening page, which is
// never kept: the worker keeps a page only after the app itself said a signed-in person has it on
// screen. The network is asked first, so a new deploy is never stuck behind the kept page. Never
// kept: API answers, sign-in pages, other pages, anything from another origin. Signing out deletes
// the kept page. A push shows only the message's text.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const SRC = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");
const ORIGIN = "https://aspire-mn.vercel.app";
const SHELL = "aspire-shell-v3";

type Net = "up" | "down" | "hang";
const html = (body: string, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

function boot(net: Net = "up", { clientIds = true }: { clientIds?: boolean } = {}) {
  const state: { net: Net; page: () => Response | Promise<Response> } = { net, page: () => html("net") };
  const handlers: Record<string, (e: unknown) => void> = {};
  const stores = new Map<string, Map<string, Response>>();
  const open = async (name: string) => {
    const m = stores.get(name) ?? new Map<string, Response>();
    stores.set(name, m);
    const key = (r: Request | string) => (typeof r === "string" ? new URL(r, ORIGIN).href : r.url);
    return {
      match: async (r: Request | string) => m.get(key(r))?.clone(),
      put: async (r: Request | string, res: Response) => void m.set(key(r), res),
      add: async (r: Request | string) => void m.set(key(r), new Response("offline page")),
      keys: async () => [...m.keys()].map((u) => new Request(u)),
      delete: async (r: Request | string) => m.delete(key(r)),
    };
  };
  const caches = {
    open,
    keys: async () => [...stores.keys()],
    delete: async (n: string) => stores.delete(n),
    match: async (r: string, o: { cacheName: string }) => (await open(o.cacheName)).match(r),
  };
  const shown: { title: string; opts: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (t: string, h: (e: unknown) => void) => (handlers[t] = h),
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined, matchAll: async () => [], openWindow: async (u: string) => void opened.push(u) },
    registration: { showNotification: async (title: string, opts: Record<string, unknown>) => void shown.push({ title, opts }) },
  };
  const fetch = vi.fn<(req: Request) => Promise<Response>>(async () => {
    if (state.net === "down") throw new TypeError("offline");
    if (state.net === "hang") return new Promise<Response>(() => undefined);
    return state.page();
  });
  // Responses built here have type "default"; the worker keeps only same-origin "basic" ones.
  const basic = async (req: Request) => Object.defineProperty(await fetch(req), "type", { value: "basic" });
  // In a worker, new Request("/offline.html") resolves against the origin; Node needs it spelled out.
  const WorkerRequest = class extends Request {
    constructor(u: RequestInfo | URL, init?: RequestInit) {
      super(typeof u === "string" ? new URL(u, ORIGIN) : u, init);
    }
  };
  new Function("self", "caches", "fetch", "Request", "Response", SRC)(self, caches, basic, WorkerRequest, Response);
  const waits: Promise<unknown>[] = [];
  const fire = async (type: string, e: Record<string, unknown>) => {
    let p: Promise<unknown> | undefined;
    let responded: Promise<Response> | undefined;
    handlers[type]({
      ...e,
      waitUntil: (x: Promise<unknown>) => {
        p = x;
        waits.push(x);
      },
      respondWith: (x: Promise<Response>) => (responded = x),
    });
    await p;
    return responded;
  };
  const get = (path: string, mode: RequestMode | "navigate" = "cors", method = "GET", client = "") => {
    const r = new Request(new URL(path, ORIGIN), { method });
    Object.defineProperty(r, "mode", { value: mode });
    return fire("fetch", { request: r, resultingClientId: clientIds ? client : "" });
  };
  /** A page load by the tab `client`, and everything the worker went on doing after it answered. */
  const page = async (path: string, client = "tab-1") => {
    const res = await get(path, "navigate", "GET", client);
    const text = res ? await res.text() : undefined;
    if (state.net !== "hang") await Promise.all(waits.splice(0));
    return text;
  };
  /** The app in the tab `client` says a signed-in person has it on screen (`serverMade`: its own HTML was the app). */
  const signedIn = (client = "tab-1", serverMade = true) => fire("message", { data: { type: "aspire:signed-in", page: serverMade }, source: { id: client } });
  const signedOut = () => fire("message", { data: { type: "aspire:signed-out" }, source: { id: "tab-1" } });
  /** What opens with no network. */
  const offline = async () => {
    const was = state.net;
    state.net = "down";
    const text = await page("/", "tab-offline");
    state.net = was;
    return text;
  };
  const cached = () => [...stores.values()].flatMap((m) => [...m.keys()]).sort();
  return { fire, get, page, signedIn, signedOut, offline, cached, stores, shown, opened, fetch, state };
}

afterEach(() => vi.useRealTimers());

describe("service worker", () => {
  it("keeps hashed build files and the offline page; never API answers, sign-in or other pages, and no page from a load alone", async () => {
    const w = boot();
    await w.fire("install", {});
    expect(await (await w.get("/_next/static/chunks/a1b2.js"))!.text()).toBe("net");
    expect(await w.get("/api/ask")).toBeUndefined();
    expect(await w.get("/api/ambient")).toBeUndefined();
    expect(await w.get("/api/sync")).toBeUndefined();
    expect(await w.get("/api/push", "cors", "POST")).toBeUndefined();
    expect(await w.get("https://clerk.aspire-mn.vercel.app/v1/client")).toBeUndefined();
    expect(await w.get("https://clerk.aspire-mn.vercel.app/", "navigate")).toBeUndefined();
    expect(await w.page("/")).toBe("net");
    expect(await w.page("/login")).toBe("net");
    expect(await w.page("/login/sso-callback")).toBe("net");
    expect(await w.page("/privacy")).toBe("net");
    expect(w.cached()).toEqual([`${ORIGIN}/_next/static/chunks/a1b2.js`, `${ORIGIN}/offline.html`]);
  });

  it("the public opening page is never kept and never shown from the cache: its weather would be old with nothing saying so", async () => {
    const w = boot();
    await w.fire("install", {});
    w.state.page = () => html("opening page, -12 degrees in Erdenet now");
    for (let i = 0; i < 3; i++) expect(await w.page("/", `visitor-${i}`)).toContain("opening page");
    expect(w.cached()).toEqual([`${ORIGIN}/offline.html`]);
    expect(await w.offline()).toBe("offline page");
    // A slow network gets the network's answer, however late: there is no kept page to fall back on.
    vi.useFakeTimers();
    let answer: (r: Response) => void = () => undefined;
    w.state.page = () => new Promise<Response>((resolve) => (answer = resolve));
    const res = w.get("/", "navigate");
    await vi.advanceTimersByTimeAsync(10_000);
    answer(html("opening page, late"));
    expect(await (await res)!.text()).toBe("opening page, late");
  });

  it("first signed-in visit: the app says so, the worker fetches the page with the session and keeps it; offline the app opens", async () => {
    const w = boot();
    await w.fire("install", {});
    w.state.page = () => html("the app, build 1");
    await w.page("/");
    w.fetch.mockClear();
    await w.signedIn();
    expect(w.fetch).toHaveBeenCalledTimes(1);
    const req = w.fetch.mock.calls[0][0];
    expect(new URL(req.url).pathname).toBe("/");
    expect(req.credentials).toBe("same-origin");
    expect(req.headers.get("accept")).toBe("text/html");
    expect(await w.offline()).toBe("the app, build 1");
    w.state.net = "down";
    expect(await w.page("/?source=pwa")).toBe("the app, build 1");
    expect(await w.page("/login")).toBe("offline page");
    expect(await w.page("/privacy")).toBe("offline page");
    // A second message while a page is kept asks for nothing.
    w.state.net = "up";
    w.fetch.mockClear();
    await w.signedIn();
    await w.signedIn("tab-2", false);
    expect(w.fetch).not.toHaveBeenCalled();
  });

  it("the first kept page brings its build files with it: they were loaded before the worker was in charge", async () => {
    const w = boot();
    await w.fire("install", {});
    await w.get("/_next/static/chunks/main.js");
    const appHtml = '<html><head><link rel="stylesheet" href="/_next/static/css/app.css"><script src="/_next/static/chunks/main.js" async></script></head><body><script src="/_next/static/chunks/app.js?dpl=7" async></script><script>self.__next_f.push([1,"\\"/_next/static/chunks/lazy.js\\""])</script><img src="/_next/image?url=x"></body></html>';
    w.fetch.mockClear();
    w.fetch.mockImplementation(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/") return html(appHtml);
      if (path.endsWith("lazy.js")) throw new TypeError("failed");
      return new Response(`file ${path}`);
    });
    await w.signedIn();
    expect(w.cached()).toEqual([
      `${ORIGIN}/`,
      `${ORIGIN}/_next/static/chunks/app.js?dpl=7`,
      `${ORIGIN}/_next/static/chunks/main.js`,
      `${ORIGIN}/_next/static/css/app.css`,
      `${ORIGIN}/offline.html`,
    ]);
    // The file that was already kept is not fetched again, and the one that failed broke nothing.
    expect(w.fetch.mock.calls.map(([r]) => new URL(r.url).pathname).sort()).toEqual(["/", "/_next/static/chunks/app.js", "/_next/static/chunks/lazy.js", "/_next/static/css/app.css"]);
    // With no network the page's script now comes from the cache.
    w.fetch.mockImplementation(async () => {
      throw new TypeError("offline");
    });
    expect(await (await w.get("/_next/static/css/app.css"))!.text()).toBe("file /_next/static/css/app.css");
  });

  it("the app reached without a page load (signing in from the opening page) gets a kept page too", async () => {
    const w = boot();
    w.state.page = () => html("opening page");
    await w.page("/", "tab-1");
    w.state.page = () => html("the app");
    await w.signedIn("tab-1", false);
    expect(await w.offline()).toBe("the app");
  });

  it("the worker's own fetch never keeps a redirect, an error or something that is not a page", async () => {
    for (const answer of [() => Object.defineProperty(html("sign in"), "redirected", { value: true }), () => html("server error", 500), () => new Response("{}", { headers: { "Content-Type": "application/json" } })]) {
      const w = boot();
      w.state.page = answer;
      await w.signedIn();
      expect(w.cached()).toEqual([]);
    }
    const w = boot("down");
    await w.signedIn();
    expect(w.cached()).toEqual([]);
  });

  it("two tabs saying so at the same moment make one fetch", async () => {
    const w = boot();
    await Promise.all([w.signedIn("tab-1"), w.signedIn("tab-2")]);
    expect(w.fetch).toHaveBeenCalledTimes(1);
    expect(w.cached()).toEqual([`${ORIGIN}/`]);
  });

  it("a new deploy is never stuck behind the kept page: the network answers first, and the kept page is renewed when the app confirms it", async () => {
    const w = boot();
    w.state.page = () => html("build 1");
    await w.signedIn();
    w.state.page = () => html("build 2");
    expect(await w.page("/")).toBe("build 2");
    // Until the page says it was the app, the kept page stays what it was.
    expect(await w.offline()).toBe("build 1");
    await w.signedIn("tab-1");
    expect(await w.offline()).toBe("build 2");
    // Nothing is left set aside.
    expect(w.cached()).toEqual([`${ORIGIN}/`]);
  });

  it("an opening page answered to a device with a kept app page (the session ran out) never replaces it", async () => {
    const w = boot();
    w.state.page = () => html("the app");
    await w.signedIn();
    w.state.page = () => html("opening page, -12 degrees now");
    expect(await w.page("/", "tab-2")).toContain("opening page");
    expect(await w.offline()).toBe("the app");
    // The person signs in from that opening page without a page load: the app is on screen, its HTML was not the app.
    await w.signedIn("tab-2", false);
    expect(await w.offline()).toBe("the app");
    // Another tab's word is not about tab-2's page either.
    await w.signedIn("tab-3", true);
    expect(await w.offline()).toBe("the app");
    expect(await w.stores.get(SHELL)!.get(`${ORIGIN}/`)!.clone().text()).toBe("the app");
  });

  it("holds at most one answer aside, however often the page is loaded", async () => {
    const w = boot();
    w.state.page = () => html("the app");
    await w.signedIn();
    w.state.page = () => html("opening page");
    for (let i = 0; i < 5; i++) await w.page("/", `tab-${i}`);
    expect(w.cached().filter((u) => u.includes("/__aspire/aside/"))).toHaveLength(1);
  });

  it("a browser that names no client for a page load still renews the kept page", async () => {
    const w = boot("up", { clientIds: false });
    w.state.page = () => html("build 1");
    await w.signedIn();
    w.state.page = () => html("build 2");
    await w.page("/");
    await w.signedIn("some-client", false);
    expect(await w.offline()).toBe("build 1");
    await w.signedIn("some-client", true);
    expect(await w.offline()).toBe("build 2");
  });

  it("offline with nothing kept: the static offline page", async () => {
    const w = boot("down");
    await w.fire("install", {});
    expect(await w.page("/")).toBe("offline page");
  });

  it("a network that does not answer in 4 seconds gets the kept page", async () => {
    const w = boot();
    w.state.page = () => html("build 1");
    await w.signedIn();
    vi.useFakeTimers();
    w.state.net = "hang";
    const res = w.get("/", "navigate");
    await vi.advanceTimersByTimeAsync(3_900);
    let done = false;
    void res.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await (await res)!.text()).toBe("build 1");
  });

  it("an answer that comes after the kept page was shown still renews it", async () => {
    const w = boot();
    w.state.page = () => html("build 1");
    await w.signedIn();
    vi.useFakeTimers();
    let answer: (r: Response) => void = () => undefined;
    w.state.page = () => new Promise<Response>((resolve) => (answer = resolve));
    const res = w.get("/", "navigate", "GET", "tab-1");
    await vi.advanceTimersByTimeAsync(4_100);
    expect(await (await res)!.text()).toBe("build 1");
    answer(html("build 2"));
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    await w.signedIn("tab-1");
    expect(await w.offline()).toBe("build 2");
  });

  it("a failing server gets the kept page, and its error page is never kept", async () => {
    const w = boot();
    w.state.page = () => html("build 1");
    await w.signedIn();
    w.state.page = () => html("server error", 500);
    expect(await w.page("/")).toBe("build 1");
    await w.signedIn();
    expect(await w.offline()).toBe("build 1");
  });

  it("never sets aside a redirect, a page that is not HTML or a language preview of the opening page", async () => {
    const w = boot();
    w.state.page = () => html("build 1");
    await w.signedIn();
    w.state.page = () => Object.defineProperty(html("sign in"), "redirected", { value: true });
    expect(await w.page("/")).toBe("sign in");
    w.state.page = () => new Response("{}", { headers: { "Content-Type": "application/json" } });
    await w.page("/");
    w.state.page = () => html("Startseite");
    expect(await w.page("/?lang=de")).toBe("Startseite");
    expect(w.cached()).toEqual([`${ORIGIN}/`]);
    await w.signedIn();
    expect(await w.offline()).toBe("build 1");
  });

  it("signing out deletes the kept page and what was set aside, and nothing else", async () => {
    const w = boot();
    await w.fire("install", {});
    await w.get("/_next/static/chunks/a1b2.js");
    await w.signedIn();
    await w.page("/");
    await w.fire("message", { data: { type: "something-else" } });
    await w.fire("message", { data: null });
    expect(w.cached()).toContain(`${ORIGIN}/`);
    expect(w.cached().some((u) => u.includes("/__aspire/aside/"))).toBe(true);
    await w.signedOut();
    expect(w.cached()).toEqual([`${ORIGIN}/_next/static/chunks/a1b2.js`, `${ORIGIN}/offline.html`]);
    expect(await w.offline()).toBe("offline page");
    // The next visitor's opening page is not kept.
    await w.page("/");
    expect(w.cached()).toEqual([`${ORIGIN}/_next/static/chunks/a1b2.js`, `${ORIGIN}/offline.html`]);
  });

  it("activate drops older Aspire caches, the earlier page cache included, and keeps this version's", async () => {
    const w = boot();
    w.stores.set("aspire-static-v0", new Map());
    w.stores.set("aspire-static-v1", new Map());
    w.stores.set("aspire-shell-v1", new Map());
    w.stores.set("aspire-shell-v2", new Map([[`${ORIGIN}/`, html("an opening page kept by an earlier build")]]));
    w.stores.set(SHELL, new Map());
    w.stores.set("other-app", new Map());
    await w.fire("activate", {});
    expect([...w.stores.keys()]).toEqual([SHELL, "other-app"]);
  });

  it("push shows only the message's title, body and tag (clamped); a click opens the app root", async () => {
    const w = boot();
    await w.fire("push", { data: { json: () => ({ title: "Aspire", body: "Reminder: pills".padEnd(900, "."), tag: "r-1", url: "https://evil.example" }) } });
    expect(w.shown[0].title).toBe("Aspire");
    expect((w.shown[0].opts.body as string).length).toBe(500);
    expect(w.shown[0].opts).not.toHaveProperty("data");
    await w.fire("push", { data: { json: () => { throw new Error("bad"); } } });
    expect(w.shown[1]).toMatchObject({ title: "Aspire", opts: { body: "", tag: "aspire" } });
    await w.fire("notificationclick", { notification: { close: () => undefined } });
    expect(w.opened).toEqual(["/"]);
  });
});
