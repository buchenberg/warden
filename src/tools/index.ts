/**
 * The DM's screen: tool definitions the Warden may call. Tools are the only
 * way the Warden touches state or produces numbers.
 *
 * Error contract: a tool's run() either returns a successful ToolResult or
 * throws ToolError (see errors.ts). dispatchTool() is the single place that
 * catches failures and serializes them for the model — including
 * argument-parse failures, which are the caller's fault, not the tool's.
 */
import { rollExpression, type Rng, type RollBreakdown } from "../engine/dice.js";
import { resolveCheckName } from "../engine/skills.js";
import type { CampaignState, DiceLogEntry } from "../store/state.js";
import type { EventBus } from "../events/bus.js";
import { ToolError } from "./errors.js";

/** JSON-schema description sent to the LLM. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** A tool's success result — the payload returned to the model. */
export interface ToolResult {
  json: unknown;
}

export interface ToolContext {
  state: CampaignState;
  /** Present when a session is attached; tools emit domain events here. */
  events?: EventBus | undefined;
  /**
   * Random source for every roll a tool makes (injectable for reproducible
   * tests and sessions). Defaults to Math.random.
   */
  rng?: Rng | undefined;
  /**
   * True when a bookkeeper model owns state bookkeeping: the loop hides the
   * ledger tools from the Warden and the persona prompt uses the split
   * variant. Tools themselves do not behave differently.
   */
  splitBookkeeping?: boolean | undefined;
}

export interface Tool {
  spec: ToolSpec;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}

/** What dispatchTool hands back for one tool call, ready to serialize. */
export interface ToolDispatchResult {
  ok: boolean;
  json: unknown;
}

/**
 * A serialized result larger than this comes back as one page: the head,
 * the full size, and a note to narrow the call. Tools that can be large
 * should page themselves (rules_lookup returns an index and a detail
 * entry); this is the backstop for anything else.
 */
export const MAX_RESULT_CHARS = 4_000;

function page(json: unknown): unknown {
  const text = JSON.stringify(json);
  if (text.length <= MAX_RESULT_CHARS) return json;
  return {
    truncated: true,
    chars: text.length,
    note: `result too large for one page (${text.length} chars; limit ${MAX_RESULT_CHARS}) — narrow the call (a more specific name or query) to get a whole entry`,
    head: text.slice(0, MAX_RESULT_CHARS),
  };
}

/**
 * Execute one tool call for the agent loop: parse the arguments, run the
 * tool, and reduce every failure to a single wire shape
 * `{ ok: false, error, code }`. Argument-parse failures are attributed to
 * the call, not the tool.
 *
 * `tools` is what may run; `announce` (default: the same map) is what an
 * unknown-tool error lists as available — the loop passes the tools loaded
 * for the current phase, so the model is never pointed at an unloaded tool.
 */
export async function dispatchTool(
  tools: Map<string, Tool>,
  call: { name: string; args: string },
  ctx: ToolContext,
  announce: Map<string, Tool> = tools,
): Promise<ToolDispatchResult> {
  const tool = tools.get(call.name);
  if (!tool) {
    // Name the alternatives: a model that guessed a tool name can recover
    // in one round instead of guessing again.
    return {
      ok: false,
      json: { error: `unknown tool: ${call.name}. available: ${[...announce.keys()].join(", ")}` },
    };
  }
  let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.args || "{}");
    } catch (err) {
      return {
        ok: false,
        json: {
          error: `invalid arguments for ${call.name}: not valid JSON (${(err as Error).message})`,
          code: "invalid_args",
        },
      };
    }
  try {
    const result = await tool.run(args, ctx);
    return { ok: true, json: page(result.json) };
  } catch (err) {
    if (err instanceof ToolError) {
      return { ok: false, json: { error: err.message, code: err.code } };
    }
    return {
      ok: false,
      json: { error: `tool ${call.name} failed: ${(err as Error).message}`, code: "internal" },
    };
  }
}

/**
 * The single audit path for rolls: append to the campaign dice log and emit
 * dice:rolled. Every roll — roll_dice, initiative, attacks, death saves —
 * goes through here, so diceLog is a complete record of every number the
 * Warden ever narrated.
 */
export function logDice(
  ctx: ToolContext,
  expression: string,
  reason: string,
  rolls: number[],
  total: number,
): void {
  const entry: DiceLogEntry = { turn: ctx.state.turn, expression, reason, total, rolls };
  ctx.state.diceLog.push(entry);
  ctx.events?.emit("dice:rolled", entry);
}

function formatRoll(roll: RollBreakdown): string {
  const parts: string[] = [];
  if (roll.dice.length) parts.push(roll.dice.join(", "));
  if (roll.dropped.length) parts.push(`dropped: ${roll.dropped.join(", ")}`);
  if (roll.modifier) parts.push(`modifier: ${roll.modifier > 0 ? "+" : ""}${roll.modifier}`);
  return `${roll.expression} → [${parts.join(" | ")}] total ${roll.total}`;
}

/** The most recent diceLog entry (the one logDice just appended). */
function lastLogged(ctx: ToolContext): DiceLogEntry {
  return ctx.state.diceLog[ctx.state.diceLog.length - 1]!;
}

/** Roll dice — the only source of randomness in warden. */
export const rollDice: Tool = {
  spec: {
    name: "roll_dice",
    description:
      "Roll dice for any check, save, damage roll, or random table — call it first, then narrate the " +
      "actual result; never invent a number. In structured combat, attacks go through the attack tool. " +
      "Expressions like '1d20+5', '2d6', '4d6kh3' (keep highest 3), '1d20-2+1d4'.",
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string", description: "e.g. '1d20+3'" },
        reason: { type: "string", description: "what the roll is for, e.g. 'perception check'" },
      },
      required: ["expression", "reason"],
    },
  },
  run(args, ctx) {
    const expression = String(args.expression ?? "");
    const reason = String(args.reason ?? "unnamed roll");
    let roll: RollBreakdown;
    try {
      roll = rollExpression(expression, ctx.rng);
    } catch (err) {
      // A model that puts the skill's name where the dice go is pointed at
      // the tool that wants exactly that.
      const named = resolveCheckName(expression);
      if (named) {
        throw new ToolError(
          `'${expression}' is a ${named.kind} name, not a dice expression — call skill_check with {"skill":"${named.name}"} instead`,
          "invalid_args",
        );
      }
      throw new ToolError(`invalid dice expression '${expression}': ${(err as Error).message}`, "invalid_args");
    }
    logDice(ctx, roll.expression, reason, roll.dice, roll.total);
    return { json: { ...lastLogged(ctx), formatted: formatRoll(roll) } };
  },
};
