// Cloud copy of a person's state, kept only while they have at least one linked bot (linking is
// the consent) or chose "keep my memory on all my devices" (the stored `cloudSync` flag is the
// consent). Server only: every query goes through the service-role client. The cloud copy
// never holds device-only secrets (Gmail refresh token, webhook URLs).
import { supabaseAdmin } from "@/lib/supabase/server";
import { applyActions, type CloudSync, emptyState, mergeState, nextDaily, parseState, stripLocalOnly, type UserState } from "@/lib/state";
import type { ClientAction } from "@/lib/tools/types";

type Db = ReturnType<typeof supabaseAdmin>;

/** True when the database is configured (linking, sync and cloud reminders are available). */
export function supabaseConfigured(): boolean {
  return Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

function fail(what: string, error: { code?: string; message?: string } | null): never {
  // Database messages can echo values; log only the code.
  throw new Error(`cloud ${what} failed (${error?.code ?? "unknown"})`);
}

/** bot_reminders.id is global, so each row id is namespaced by its owner. */
export const reminderRowId = (userId: string, reminderId: string) => `${userId}:${reminderId}`;

export async function loadCloudState(userId: string, db: Db = supabaseAdmin()): Promise<UserState | null> {
  const { data, error } = await db.from("user_state").select("state").eq("user_id", userId).maybeSingle();
  if (error) fail("load", error);
  return data ? parseState((data as { state: unknown }).state) : null;
}

interface ReminderRow {
  id: string;
  text: string;
  at: string;
  repeat_daily: boolean;
}

/** A new or changed reminder this late was already rung by the phone: never queued (it would only be retried for an hour). */
const LATE_MS = 5 * 60_000;

/**
 * Make `bot_reminders` match the live reminders in the state (one row per reminder, never duplicated).
 * A new or changed row that is already late is not queued: a daily one moves to its next time.
 */
async function syncBotReminders(db: Db, userId: string, state: UserState, now: Date): Promise<void> {
  const { data, error } = await db.from("bot_reminders").select("id, text, at, repeat_daily").eq("user_id", userId);
  if (error) fail("reminders read", error);
  const rows = (data ?? []) as ReminderRow[];
  const live = new Map(state.reminders.filter((r) => !r.deleted).map((r) => [reminderRowId(userId, r.id), r]));

  const stale = rows.filter((r) => !live.has(r.id)).map((r) => r.id);
  if (stale.length) {
    const { error: e } = await db.from("bot_reminders").delete().eq("user_id", userId).in("id", stale);
    if (e) fail("reminders delete", e);
  }
  const late = now.getTime() - LATE_MS;
  const changed = [...live.entries()]
    .filter(([id, r]) => {
      const row = rows.find((x) => x.id === id);
      return !row || row.text !== r.text || row.repeat_daily !== r.repeatDaily || Date.parse(row.at) !== Date.parse(r.at);
    })
    .map(([id, r]) => ({ id, user_id: userId, text: r.text, at: r.repeatDaily && Date.parse(r.at) < late ? nextDaily(r.at, now) : r.at, repeat_daily: r.repeatDaily, sent_at: null }))
    .filter((row) => Date.parse(row.at) >= late);
  if (changed.length) {
    const { error: e } = await db.from("bot_reminders").upsert(changed, { onConflict: "id" });
    if (e) fail("reminders write", e);
  }
}

/**
 * Merge `state` into the stored copy (never a whole-document overwrite), strip device-only
 * secrets, write it, and bring `bot_reminders` in line. Returns the merged copy.
 * `queue` false leaves `bot_reminders` alone: a person with no linked chat and no notifications has
 * nowhere for the server to deliver, and a reminder queued for them would only be marked as fired
 * an hour late, which would then silence it on their phone.
 */
export async function saveCloudState(userId: string, state: UserState, now = new Date(), db: Db = supabaseAdmin(), queue = true): Promise<UserState> {
  const stored = await loadCloudState(userId, db);
  const merged = stripLocalOnly(mergeState(stored ?? emptyState(), stripLocalOnly(state), now));
  const { error } = await db
    .from("user_state")
    .upsert({ user_id: userId, state: merged, updated_at: now.toISOString() }, { onConflict: "user_id" });
  if (error) fail("save", error);
  if (queue) await syncBotReminders(db, userId, merged, now);
  return merged;
}

/**
 * The sync choice as the stored row has it. Only the switch turns it on (PUT /api/sync with
 * `cloudSync: true`); a copy pushed by a device never does, so a phone that was offline when sync
 * was turned off cannot turn it back on by pushing its old state. A pushed copy can turn it off
 * (pushedOff below).
 */
export function storedSync(stored: UserState | null): CloudSync | undefined {
  return stored?.cloudSync;
}

/** `state` with the sync choice replaced by the stored one, so merging it cannot change the choice. */
export function withStoredSync(state: UserState, stored: UserState | null): UserState {
  const { cloudSync: _theirs, ...rest } = state;
  void _theirs;
  const ours = storedSync(stored);
  return ours ? { ...rest, cloudSync: ours } : rest;
}

/**
 * True when a pushed copy says the person turned sync off after the stored copy turned it on. Off is
 * the one direction a plain push may decide: honouring it can only remove a copy, never create one.
 */
export function pushedOff(state: UserState, stored: UserState | null, now = new Date()): boolean {
  const ours = storedSync(stored);
  const theirs = state.cloudSync;
  if (!ours?.on || !theirs || theirs.on) return false;
  const when = Date.parse(theirs.updatedAt);
  // A stamp from the future comes from a device whose clock is set wrong. It would beat every "on"
  // chosen after it and delete the copy again and again, so it decides nothing.
  return when > Date.parse(ours.updatedAt) && when <= now.getTime() + CLOCK_SLACK_MS;
}

/** How far ahead of the server a device's clock may run and still be believed. */
const CLOCK_SLACK_MS = 5 * 60_000;

/**
 * Turn "keep my memory on all my devices" off. With `keep` "none" the stored copy and its queued
 * reminders are deleted. With "reminders" (notifications are on) only the reminders stay, which is
 * all the push sender reads. With "all" (a bot is linked, which is its own consent) the copy stays
 * and only the flag is cleared.
 */
export async function endCloudSync(userId: string, keep: "none" | "reminders" | "all", now = new Date(), db: Db = supabaseAdmin()): Promise<void> {
  if (keep === "none") {
    for (const table of ["user_state", "bot_reminders"]) {
      const { error } = await db.from(table).delete().eq("user_id", userId);
      if (error) fail(`delete ${table}`, error);
    }
    return;
  }
  const stored = await loadCloudState(userId, db);
  if (!stored) return;
  const off: CloudSync = { on: false, updatedAt: now.toISOString() };
  // Written whole, not merged: merging would keep the very memory the person asked to remove.
  const next: UserState = keep === "all" ? { ...stored, cloudSync: off } : { ...emptyState(), reminders: stored.reminders, cloudSync: off };
  const { error } = await db.from("user_state").upsert({ user_id: userId, state: next, updated_at: now.toISOString() }, { onConflict: "user_id" });
  if (error) fail("save", error);
}

/** Apply assistant actions (remember, forget, routine, lesson, reminder and the like) to the cloud copy. */
export async function applyCloudActions(
  userId: string,
  state: UserState,
  actions: ClientAction[],
  now = new Date(),
  db: Db = supabaseAdmin(),
): Promise<UserState> {
  const next = applyActions(state, actions, now);
  return next === state ? state : saveCloudState(userId, next, now, db);
}

/**
 * Mirror a delivered reminder into the cloud state so every device stops showing it as pending:
 * a one-off becomes a tombstone, a daily one moves to `nextAt`.
 */
export async function markReminderFired(
  userId: string,
  reminderId: string,
  nextAt: string | null,
  now = new Date(),
  db: Db = supabaseAdmin(),
): Promise<void> {
  const state = await loadCloudState(userId, db);
  if (!state?.reminders.some((r) => r.id === reminderId && !r.deleted)) return;
  const when = now.toISOString();
  const reminders = state.reminders.map((r) =>
    r.id !== reminderId ? r : nextAt ? { ...r, at: nextAt, updatedAt: when } : { ...r, deleted: true, updatedAt: when },
  );
  await saveCloudState(userId, { ...state, reminders }, now, db);
}

/**
 * Everything the cloud holds for a person: paired computers (jobs, codes, devices), state, secrets,
 * reminders, links and pending codes. Jobs go before devices (the FK cascades anyway).
 * Needs supabase/migrations/20261121100000_desktop.sql applied (else 42P01 on the desktop tables).
 */
export async function deleteCloudData(userId: string, db: Db = supabaseAdmin()): Promise<void> {
  for (const table of ["desktop_jobs", "desktop_codes", "desktop_devices", "user_state", "secrets", "bot_reminders", "bot_links", "link_codes", "push_subscriptions"]) {
    const { error } = await db.from(table).delete().eq("user_id", userId);
    // Push is optional: before its migration is applied the table is missing, and that is not a failure.
    if (error && !(table === "push_subscriptions" && (error.code === "42P01" || error.code === "PGRST205"))) fail(`delete ${table}`, error);
  }
}
