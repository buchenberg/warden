/**
 * Thin OpenAI-compatible chat client (works with OpenRouter, DeepSeek, and
 * similar providers). Tool calling is the core of the harness.
 */
import { SYSTEM_PROMPT } from "./prompt.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface Llm {
  /** One API call: may return content, tool calls, or both. */
  chat(messages: ChatMessage[], tools: ToolSchema[]): Promise<LlmReply>;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmReply {
  content: string | null;
  toolCalls: { id: string; name: string; args: string }[];
}

/**
 * Turns kept verbatim in the model's context window — the single constant
 * both context assembly (llm.ts) and the rolling summary (memory.ts) use.
 */
export const KEEP_RECENT_TURNS = 8;

export interface LlmConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  /** Request timeout in ms (default 120s); a hung provider can no longer hang the turn. */
  timeoutMs?: number | undefined;
  /** Base backoff for 429 retries in ms; doubles each retry (default 1s). Injectable for tests. */
  backoffMs?: number | undefined;
}

/** Requests hard-fail after this long instead of hanging the turn. */
const DEFAULT_TIMEOUT_MS = 120_000;
/** Transient upstream rate limits: retry up to this many times, backing off exponentially. */
const MAX_RETRIES = 3;
const DEFAULT_BACKOFF_MS = 1_000;

/** The default model must match the provider behind the base URL. */
function defaultModelFor(baseUrl: string): string {
  if (baseUrl.includes("deepseek")) return "deepseek-chat";
  if (baseUrl.includes("openrouter")) return "mistralai/mistral-small-3.2-24b-instruct";
  return "gpt-4o-mini"; // plain OpenAI-compatible endpoint
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  // Prefer the user's own provider key (own rate limits) over shared keys.
  const apiKey = env.WARDEN_API_KEY ?? env.DEEPSEEK_API_KEY ?? env.OPENROUTER_API_KEY ?? "";
  const baseUrl =
    env.WARDEN_API_BASE ??
    (env.WARDEN_API_KEY
      ? "https://api.openai.com/v1"
      : env.DEEPSEEK_API_KEY
        ? "https://api.deepseek.com/v1"
        : "https://openrouter.ai/api/v1");
  const model = env.WARDEN_MODEL ?? defaultModelFor(baseUrl);
  if (!apiKey) {
    throw new Error(
      "No API key found. Set WARDEN_API_KEY, or export DEEPSEEK_API_KEY / OPENROUTER_API_KEY.",
    );
  }
  const cfg: LlmConfig = { apiKey, baseUrl, model };
  const timeoutMs = env.WARDEN_TIMEOUT_MS ? Number(env.WARDEN_TIMEOUT_MS) : undefined;
  if (Number.isFinite(timeoutMs)) cfg.timeoutMs = timeoutMs;
  return cfg;
}

/** Real client against an OpenAI-compatible /chat/completions endpoint. */
export class HttpLlm implements Llm {
  constructor(private cfg: LlmConfig) {}

  /** One request, with exponential-backoff retries on transient 429s. */
  private async rawChat(
    messages: ChatMessage[],
    tools: ToolSchema[],
  ): Promise<{ content: string | null; toolCalls: NonNullable<LlmReply["toolCalls"]>; finishReason: string | null }> {
    const timeoutMs = this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const backoffMs = this.cfg.backoffMs ?? DEFAULT_BACKOFF_MS;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.model,
          messages,
          tools: tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
        }),
        // A hung provider fails the turn after the timeout instead of
        // blocking the session forever.
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429 && attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, backoffMs * 2 ** attempt));
        continue;
      }
      if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        throw new Error(
          `LLM request failed (${res.status}): ${body}\n` +
            `  provider: ${this.cfg.baseUrl}  model: ${this.cfg.model}\n` +
            `  tip: set WARDEN_MODEL / WARDEN_API_BASE / WARDEN_API_KEY to switch providers`,
        );
      }
      const data = (await res.json()) as {
        choices: {
          finish_reason?: string | null;
          message: { content: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] };
        }[];
      };
      const choice = data.choices[0];
      const msg = choice?.message;
      if (!msg) throw new Error("LLM returned no message");
      return {
        content: msg.content,
        toolCalls: (msg.tool_calls ?? []).map((tc) => ({
          id: tc.id,
          name: tc.function.name,
          args: tc.function.arguments,
        })),
        finishReason: choice.finish_reason ?? null,
      };
    }
  }

  async chat(messages: ChatMessage[], tools: ToolSchema[]): Promise<LlmReply> {
    let reply = await this.rawChat(messages, tools);
    // finish_reason "length" means the provider's output-token cap cut the
    // reply mid-word (common on free-tier endpoints with low caps). Ask the
    // model to continue from the cut and stitch the pieces together.
    let content = reply.content ?? "";
    for (let attempt = 0; attempt < 2 && reply.finishReason === "length" && reply.toolCalls.length === 0; attempt++) {
      const cont = await this.rawChat(
        [
          ...messages,
          { role: "assistant", content },
          {
            role: "user",
            content:
              "(Your previous reply was cut off mid-sentence by an output limit. Continue seamlessly from exactly where it stopped — do not repeat anything already said.)",
          },
        ],
        tools,
      );
      content += cont.content ?? "";
      reply = cont;
    }
    return { content, toolCalls: reply.toolCalls };
  }
}

/**
 * Scripted mock for tests and offline smoke runs: replays a fixed sequence of
 * replies (each optionally containing tool calls) in order.
 */
export class MockLlm implements Llm {
  private i = 0;
  constructor(private script: LlmReply[]) {}

  async chat(_messages: ChatMessage[], _tools: ToolSchema[]): Promise<LlmReply> {
    const reply = this.script[this.i];
    if (!reply) throw new Error(`MockLlm script exhausted after ${this.i} replies`);
    this.i++;
    return reply;
  }
}

/** Assemble the message list: system prompt, state, scenario, summary, durable facts, recent transcript, new input. */
export function assembleMessages(
  history: { player: string; warden: string }[],
  summary: string,
  stateBlock: string,
  scenarioBlock: string,
  memories: string[],
  playerInput: string,
  maxTurns = KEEP_RECENT_TURNS,
): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }];
  if (stateBlock.trim()) {
    messages.push({ role: "system", content: `Current game state (authoritative — your narration must match it):\n${stateBlock}` });
  }
  if (scenarioBlock.trim()) {
    messages.push({ role: "system", content: `Campaign script (steer the story toward the current act's goal):\n${scenarioBlock}` });
  }
  if (summary.trim()) {
    messages.push({ role: "system", content: `Story so far:\n${summary}` });
  }
  if (memories.length) {
    messages.push({ role: "system", content: `Durable facts of the campaign:\n${memories.map((f) => `- ${f}`).join("\n")}` });
  }
  for (const t of history.slice(-maxTurns)) {
    messages.push({ role: "user", content: t.player });
    messages.push({ role: "assistant", content: t.warden });
  }
  messages.push({ role: "user", content: playerInput });
  return messages;
}
