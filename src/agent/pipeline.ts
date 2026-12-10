/**
 * The turn pipeline: cross-cutting concerns (context assembly, pruning,
 * logging, persistence, summarization) are middleware units hooked around
 * the core LLM<->tool cycle in loop.ts. The core stays a pure cycle; every
 * other responsibility is a middleware that implements only the hooks it
 * needs (interface segregation) and receives its dependencies through a
 * factory (dependency inversion).
 */
import type { ChatMessage } from "./llm.js";
import type { Tool } from "../tools/index.js";
import type { CampaignState } from "../store/state.js";
import type { EventBus } from "../events/bus.js";

/** One executed tool call, as recorded in the transcript and TurnOutcome.
 * `by` names the actor: the narrating Warden (the default, and what older
 * saves implicitly are) or the bookkeeper that applied the call afterwards. */
export interface ToolCallRecord {
  name: string;
  args: string;
  result: string;
  by?: "warden" | "bookkeeper";
}

/**
 * The working object of a single player turn. `assemble` hooks build
 * `messages`; the core cycle appends to it and fills `toolLog`/`narration`;
 * `finalize` hooks commit the result.
 */
export interface TurnContext {
  state: CampaignState;
  /** The player's input for this turn. */
  input: string;
  /** The message list sent to the LLM; middleware may rewrite it in `assemble`. */
  messages: ChatMessage[];
  tools: Map<string, Tool>;
  toolLog: ToolCallRecord[];
  /** The final narration (set by the core before `finalize` runs). */
  narration: string;
  /** LLM rounds used by the cycle so far (set by the core). */
  rounds: number;
  /**
   * The number of the turn just recorded — set by the transcript recorder
   * in its finalize hook. Downstream middleware (persister, events) must
   * read this instead of re-deriving "state.turn - 1", which silently
   * misreports when the recorder has not run.
   */
  turnNumber?: number | undefined;
  /**
   * True when a bookkeeper model owns state bookkeeping: the ledger tools are
   * hidden from the Warden and the persona prompt uses the split variant.
   * Copied from ToolContext by the loop; read by context assembly and the
   * bookkeeper middleware.
   */
  splitBookkeeping?: boolean | undefined;
  /** The session's event bus, when one is attached; middleware emits here. */
  events?: EventBus | undefined;
}

/**
 * A middleware unit. Every hook is optional — implement only what the
 * concern needs. Hooks run in pipeline order; `finalize` runs only after
 * the narration is final, and a throwing hook aborts the remaining hooks.
 */
export interface TurnMiddleware {
  /** Identifies the unit in debug output. */
  name: string;
  /**
   * Build or rewrite `ctx.messages` before the first LLM call — context
   * assembly, transcript pruning, memory retrieval.
   */
  assemble?: (ctx: TurnContext) => Promise<void> | void;
  /** Runs before each LLM round, including the forced-narration round. */
  beforeRound?: (ctx: TurnContext, round: number) => Promise<void> | void;
  /** Runs after each tool execution with its serialized result. */
  afterToolCall?: (ctx: TurnContext, call: ToolCallRecord) => Promise<void> | void;
  /**
   * Runs once the narration is final, in pipeline order — recording,
   * summarization, autosave. Mutates state; nothing here can change the
   * narration anymore.
   */
  finalize?: (ctx: TurnContext) => Promise<void> | void;
}

/** Invoke an optional hook on every middleware that defines it, in order. */
export async function runHook<K extends "assemble" | "finalize">(
  middlewares: TurnMiddleware[],
  hook: K,
  ctx: TurnContext,
): Promise<void> {
  for (const m of middlewares) {
    const fn = m[hook];
    if (fn) await fn(ctx);
  }
}

/** Invoke `beforeRound` on every middleware that defines it, in order. */
export async function runBeforeRound(
  middlewares: TurnMiddleware[],
  ctx: TurnContext,
  round: number,
): Promise<void> {
  for (const m of middlewares) {
    if (m.beforeRound) await m.beforeRound(ctx, round);
  }
}

/** Invoke `afterToolCall` on every middleware that defines it, in order. */
export async function runAfterToolCall(
  middlewares: TurnMiddleware[],
  ctx: TurnContext,
  call: ToolCallRecord,
): Promise<void> {
  for (const m of middlewares) {
    if (m.afterToolCall) await m.afterToolCall(ctx, call);
  }
}
