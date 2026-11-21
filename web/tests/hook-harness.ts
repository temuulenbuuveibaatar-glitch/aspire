// Runs a React hook with its effects in the test runner, which has no browser. React only needs a
// little of a page to mount a component that draws nothing: a window, a document and a container
// that take event listeners. The hook under test sees the same window and document, so a test can
// send it "online", "offline" and "visibilitychange" and switch the network off and on.
import { act, createElement } from "react";
import { vi } from "vitest";

export interface FakePage {
  win: EventTarget;
  doc: EventTarget & { visibilityState: string };
  /** What navigator.onLine says. Changing it sends the browser's own event. */
  online(on: boolean): Promise<void>;
  /** Lets `ms` of the fake clock pass, with every timer, promise and render that follows from it. */
  wait(ms?: number): Promise<void>;
  storage: Map<string, string>;
  /** Everything the page said to its service worker. */
  posted: unknown[];
}

/** Puts a page in place of the missing browser. Call vi.useFakeTimers() first; vi.unstubAllGlobals() takes it away. */
export function fakePage({ online = true, worker = true }: { online?: boolean; worker?: boolean } = {}): FakePage {
  const storage = new Map<string, string>();
  const posted: unknown[] = [];
  const nav = {
    onLine: online,
    userAgent: "test",
    maxTouchPoints: 0,
    ...(worker && { serviceWorker: { controller: { postMessage: (m: unknown) => void posted.push(m) } } }),
  };
  const doc = Object.assign(new EventTarget(), { nodeType: 9, nodeName: "#document", visibilityState: "visible", activeElement: null, body: null, documentElement: { dataset: {} } });
  const win = Object.assign(new EventTarget(), {
    document: doc,
    navigator: nav,
    HTMLIFrameElement: class {},
    // Looked up at call time, so the test's fake clock is the one that runs them.
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  Object.assign(doc, { defaultView: win });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", nav);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const wait = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  return {
    win,
    doc,
    storage,
    posted,
    wait,
    online: async (on) => {
      nav.onLine = on;
      await act(async () => void win.dispatchEvent(new Event(on ? "online" : "offline")));
      await wait();
    },
  };
}

export interface Mounted<T> {
  /** What the hook returned on its last render. */
  readonly current: T;
  /** Renders again (after a test changed what the hook reads). */
  rerender(): Promise<void>;
  unmount(): Promise<void>;
}

/**
 * Mounts a component that only calls `useHook`, with effects, state and cleanup as in a browser.
 * `serverHtml`: React takes over HTML the server made (a page load) instead of drawing the
 * component itself (a link inside the app). The component draws nothing, so that HTML is empty.
 */
export async function mountHook<T>(useHook: () => T, { serverHtml = false }: { serverHtml?: boolean } = {}): Promise<Mounted<T>> {
  // Loaded after the page is in place: React looks for a window when it is first read.
  const { createRoot, hydrateRoot } = await import("react-dom/client");
  let value: T | undefined;
  function Probe() {
    value = useHook();
    return null;
  }
  const container = Object.assign(new EventTarget(), { nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document, firstChild: null });
  let root: ReturnType<typeof createRoot> | undefined;
  await act(async () => {
    if (serverHtml) root = hydrateRoot(container as unknown as Element, createElement(Probe));
    else (root = createRoot(container as unknown as Element)).render(createElement(Probe));
  });
  return {
    get current() {
      return value as T;
    },
    rerender: () => act(async () => root?.render(createElement(Probe))),
    unmount: () => act(async () => root?.unmount()),
  };
}
