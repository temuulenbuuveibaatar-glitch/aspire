import { chooseSpokenLanguage, isLang } from "@/lib/lang";
import { SpeechOffline, transcribe } from "@/lib/speech";

import { requireUser, signedOut } from "@/lib/auth";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";

export const maxDuration = 60;
const MAX_AUDIO = 4_000_000;
const MAX_UPLOAD = MAX_AUDIO + 64_000; // the audio plus the form's boundaries and the three language fields

// POST multipart { audio, hint?, home?, speak? } -> { text, lang }
export async function POST(req: Request) {
  const limited = rateLimit(req, "listen", 20);
  if (limited) return limited;
  const user = await requireUser();
  if (!user) return signedOut();
  const perUser = rateLimitKey(`listen-user:${user.id}`, 15); // one account cannot rotate IPs to run up the bill
  if (perUser) return perUser;

  // Refuse an oversized upload before reading it (the size check below needs the parsed form).
  if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD) return Response.json({ error: "audio too long" }, { status: 413 });
  const form = await req.formData().catch(() => null);
  const audio = form?.get("audio");
  if (!(audio instanceof Blob) || audio.size === 0) {
    return Response.json({ error: "audio is required" }, { status: 400 });
  }
  if (audio.size > MAX_AUDIO) return Response.json({ error: "audio too long" }, { status: 413 });

  try {
    // Three language fields, each one of the five codes or ignored (a file or any other text counts as absent).
    // hint: the language on screen, which follows detection. home: the person's own language, which
    // detection never changes. speak: the language they said they speak; anything else means detect.
    const field = (name: string) => {
      const v = form?.get(name);
      return isLang(v) ? v : undefined;
    };
    const hint = field("hint");
    const home = field("home");
    const forced = field("speak");
    const stt = await transcribe(audio, { hint, home, forced });
    const text = stt.text.trim();
    if (forced) return Response.json({ text, lang: forced });
    // A close call between Mongolian and Russian goes to the person's own language before the screen's:
    // the screen may be Russian only because the last sentence was misheard.
    return Response.json({ text, lang: chooseSpokenLanguage(text, stt.probs, home === "mn" ? "mn" : hint) });
  } catch (e) {
    if (e instanceof SpeechOffline) {
      console.error("listen:", e.message);
      return Response.json({ error: "voice_offline" }, { status: 503 });
    }
    throw e;
  }
}
