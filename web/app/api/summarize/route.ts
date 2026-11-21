import { requireUser, signedOut } from "@/lib/auth";
import { readText } from "@/lib/body";
import { NoBrainConfigured, summarize, SUMMARY_TURN_CHARS, SUMMARY_TURNS, type Turn } from "@/lib/brain";
import { SUMMARY_MAX } from "@/lib/chat-store";
import { detectTextLanguage, isLang, type Lang } from "@/lib/lang";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";

export const maxDuration = 60;

/** The summary so far, sixteen turns of 600 characters and JSON around them, with room to spare. */
const MAX_BODY_BYTES = 48_000;
/** A device asks once per eight turns, so this is far above honest use and far below a bill worth worrying about. */
const PER_MINUTE = 6;

// POST { summary?, turns: [{ role, text }], lang? } -> { summary }
// Folds turns that no longer fit in a question into a short running summary of the conversation
// (lib/chat-store.ts refreshSummary asks for it and keeps the answer on the device). The turns are
// used for this one call only: nothing is stored or logged here.
export async function POST(req: Request) {
  const limited = rateLimit(req, "summarize", PER_MINUTE * 2);
  if (limited) return limited;
  const user = await requireUser();
  if (!user) return signedOut();
  const perUser = rateLimitKey(`summarize-user:${user.id}`, PER_MINUTE); // one account cannot rotate IPs to run up the bill
  if (perUser) return perUser;

  const raw = await readText(req, MAX_BODY_BYTES);
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { summary?: unknown; turns?: unknown; lang?: unknown }) : null;
  const turns: Turn[] = Array.isArray(body?.turns)
    ? (body.turns as unknown[])
        .filter((t): t is Turn => {
          const turn = t as Partial<Turn> | null;
          return !!turn && typeof turn === "object" && (turn.role === "user" || turn.role === "assistant") && typeof turn.text === "string" && turn.text.trim() !== "";
        })
        .slice(0, SUMMARY_TURNS)
        .map((t) => ({ role: t.role, text: t.text.trim().slice(0, SUMMARY_TURN_CHARS) }))
    : [];
  if (!turns.length) return Response.json({ error: "turns are required" }, { status: 400 });
  const prior = typeof body?.summary === "string" ? body.summary.trim().slice(0, SUMMARY_MAX) : "";
  const lang: Lang = isLang(body?.lang) ? body.lang : detectTextLanguage(turns[turns.length - 1].text);

  try {
    const { summary } = await summarize(prior, turns, lang);
    return Response.json({ summary }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof NoBrainConfigured) return Response.json({ error: "brain_not_configured" }, { status: 503 });
    // The message can quote the conversation: only its class is logged.
    console.error("summarize:", e instanceof Error ? e.name : "error");
    return Response.json({ error: "brain_error" }, { status: 502 });
  }
}
