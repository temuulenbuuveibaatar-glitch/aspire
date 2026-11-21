import { requireUser, signedOut } from "@/lib/auth";
import { readText } from "@/lib/body";
import { activeBrains } from "@/lib/brain";
import { forSpeech } from "@/lib/brain/shared";
import { isLang, type Lang } from "@/lib/lang";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";
import { stripUtteranceTags, TRANSLATE_MAX_CHARS, translateInput, translateRules } from "@/lib/translate";

export const maxDuration = 60;

/** The utterance and two language codes as JSON, with room for escaped characters. */
const MAX_BODY_BYTES = 8_000;
/** A conversation turn every two seconds is far above honest use; /api/listen allows 15 a minute. */
const PER_MINUTE = 30;
/** A translation is about as long as what was said; anything far longer is not a translation. */
const MAX_REPLY_CHARS = 1_500;

// POST { text, from, to } -> { text, from, to }
// Translates one utterance of a two-person conversation (components/aspire/TranslateSheet.tsx).
// Uses each provider's plain completion (no tools, no web, no memory), tried in the brain order. The
// text is used for this one call only: nothing is stored, and only the kind of an error is logged.
export async function POST(req: Request) {
  const limited = rateLimit(req, "translate", PER_MINUTE * 2);
  if (limited) return limited;
  const user = await requireUser();
  if (!user) return signedOut();
  const perUser = rateLimitKey(`translate-user:${user.id}`, PER_MINUTE); // one account cannot rotate IPs to run up the bill
  if (perUser) return perUser;

  const raw = await readText(req, MAX_BODY_BYTES);
  if (raw === null && Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return Response.json({ error: "too large" }, { status: 413 });
  }
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { text?: unknown; from?: unknown; to?: unknown }) : null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return Response.json({ error: "text is required" }, { status: 400 });
  // Refused rather than cut: half a sentence translated would read as if it were all of it.
  if (text.length > TRANSLATE_MAX_CHARS) return Response.json({ error: "text too long" }, { status: 413 });
  if (!isLang(body?.from) || !isLang(body?.to)) return Response.json({ error: "from and to are required" }, { status: 400 });
  const from: Lang = body.from;
  const to: Lang = body.to;
  if (from === to) return Response.json({ error: "from and to must differ" }, { status: 400 });

  const brains = activeBrains().filter((b) => b.complete);
  if (brains.length === 0) return Response.json({ error: "brain_not_configured" }, { status: 503 });
  const system = translateRules(from, to);
  const input = translateInput(text);
  for (const brain of brains) {
    try {
      const out = stripUtteranceTags(forSpeech(await brain.complete!(system, input))).slice(0, MAX_REPLY_CHARS);
      if (out) return Response.json({ text: out, from, to }, { headers: { "Cache-Control": "no-store" } });
    } catch (e) {
      // A provider's error text can quote the request, which here is what a person said: only the kind of error is logged.
      console.error(`[brain:${brain.name}] translate failed, trying next`, e instanceof Error ? e.name : "error");
    }
  }
  return Response.json({ error: "brain_error" }, { status: 502 });
}
