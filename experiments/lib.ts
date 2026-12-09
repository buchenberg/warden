/**
 * Shared harness for warden's model experiments.
 *
 * Runs real player turns through the real agent loop against the provider
 * configured in ~/.warden/config.json, records the token usage the server
 * reports for every chat completion, scores outcomes from state and the tool
 * log (never from prose), and renders markdown tables for the results log
 * (experiments/README.md and the dated reports beside it).
 *
 * Usage capture wraps global fetch, which HttpLlm uses: the wrapper injects
 * a fixed temperature (so runs stay comparable) and keeps each response's
 * usage object. The real fetch is saved at import time, before any wrap.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HttpLlm, resolveConfig, type Llm, type LlmConfig, type ToolSchema } from "../src/agent/llm.js";
import { runTurn, type TurnOutcome } from "../src/agent/loop.js";
import { defaultPipeline } from "../src/agent/middleware/index.js";
import type { TurnMiddleware } from "../src/agent/pipeline.js";
import { SYSTEM_PROMPT } from "../src/agent/prompt.js";
import type { Tool } from "../src/tools/index.js";
import { buildTools } from "../src/tools/entities.js";
import { EventBus } from "../src/events/bus.js";
import { newState, type CampaignState } from "../src/store/state.js";

export { HttpLlm, resolveConfig, buildTools, newState, defaultPipeline, runTurn, SYSTEM_PROMPT };
export type { Llm, LlmConfig, Tool, TurnMiddleware, TurnOutcome, CampaignState };

/** The fetch that actually reaches the network. */
/**
 * The unwrapped fetch, optionally spaced: a hosted free tier limits requests
 * per minute, so WARDEN_MIN_INTERVAL_MS enforces a minimum gap between calls
 * (0 = off). Captured once, before any wrapper is installed, so the capture
 * wrapper can call it without recursing into itself.
 */
const ORIGIN_FETCH: typeof fetch = globalThis.fetch;
const MIN_INTERVAL_MS = Number(process.env.WARDEN_MIN_INTERVAL_MS ?? 0);
let lastRequestAt = 0;
const REAL_FETCH: typeof fetch = async (input, init) => {
  const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastRequestAt = Date.now();
  return ORIGIN_FETCH(input, init);
};

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RESULTS_DIR = path.join(HERE, "results");

/** The standard array, as a ready-to-use abilities object. */
export const STANDARD_ARRAY = { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 };

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  /** Whether the request carried tool schemas: loop rounds do, the summarizer's call does not. */
  withTools: boolean;
}

export interface Capture {
  /** The usage records collected since the last call. */
  drain(): Usage[];
}

/**
 * Wrap global fetch: inject a fixed temperature into every chat completion
 * and record the usage the server reports. Installing again replaces the
 * previous wrapper (all wrappers call the real fetch directly).
 */
export function installCapture(temperature: number): Capture {
  let usage: Usage[] = [];
  // Set from each request's body before the call, read when its usage arrives.
  let lastHadTools = true;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (init?.body && typeof init.body === "string") {
      const body = JSON.parse(init.body) as { tools?: unknown };
      init = { ...init, body: JSON.stringify({ ...body, temperature }) };
      lastHadTools = Array.isArray(body.tools) && body.tools.length > 0;
    }
    const res = await REAL_FETCH(input, init);
    try {
      const body = (await res.clone().json()) as { usage?: { prompt_tokens: number; completion_tokens: number } };
      if (body.usage) usage.push({ ...body.usage, withTools: lastHadTools });
    } catch {
      // not JSON or no usage: nothing to record
    }
    return res;
  }) as typeof fetch;
  return {
    drain: () => {
      const collected = usage;
      usage = [];
      return collected;
    },
  };
}

/** --key=value pairs over a defaults record. */
export function parseArgs(argv: string[], defaults: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...defaults };
  for (const a of argv) {
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 2) out[a.slice(2, eq)] = a.slice(eq + 1);
  }
  return out;
}

export function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

export function mean(values: number[]): number {
  return values.length ? sum(values) / values.length : 0;
}

// ---------------------------------------------------------------- scoring

export interface TraceEntry {
  name: string;
  args: string;
  ok: boolean;
  /** Error code for a failed call: the tool's code, "error", or "unknown". */
  code: string | null;
}

/** The executed tool calls of one turn, each classified ok / failed / unknown. */
export interface Trace {
  entries: TraceEntry[];
  ok: number;
  failed: number;
  okNames: string[];
}

export function traceOf(out: TurnOutcome, tools: Map<string, Tool>): Trace {
  const entries: TraceEntry[] = out.toolCalls.map((c) => {
    if (!tools.has(c.name)) return { name: c.name, args: c.args, ok: false, code: "unknown" };
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(c.result);
    } catch {
      parsed = null;
    }
    // dispatchTool's failure shape is { error, code? }; success never has it.
    const failed = typeof parsed === "object" && parsed !== null && "error" in parsed;
    const code = failed ? String((parsed as { code?: unknown }).code ?? "error") : null;
    return { name: c.name, args: c.args, ok: !failed, code };
  });
  const okEntries = entries.filter((e) => e.ok);
  return { entries, ok: okEntries.length, failed: entries.length - okEntries.length, okNames: okEntries.map((e) => e.name) };
}

/** "roll_dice(ok) > attack(failed:invalid_operation {\"attacker\":\"goblin\"…})" — the run's tool path, with the arguments of failed calls. */
export function traceText(trace: Trace): string {
  if (trace.entries.length === 0) return "no tools";
  return trace.entries
    .map((e) => {
      if (e.ok) return `${e.name}(ok)`;
      const args = e.args.replace(/\s+/g, " ").slice(0, 70);
      return `${e.name}(failed:${e.code} ${args}${e.args.length > 70 ? "…" : ""})`;
    })
    .join(" > ");
}

export interface Scenario {
  id: string;
  label: string;
  prompt: string;
  /** Set up a character before the turn, when setup is not what the scenario tests. */
  preCreated: boolean;
  /** Success, judged from state and the tool log — never from the prose. */
  pass: (state: CampaignState, trace: Trace, out: TurnOutcome) => boolean;
}

export interface RunResult {
  pass: boolean;
  modelCalls: number;
  trace: Trace;
  narration: string;
  promptTokens: number;
  completionTokens: number;
  /** Digits in the prose although no tool succeeded — the invented-number smell. */
  numbersWithoutTools: boolean;
  error: string | null;
}

export interface Batch {
  variant: string;
  scenario: Scenario;
  runs: RunResult[];
}

export interface Variant {
  tools: Map<string, Tool>;
  pipeline: (llm: Llm) => TurnMiddleware[];
}

/** Runs one scenario `runs` times against a fresh state each time. */
export async function runBatch(opts: {
  llm: Llm;
  variant: string;
  make: (base: Map<string, Tool>) => Variant;
  scenario: Scenario;
  runs: number;
  temperature: number;
  onRun?: ((index: number, result: RunResult) => void) | undefined;
}): Promise<Batch> {
  const { tools, pipeline } = opts.make(buildTools());
  const capture = installCapture(opts.temperature);
  const runs: RunResult[] = [];
  for (let i = 0; i < opts.runs; i++) {
    const state = newState(`exp-${opts.scenario.id}`);
    if (opts.scenario.preCreated) {
      await tools.get("set_character")!.run({ name: "Kael", class: "fighter", abilities: STANDARD_ARRAY }, { state });
    }
    capture.drain();
    let result: RunResult;
    try {
      const out = await runTurn(opts.llm, tools, { state, events: new EventBus() }, opts.scenario.prompt, pipeline(opts.llm));
      const usage = capture.drain();
      const trace = traceOf(out, tools);
      result = {
        pass: opts.scenario.pass(state, trace, out),
        modelCalls: usage.length,
        trace,
        narration: out.narration,
        promptTokens: sum(usage.map((u) => u.prompt_tokens)),
        completionTokens: sum(usage.map((u) => u.completion_tokens)),
        numbersWithoutTools: /\d/.test(out.narration) && trace.ok === 0,
        error: null,
      };
    } catch (err) {
      result = {
        pass: false,
        modelCalls: 0,
        trace: { entries: [], ok: 0, failed: 0, okNames: [] },
        narration: "",
        promptTokens: 0,
        completionTokens: 0,
        numbersWithoutTools: false,
        error: String((err as Error).message).slice(0, 160),
      };
    }
    runs.push(result);
    opts.onRun?.(i, result);
  }
  return { variant: opts.variant, scenario: opts.scenario, runs };
}

// ------------------------------------------------------------- markdown

export function batchTable(batches: Batch[]): string {
  const head =
    "| Variant | Task | Pass | Tool ok / failed | Rounds (mean) | Numbers w/o tools | Prompt tok / run | Completion tok / run |\n" +
    "|---|---|---|---|---|---|---|---|";
  const rows = batches.map((b) => {
    const n = b.runs.length;
    const ok = sum(b.runs.map((r) => r.trace.ok));
    const failed = sum(b.runs.map((r) => r.trace.failed));
    const noTool = b.runs.filter((r) => r.numbersWithoutTools).length;
    return `| ${b.variant} | ${b.scenario.id}: ${b.scenario.label} | ${b.runs.filter((r) => r.pass).length}/${n} | ${ok} / ${failed} | ${mean(b.runs.map((r) => r.trace.entries.length)).toFixed(1)} | ${noTool} | ${Math.round(mean(b.runs.map((r) => r.promptTokens)))} | ${Math.round(mean(b.runs.map((r) => r.completionTokens)))} |`;
  });
  return [head, ...rows].join("\n");
}

/** Per-batch tool-path samples: the trace and the opening of the narration. */
export function sampleLines(batch: Batch, count = 3): string[] {
  return batch.runs.slice(0, count).map((r, i) => {
    const text = r.error ? `ERROR ${r.error}` : `${r.narration.replace(/\s+/g, " ").slice(0, 160)}`;
    return `- **${batch.variant} / ${batch.scenario.id} run ${i + 1}** ${traceText(r.trace)} — ${text}`;
  });
}

/** Per-batch tally of failed tool calls by tool and code. */
export function failureTally(batch: Batch): string {
  const counts = new Map<string, number>();
  for (const r of batch.runs) {
    for (const e of r.trace.entries) {
      if (e.ok) continue;
      const key = `${e.name}:${e.code}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join(", ") || "none";
}

// --------------------------------------------------------------- budget

export interface Budget {
  toolCount: number;
  /** Tokens the tool schemas add to a request, measured by the server. */
  schemaTokens: number;
  schemaChars: number;
  personaTokens: number;
  personaChars: number;
  /** Persona + schemas, no game state: the floor cost of every turn. */
  fixedTokens: number;
  perTool: { name: string; jsonChars: number; descriptionChars: number; paramsChars: number }[];
  /** Each tool's schema cost on its own, in server-measured tokens. */
  perToolTokens: { name: string; tokens: number }[];
}

/**
 * Where the fixed cost of every turn goes. The server's own tokenizer does
 * the measuring: max_tokens=1 probes with and without the schemas, so the
 * difference is what the schemas cost on this model's tokenizer.
 */
export async function measureBudget(
  cfg: LlmConfig,
  tools: Map<string, Tool>,
  persona = SYSTEM_PROMPT,
  opts: { perToolTokens?: boolean } = {},
): Promise<Budget> {
  const specs: ToolSchema[] = [...tools.values()].map((t) => t.spec);
  const probe = async (
    messages: { role: string; content: string }[],
    withTools: boolean | ToolSchema[],
  ): Promise<number> => {
    const toolList = withTools === true ? specs : withTools === false ? [] : withTools;
    const res = await REAL_FETCH(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      // A hosted provider authenticates like any other request; LM Studio ignores the header.
      headers: {
        "content-type": "application/json",
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        max_tokens: 1,
        temperature: 0,
        ...(toolList.length ? { tools: toolList.map((s) => ({ type: "function", function: s })) } : {}),
      }),
    });
    const body = (await res.json()) as { usage?: { prompt_tokens: number }; error?: unknown };
    if (!body.usage) throw new Error(`budget probe failed: ${JSON.stringify(body.error ?? body).slice(0, 200)}`);
    return body.usage.prompt_tokens;
  };
  const hi = await probe([{ role: "user", content: "hi" }], false);
  const hiTools = await probe([{ role: "user", content: "hi" }], true);
  // The persona is measured with a one-word user turn after it, never alone:
  // a real turn always has one, and some templates (bonsai's) cannot render a
  // system-only message list at all. Both probes carry the same user turn, so
  // their difference is still exactly the schema cost.
  const personaProbe: { role: string; content: string }[] = [
    { role: "system", content: persona },
    { role: "user", content: "hi" },
  ];
  const personaTokens = await probe(personaProbe, false);
  const fixedTokens = await probe(personaProbe, true);
  // Each tool measured alone (probe overhead is identical for all, so the
  // ranking is exact even if each carries a few tokens of framing).
  const perToolTokens: { name: string; tokens: number }[] = [];
  if (opts.perToolTokens !== false) {
    for (const spec of specs) {
      const withOne = await probe([{ role: "user", content: "hi" }], [spec]);
      perToolTokens.push({ name: spec.name, tokens: withOne - hi });
    }
  }
  return {
    toolCount: specs.length,
    schemaTokens: hiTools - hi,
    schemaChars: JSON.stringify(specs).length,
    personaTokens,
    personaChars: persona.length,
    fixedTokens,
    perTool: specs.map((s) => ({
      name: s.name,
      jsonChars: JSON.stringify(s).length,
      descriptionChars: s.description.length,
      paramsChars: JSON.stringify(s.parameters).length,
    })),
    perToolTokens,
  };
}

export function budgetMarkdown(b: Budget, loadedContext: number | string): string {
  const rows = b.perTool.map((t) => `| ${t.name} | ${t.descriptionChars} | ${t.paramsChars} | ${t.jsonChars} |`);
  return [
    `Model: ${loadedContext}`,
    "",
    "| Tool | Description chars | Parameter schema chars | Total chars |",
    "|---|---|---|---|",
    ...rows,
    `| **all ${b.toolCount} tools** | | | **${b.schemaChars}** |`,
    "",
    `- Tool schemas: **${b.schemaTokens} tokens** (${b.schemaChars} chars)`,
    `- Per tool (tokens, measured alone): ${b.perToolTokens.map((t) => `${t.name} ${t.tokens}`).join(", ")}`,
    `- Persona prompt: **${b.personaTokens} tokens** (${b.personaChars} chars)`,
    `- Fixed cost of every turn, before any game state or history: **${b.fixedTokens} tokens**`,
  ].join("\n");
}

// ----------------------------------------------------------- persistence

/**
 * Refuse to record a run against a model the server silently loaded at its own
 * default window. LM Studio JIT-loads an unloaded model at 8k, which truncates
 * long sessions mid-run and makes the numbers mean something else — so check
 * before spending the turns, not after.
 */
export function requireLoadedWindow(info: Record<string, unknown>, min = 32768): void {
  // A hosted API reports no loaded window; its ceiling is the provider's business.
  if (info.loadedContextLength == null) return;
  const loaded = Number(info.loadedContextLength);
  if (loaded >= min) return;
  throw new Error(
    `LM Studio has ${String(info.model ?? "the model")} loaded at ${loaded || "an unknown"} tokens (< ${min}).\n` +
      `Unload it and reload with: lms load ${String(info.model)} --context-length 65536`,
  );
}

/** A hosted OpenAI-compatible API (OpenRouter): no loaded window, but the listing names the model's ceiling. */
async function hostedInfo(cfg: LlmConfig): Promise<Record<string, unknown>> {
  try {
    const headers: Record<string, string> = cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {};
    const res = await REAL_FETCH(`${cfg.baseUrl.replace(/\/+$/, "")}/models`, { headers });
    if (!res.ok) return { note: `no model info (HTTP ${res.status})` };
    const body = (await res.json()) as { data?: { id: string; context_length?: number }[] };
    const m = body.data?.find((d) => d.id === cfg.model);
    return m
      ? { model: m.id, maxContextLength: m.context_length ?? null, loadedContextLength: null, state: "hosted" }
      : { note: `${cfg.model} is not listed by the provider` };
  } catch (err) {
    return { note: `model info unavailable (${err instanceof Error ? err.message : String(err)})` };
  }
}

/** What the local server says about the model: its ceiling and the window it is loaded with. */
export async function serverInfo(cfg: LlmConfig): Promise<Record<string, unknown>> {
  try {
    const origin = new URL(cfg.baseUrl).origin;
    const res = await REAL_FETCH(`${origin}/api/v0/models`);
    if (!res.ok) return hostedInfo(cfg); // not LM Studio: an OpenAI-compatible listing, if any
    const body = (await res.json()) as {
      data: { id: string; max_context_length: number; loaded_context_length: number | null; state: string }[];
    };
    const m = body.data.find((d) => d.id === cfg.model);
    return m
      ? { model: m.id, maxContextLength: m.max_context_length, loadedContextLength: m.loaded_context_length, state: m.state }
      : { note: `${cfg.model} not listed at ${origin}` };
  } catch (err) {
    return { note: String((err as Error).message) };
  }
}

export function loadedContextText(info: Record<string, unknown>): string {
  const loaded = info.loadedContextLength;
  const max = info.maxContextLength;
  if (typeof max === "number" && typeof loaded === "number") return `${String(info.model)} (max context ${max}, loaded ${loaded})`;
  if (typeof max === "number") return `${String(info.model)} (hosted; context ${max})`;
  return String(info.model ?? "unknown model");
}

/** experiments/results/<date>-<name>.json, with the model and its loaded window recorded alongside. */
export async function saveResults(name: string, cfg: LlmConfig, temperature: number, data: unknown): Promise<string> {
  mkdirSync(RESULTS_DIR, { recursive: true });
  // One file per model: a comparison run must never clobber the other side's raw data.
  const slug = cfg.model.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/(^-|-$)/g, "");
  const file = path.join(RESULTS_DIR, `${new Date().toISOString().slice(0, 10)}-${name}-${slug}.json`);
  const record = { date: new Date().toISOString(), model: cfg.model, baseUrl: cfg.baseUrl, temperature, server: await serverInfo(cfg), data };
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return path.relative(path.dirname(HERE), file);
}
