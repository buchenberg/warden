/**
 * Thin OpenAI-compatible chat client (works with OpenRouter, DeepSeek, and
 * similar providers). Tool calling is the core of the harness.
 */
import { SYSTEM_PROMPT } from "./prompt.js";
import { loadUserConfig, PROVIDERS, userConfigPath, type ProviderName, type BookkeeperConfig } from "../config.js";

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

/** The default model must match the provider behind the base URL. */
function defaultModelFor(baseUrl: string): string {
  if (baseUrl.includes("deepseek")) return "deepseek-flash";
  if (baseUrl.includes("openrouter")) return "mistralai/mistral-small-3.2-24b-instruct";
  return "gpt-4o-mini"; // plain OpenAI-compatible endpoint
}

function isProviderName(value: string): value is ProviderName {
  // hasOwn, not `in`: prototype-chain keys ("toString", "constructor") are not providers.
  return Object.hasOwn(PROVIDERS, value);
}

/** A loopback base URL is a server on this machine (LM Studio, Ollama,
 * llama.cpp): it needs no API key and no cloud default model. */
function isLoopback(baseUrl: string): boolean {
  try {
    // URL.hostname keeps the brackets on an IPv6 literal ("[::1]"); strip
    // them, and count every 127.x.x.x address as this machine.
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || host.startsWith("127.");
  } catch {
    return false; // an unparseable URL is not loopback; the request fails on its own
  }
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const file = loadUserConfig(env);
  const configPath = userConfigPath(env);

  // A provider explicitly picks its preset; the environment wins over the
  // file (an empty value counts as unset), and an unknown name is a hard
  // error, not a silent fallback.
  const providerName = env.WARDEN_PROVIDER || file.provider;
  if (providerName !== undefined && !isProviderName(providerName)) {
    throw new Error(
      `unknown provider '${providerName}' — expected one of: ${Object.keys(PROVIDERS).join(", ")}`,
    );
  }
  const provider = providerName !== undefined && isProviderName(providerName) ? PROVIDERS[providerName] : undefined;

  // The key always comes from the environment, never the file. Most specific
  // source first: the file's apiKeyEnv override, the shared WARDEN_API_KEY,
  // then the provider's own variable (or the well-known fallbacks when no
  // provider was named). Remember which variable answered so the preset
  // below keeps matching the key to the provider.
  const checked: string[] = [];
  let apiKey: string | undefined;
  let keySource: string | undefined;
  const findKey = (name: string): void => {
    checked.push(name);
    const value = env[name];
    if (apiKey === undefined && value) {
      apiKey = value;
      keySource = name;
    }
  };
  if (file.apiKeyEnv) findKey(file.apiKeyEnv);
  findKey("WARDEN_API_KEY");
  if (provider) findKey(provider.keyEnv);
  else {
    findKey("DEEPSEEK_API_KEY");
    findKey("OPENROUTER_API_KEY");
  }

  // The preset supplies the defaults; with no provider named, the preset
  // follows the key that answered (the same base URLs as before the
  // config file existed).
  const preset =
    provider ??
    (keySource === "DEEPSEEK_API_KEY"
      ? PROVIDERS.deepseek
      : keySource === "OPENROUTER_API_KEY"
        ? PROVIDERS.openrouter
        : PROVIDERS.openai);
  const baseUrl = env.WARDEN_API_BASE ?? file.baseUrl ?? preset.baseUrl;

  // Local servers run without keys (the request then carries no
  // Authorization header at all); a cloud provider without a key is still a
  // hard error naming every variable that was checked.
  if (!apiKey && (provider?.keyRequired ?? true) && !isLoopback(baseUrl)) {
    throw new Error(`No API key found. Set one of: ${checked.join(", ")}.`);
  }

  // A loopback endpoint has no meaningful default (defaultModelFor would
  // send a cloud model name to a local server), so the model must be
  // resolved explicitly — checked before any named provider, whose cloud
  // default would be just as wrong against a local server.
  //
  // The file's model was chosen for the file's provider. A provider switched
  // from the environment must not inherit it — asking DeepSeek for an LM
  // Studio model fails with a name that looks deliberately configured — so an
  // unnamed switch takes the new provider's default. WARDEN_MODEL carries a
  // model across providers on purpose.
  const providerSwitched = providerName !== undefined && providerName !== file.provider;
  const model =
    env.WARDEN_MODEL ??
    (providerSwitched ? undefined : file.model) ??
    (isLoopback(baseUrl) ? undefined : provider ? preset.model : defaultModelFor(baseUrl));
  if (model === undefined) {
    const where = configPath
      ? `the 'model' field of ${configPath} or WARDEN_MODEL`
      : "the config file's 'model' field or WARDEN_MODEL";
    throw new Error(`No model set for ${baseUrl} — choose one via ${where}.`);
  }

  const cfg: LlmConfig = { apiKey: apiKey ?? "", baseUrl, model };
  const timeoutMs = env.WARDEN_TIMEOUT_MS ? Number(env.WARDEN_TIMEOUT_MS) : file.timeoutMs;
  if (Number.isFinite(timeoutMs)) cfg.timeoutMs = timeoutMs;
  return cfg;
}

/**
 * The bookkeeper runs once per turn at finalize, holding the commit open.
 * Its timeout is therefore shorter than the Warden's by default: a slow
 * cheap model should skip a turn's bookkeeping, not stall durability.
 */
const DEFAULT_BOOKKEEPER_TIMEOUT_MS = 30_000;

/**
 * Resolve the bookkeeper model's config, or null when none is configured
 * (the unified mode — the Warden keeps every tool and no extraction runs).
 * Precedence mirrors the main config: environment, then the file's
 * `bookkeeper` section; baseUrl and the API key fall back to the main
 * model's, so a single `model` is enough to turn the split on.
 */
export function resolveBookkeeperConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const section: BookkeeperConfig | undefined = loadUserConfig(env).bookkeeper;
  const model = env.WARDEN_BOOKKEEPER_MODEL || section?.model;
  if (!model) return null;
  const main = resolveConfig(env);
  const baseUrl = env.WARDEN_BOOKKEEPER_API_BASE || section?.baseUrl || main.baseUrl;
  const apiKey = section?.apiKeyEnv ? (env[section.apiKeyEnv] || "") : main.apiKey;
  const cfg: LlmConfig = { apiKey, baseUrl, model };
  const timeoutMs = env.WARDEN_BOOKKEEPER_TIMEOUT_MS
    ? Number(env.WARDEN_BOOKKEEPER_TIMEOUT_MS)
    : section?.timeoutMs ?? DEFAULT_BOOKKEEPER_TIMEOUT_MS;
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
