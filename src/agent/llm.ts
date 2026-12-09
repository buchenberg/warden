/**
 * Thin OpenAI-compatible chat client (works with OpenRouter, DeepSeek, and
 * similar providers). Tool calling is the core of the harness.
 */
import { SYSTEM_PROMPT } from "./prompt.js";
import { loadUserConfig, userConfigPath } from "../config.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface Llm {
  /** One API call: may return content, tool calls, or both. */
  chat(messages: ChatMessage[], tools: ToolSchema[], options?: ChatOptions): Promise<LlmReply>;
}

/** Per-request options. `responseFormat` is forwarded as the OpenAI-compatible
 * `response_format` body field — the structured-output contract the cheap
 * bookkeeper model replies against. */
export interface ChatOptions {
  responseFormat?: Record<string, unknown> | undefined;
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

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const file = loadUserConfig(env);
  const configPath = userConfigPath(env);
  const section = file.warden ?? {};
  const where = configPath ? `in ${configPath}` : "in the config file";

  // Three fields, three sources, one order: the section, then the role's
  // environment variable, then nothing. An empty environment value counts as
  // unset; a section's empty apiKey means "this endpoint takes no key".
  const baseUrl = section.baseUrl ?? (env.WARDEN_API_BASE || undefined);
  const model = section.model ?? (env.WARDEN_MODEL || undefined);
  const apiKey = section.apiKey ?? (env.WARDEN_API_KEY || undefined) ?? "";
  if (baseUrl === undefined) {
    throw new Error(`No baseUrl for the warden — set "warden.baseUrl" ${where}, or WARDEN_API_BASE.`);
  }
  if (model === undefined) {
    throw new Error(`No model for the warden — set "warden.model" ${where}, or WARDEN_MODEL.`);
  }

  const timeoutMs = env.WARDEN_TIMEOUT_MS ? Number(env.WARDEN_TIMEOUT_MS) : section.timeoutMs;
  const cfg: LlmConfig = { apiKey, baseUrl, model };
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
    responseFormat?: Record<string, unknown>,
  ): Promise<{ content: string | null; toolCalls: NonNullable<LlmReply["toolCalls"]>; finishReason: string | null }> {
    const timeoutMs = this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const backoffMs = this.cfg.backoffMs ?? DEFAULT_BACKOFF_MS;
    const headers: Record<string, string> = { "content-type": "application/json" };
    // A keyless local server (LM Studio, Ollama) gets no Authorization at
    // all — some reject an empty bearer token.
    if (this.cfg.apiKey) headers.authorization = `Bearer ${this.cfg.apiKey}`;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.cfg.model,
          messages,
          tools: tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
          ...(responseFormat ? { response_format: responseFormat } : {}),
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
            `  tip: set WARDEN_MODEL / WARDEN_API_BASE / WARDEN_API_KEY, or ~/.warden/config.json, to switch providers`,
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

  async chat(messages: ChatMessage[], tools: ToolSchema[], options?: ChatOptions): Promise<LlmReply> {
    let reply = await this.rawChat(messages, tools, options?.responseFormat);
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

  async chat(_messages: ChatMessage[], _tools: ToolSchema[], _options?: ChatOptions): Promise<LlmReply> {
    const reply = this.script[this.i];
    if (!reply) throw new Error(`MockLlm script exhausted after ${this.i} replies`);
    this.i++;
    return reply;
  }
}

/**
 * The largest verbatim window the summarizer's cadence produces before it is
 * truncated: KEEP_RECENT_TURNS recent turns plus the SUMMARY_THRESHOLD older
 * ones that accumulate before the next regeneration. Normally never reached;
 * it only bounds the context if the summarizer keeps failing.
 */
export const MAX_UNSUMMARIZED_TURNS = 12;

/**
 * Assemble the message list, stable first and dynamic last, so a provider's
 * prefix cache holds across turns. Everything before the transcript is
 * byte-identical from one turn to the next: the persona always, the scenario
 * within an act, the summary until it is regenerated. The transcript that
 * follows is append-only between regenerations (the caller passes the turns
 * the summary does not cover yet). What changes every turn — the facts this
 * input recalls and the current game state — comes after the transcript, so
 * it costs a cache miss on itself alone, and sits closest to the player's
 * input where the model reads it.
 */
export function assembleMessages(
  history: { player: string; warden: string }[],
  summary: string,
  stateBlock: string,
  scenarioBlock: string,
  memories: string[],
  playerInput: string,
  maxTurns = MAX_UNSUMMARIZED_TURNS,
  systemPrompt: string = SYSTEM_PROMPT,
): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "system", content: systemPrompt }];
  if (scenarioBlock.trim()) {
    messages.push({ role: "system", content: `Campaign script (steer the story toward the current act's goal):\n${scenarioBlock}` });
  }
  if (summary.trim()) {
    messages.push({ role: "system", content: `Story so far:\n${summary}` });
  }
  for (const t of history.slice(-maxTurns)) {
    messages.push({ role: "user", content: t.player });
    messages.push({ role: "assistant", content: t.warden });
  }
  if (memories.length) {
    messages.push({ role: "system", content: `Durable facts of the campaign:\n${memories.map((f) => `- ${f}`).join("\n")}` });
  }
  if (stateBlock.trim()) {
    messages.push({ role: "system", content: `Current game state (authoritative — your narration must match it):\n${stateBlock}` });
  }
  messages.push({ role: "user", content: playerInput });
  return messages;
}
