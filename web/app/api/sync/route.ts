// Cloud sync for people who linked a bot, turned on reminder notifications, or chose "keep my
// memory on all my devices" (each of those is the consent).
// GET -> { state: UserState | null }; PUT { state, cloudSync? } -> { state } (merged item by item
// with the stored copy, never overwritten). Both answer 409 { error: "not_linked" } without any.
// With notifications on but no bot and no sync choice, only reminders are kept: that is all the
// push sender needs.
//
// `cloudSync` in the PUT body is the settings toggle, and needs no `state` beside it. true starts
// keeping the whole state for a person with no bot; false stops it and deletes the copy. The
// choice is stored inside the user_state row itself, so there is no new table. A `cloudSync`
// inside a pushed `state` can turn sync off (a device whose toggle request was lost) but never on.
import { linkingUser, readJson, serverError } from "@/lib/bots/guard";
import { listLinks } from "@/lib/bots/links";
import { endCloudSync, loadCloudState, pushedOff, saveCloudState, storedSync, withStoredSync } from "@/lib/cloud";
import { hasPushSubscription } from "@/lib/push";
import { emptyState, parseState, type UserState } from "@/lib/state";
import { supabaseAdmin } from "@/lib/supabase/server";

/** Fits the largest state parseState keeps (lib/lists.ts MAX_TOTAL), so a full device still syncs. */
const MAX_BYTES = 1024 * 1024;
const notLinked = () => Response.json({ error: "not_linked" }, { status: 409 });
const noStore = { "Cache-Control": "no-store" };
/** How the server can reach this person with a reminder: a linked chat, a push-enabled device, or not at all. */
const reach = async (userId: string): Promise<"chat" | "push" | null> =>
  (await listLinks(userId)).length > 0 ? "chat" : (await hasPushSubscription(supabaseAdmin(), userId)) ? "push" : null;
/**
 * Reminders reach a linked chat or a push-enabled device only through the cloud copy. "all" for a
 * bot, which reads the rest too, and for a person who chose to keep their memory on all devices.
 */
const scopeFor = (how: "chat" | "push" | null, stored: UserState | null): "all" | "reminders" | null =>
  how === "chat" || storedSync(stored)?.on ? "all" : how === "push" ? "reminders" : null;

export async function GET(req: Request) {
  const user = await linkingUser(req, "sync", 60);
  if (user instanceof Response) return user;
  try {
    const stored = await loadCloudState(user.id);
    if (!scopeFor(await reach(user.id), stored)) return new Response(null, { status: 204 }); // nothing to sync: not an error
    return Response.json({ state: stored }, { headers: noStore });
  } catch (e) {
    return serverError("sync", e);
  }
}

export async function PUT(req: Request) {
  const user = await linkingUser(req, "sync", 60);
  if (user instanceof Response) return user;
  const body = await readJson<{ state?: unknown; cloudSync?: unknown }>(req, MAX_BYTES);
  const wish = typeof body?.cloudSync === "boolean" ? body.cloudSync : undefined;
  const state = parseState(body?.state);
  if (!state && wish === undefined) return Response.json({ error: "bad_state" }, { status: 400 });
  try {
    const now = new Date();
    const stored = await loadCloudState(user.id);
    const how = await reach(user.id);
    if (wish === false || (wish === undefined && pushedOff(state!, stored, now))) {
      const keep = how === "chat" ? "all" : how === "push" ? "reminders" : "none";
      await endCloudSync(user.id, keep, now);
      // A device that only pushed its state learns from the 409 that nothing syncs any more.
      if (keep === "none" && wish === undefined) return notLinked();
      return Response.json({ cloudSync: false, state: keep === "none" ? null : await loadCloudState(user.id) }, { headers: noStore });
    }
    const mine = withStoredSync(state ?? emptyState(), stored);
    if (wish === true) mine.cloudSync = { on: true, updatedAt: now.toISOString() };
    const scope = wish === true ? "all" : scopeFor(how, stored);
    if (!scope) return notLinked();
    const kept = scope === "all" ? mine : { ...emptyState(), reminders: mine.reminders };
    // Reminders are queued for delivery only when there is somewhere to deliver them.
    return Response.json({ state: await saveCloudState(user.id, kept, now, supabaseAdmin(), how !== null) }, { headers: noStore });
  } catch (e) {
    return serverError("sync", e);
  }
}
