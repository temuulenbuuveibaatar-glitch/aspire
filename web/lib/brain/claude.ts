// Claude (Anthropic): the default brain, with web search + web fetch and the shared toolbox.
import Anthropic from "@anthropic-ai/sdk";
import type { Lang } from "@/lib/lang";
import { claudeImage } from "@/lib/photo";
import { addSource, type AgentRun, type Brain, contextNote, fallbackLine, forSpeech, MAX_STEPS, runTool, SYSTEM, toolSpecs } from "./shared";

const MODEL = process.env.CLAUDE_MODEL ?? "claude-opus-5-5";

let client: Anthropic | null = null;
// 20 s and one retry per step. The SDK's own defaults (10 minutes, two retries) outlast the route's 60 s
// limit, so a stalled Claude ended in an error instead of the next brain answering. The SDK retries a
// timeout, so one step can take 40 s.
const getClient = () => (client ??= new Anthropic({ timeout: 20_000, maxRetries: 1 }));

const toolsFor = (run: AgentRun): Anthropic.Beta.BetaToolUnion[] => [
  { type: "web_search_20260209", name: "web_search", max_uses: 5 },
  { type: "web_fetch_20260209", name: "web_fetch", max_uses: 3 },
  ...toolSpecs(run.ctx).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters as unknown as Anthropic.Beta.BetaTool.InputSchema,
  })),
];

/** Collect the pages Claude searched, read or cited, for the on-screen source list. */
export function collectSources(content: Anthropic.Beta.BetaContentBlock[], run: AgentRun): void {
  for (const b of content) {
    if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
      for (const r of b.content) if (r.type === "web_search_result") addSource(run, r.url, r.title);
    } else if (b.type === "web_fetch_tool_result" && b.content.type === "web_fetch_result") {
      addSource(run, b.content.url, b.content.content?.title);
    } else if (b.type === "text") {
      for (const c of b.citations ?? []) if (c.type === "web_search_result_location") addSource(run, c.url, c.title);
    }
  }
}

export const claude: Brain = {
  name: "claude",
  configured: () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),

  async ask(text, lang: Lang, history, run) {
    const messages: Anthropic.Beta.BetaMessageParam[] = [...history.map((t) => ({ role: t.role, content: t.text })), {
      role: "user",
      content: run.photo ? [claudeImage(run.photo), { type: "text", text }] : text,
    }];
    // The per-message note goes after the cached instructions, not after the question: as the last
    // message it was sometimes answered instead of the question ("No." to "Nothing saved in memory").
    const system: Anthropic.Beta.BetaTextBlockParam[] = [
      { type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } },
      { type: "text", text: contextNote(lang, run) },
    ];

    for (let step = 0; step < MAX_STEPS; step++) {
      const response = await getClient().beta.messages.create({
        model: MODEL,
        max_tokens: 8000,
        // If Claude declines, the API retries on a fallback Claude model automatically.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "low" },
        system,
        tools: toolsFor(run),
        messages,
      });

      collectSources(response.content, run);
      for (const b of response.content) {
        if (b.type === "server_tool_use") {
          run.steps.push({ tool: b.name, label: b.name === "web_fetch" ? "Reading page" : "Web search", ok: true });
        }
      }

      const reply = forSpeech(
        response.content
          .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
          .map((b) => b.text)
          .join(""),
      );

      if (response.stop_reason === "refusal") return fallbackLine(lang);
      if (response.stop_reason === "pause_turn") {
        messages.push({ role: "assistant", content: response.content });
        continue;
      }
      if (response.stop_reason !== "tool_use") {
        if (!reply) throw new Error("Claude returned no text"); // e.g. only a stray symbol: the next brain answers
        return reply;
      }

      messages.push({ role: "assistant", content: response.content });
      const calls = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      // Independent tool calls run in parallel; all results go back in one message.
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = await Promise.all(
        calls.map(async (b) => ({ type: "tool_result" as const, tool_use_id: b.id, content: await runTool(b.name, b.input, run) })),
      );
      messages.push({ role: "user", content: results });
    }
    throw new Error("Claude did not finish within the step limit");
  },

  // The same model and client as an answer, but with no tools: text being summarised cannot make anything happen.
  async complete(system, user) {
    const response = await getClient().beta.messages.create({
      model: MODEL,
      // Room for the model's own thinking as well as a short answer.
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      system,
      messages: [{ role: "user", content: user }],
    });
    if (response.stop_reason === "refusal") throw new Error("Claude declined");
    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    if (!text) throw new Error("Claude returned no text");
    return text;
  },
};
