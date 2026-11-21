// The page inside Aspire Desktop (Tauri, withGlobalTauri): window.__TAURI__.core.invoke reaches the
// native commands. desktop_open_url and desktop_open_app each show a native Allow/Deny dialog and
// resolve { ok, message }; desktop_capabilities resolves { version, commands }; brain_status and
// brain_chat reach the desktop's own brain (at the end of this file). In a normal browser there is
// no bridge and every call resolves { ok: false } at once, so callers keep their link buttons.
// The checks here are a first filter only: the native dialog (and the desktop's own checks) decide.
import { checkAppAction } from "@/lib/app-links";
import type { OpenAppAction } from "@/lib/tools/types";
import { httpsUrl } from "@/lib/utils";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
export interface BridgeResult {
  ok: boolean;
  message: string;
}

/** Same rule as the server's desktop jobs: a plain app name, no paths or arguments. */
const APP_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._+&'-]{0,79}$/u;
const DESK = new Set(["windows", "mac", "linux"]);

function invoker(): Invoke | null {
  if (typeof window === "undefined") return null;
  const inv = (window as { __TAURI__?: { core?: { invoke?: unknown } } }).__TAURI__?.core?.invoke;
  return typeof inv === "function" ? (inv as Invoke) : null;
}

/** True inside Aspire Desktop (the native bridge is present). */
export const inDesktopApp = (): boolean => invoker() !== null;

async function call(cmd: string, args: Record<string, unknown>): Promise<BridgeResult> {
  const inv = invoker();
  if (!inv) return { ok: false, message: "not_desktop" };
  try {
    const r = (await inv(cmd, args)) as Partial<BridgeResult> | null;
    return { ok: r?.ok === true, message: typeof r?.message === "string" ? r.message.slice(0, 300) : "" };
  } catch (e) {
    return { ok: false, message: String(e).slice(0, 300) };
  }
}

/** Opens an https URL in the person's browser after they allow it in the native dialog. */
export function desktopOpenUrl(url: string): Promise<BridgeResult> {
  const u = httpsUrl(url);
  return u && u.length <= 2048 ? call("desktop_open_url", { url: u }) : Promise.resolve({ ok: false, message: "bad_url" });
}

/** Opens an installed app by name after they allow it in the native dialog. */
export function desktopOpenApp(name: string): Promise<BridgeResult> {
  const n = String(name ?? "").trim();
  // No word may look like a command-line switch ("calc --evil").
  return APP_RE.test(n) && !/\s-/.test(n) ? call("desktop_open_app", { name: n }) : Promise.resolve({ ok: false, message: "bad_name" });
}

/** What this desktop build can do; null outside it or on a malformed answer. */
export async function desktopCapabilities(): Promise<{ version: string; commands: string[] } | null> {
  const inv = invoker();
  if (!inv) return null;
  try {
    const r = (await inv("desktop_capabilities")) as { version?: unknown; commands?: unknown } | null;
    if (!r || typeof r.version !== "string" || !Array.isArray(r.commands)) return null;
    return { version: r.version.slice(0, 40), commands: r.commands.filter((c): c is string => typeof c === "string").slice(0, 50) };
  } catch {
    return null;
  }
}

/**
 * An open_app card's action on the desktop: a link with a target (a search, an address) or a web-only
 * app opens its checked https link; a desktop app opens by its catalog name. Null = nothing to open.
 */
export function desktopOpenAction(action: OpenAppAction): Promise<BridgeResult> | null {
  const ok = checkAppAction(action);
  if (!ok) return null;
  const native = ok.app.platforms.some((p) => DESK.has(p)) && !ok.scheme.startsWith("https:");
  if (ok.web && (ok.target || !native)) return desktopOpenUrl(ok.web);
  // A target with no web link (a number to call) is never dropped silently: the card's own link opens it.
  return native && !ok.target ? desktopOpenApp(ok.app.name) : null;
}

// ---- the desktop's own brain ----
// brain_status and brain_chat are the two other commands the page may call (capability "aspire-remote").
// brain_chat answers with whichever brain the person chose in the desktop's Settings: the local
// Qwen2.5 (no network needed) or their own Claude or OpenAI key. The desktop limits the page to
// 60,000 bytes a call, one call at a time and 20 a minute; the checks here only spare it a refusal.

export interface DesktopBrainStatus {
  /** "local" = the model on this computer; the other two need the internet and the person's own key. */
  provider: "local" | "claude" | "openai";
  /** The chosen brain can answer now (local: the model is running; a cloud one: its key is stored). */
  ready: boolean;
  model: string;
  /** The local model is downloaded, whether or not it is the chosen brain. */
  localInstalled: boolean;
}

export interface BrainMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type BrainReply = { ok: true; text: string } | { ok: false; message: string };

/** What the desktop accepts from the page in one call, counted in bytes as it counts them. */
export const BRAIN_MAX_BYTES = 60_000;
const BRAIN_MAX_MESSAGES = 200;
const BRAIN_REPLY_MAX = 8_000;
const ROLES = new Set(["system", "user", "assistant"]);

/** The length the desktop sees: UTF-8 bytes, so a Cyrillic letter counts twice. */
export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

/** Which brain the desktop would answer with; null outside it or on a malformed answer. */
export async function desktopBrainStatus(): Promise<DesktopBrainStatus | null> {
  const inv = invoker();
  if (!inv) return null;
  try {
    const r = (await inv("brain_status")) as { provider?: unknown; ready?: unknown; model?: unknown; localInstalled?: unknown } | null;
    if (!r || (r.provider !== "local" && r.provider !== "claude" && r.provider !== "openai")) return null;
    return { provider: r.provider, ready: r.ready === true, model: typeof r.model === "string" ? r.model.slice(0, 80) : "", localInstalled: r.localInstalled === true };
  } catch {
    return null;
  }
}

/** One chat turn with the desktop's chosen brain. The reply is plain text, cut to 8,000 characters. */
export async function desktopBrainChat(messages: readonly BrainMessage[]): Promise<BrainReply> {
  const inv = invoker();
  if (!inv) return { ok: false, message: "not_desktop" };
  const fine =
    Array.isArray(messages) &&
    messages.length >= 1 &&
    messages.length <= BRAIN_MAX_MESSAGES &&
    messages.every((m) => m && ROLES.has(m.role) && typeof m.content === "string") &&
    messages.reduce((n, m) => n + utf8Bytes(m.content), 0) <= BRAIN_MAX_BYTES;
  if (!fine) return { ok: false, message: "bad_messages" };
  try {
    const r = await inv("brain_chat", { messages: messages.map((m) => ({ role: m.role, content: m.content })) });
    const text = typeof r === "string" ? r.trim().slice(0, BRAIN_REPLY_MAX) : "";
    return text ? { ok: true, text } : { ok: false, message: "empty" };
  } catch (e) {
    return { ok: false, message: String(e).slice(0, 300) };
  }
}
