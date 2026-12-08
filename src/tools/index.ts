/**
 * The DM's screen: tool definitions the Warden may call. Tools are the only
 * way the Warden touches state or produces numbers.
 *
 * Error contract: a tool's run() either returns a successful ToolResult or
 * throws ToolError (see errors.ts). dispatchTool() is the single place that
 * catches failures and serializes them for the model — including
 * argument-parse failures, which are the caller's fault, not the tool's.
 */
import { rollExpression, type RollBreakdown } from "../engine/dice.js";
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
  events?: EventBus;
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
 * Execute one tool call for the agent loop: parse the arguments, run the
 * tool, and reduce every failure to a single wire shape
 * `{ ok: false, error, code }`. Argument-parse failures are attributed to
 * the call, not the tool.
 */
export async function dispatchTool(
  tools: Map<string, Tool>,
  call: { name: string; args: string },
  ctx: ToolContext,
): Promise<ToolDispatchResult> {
  const tool = tools.get(call.name);
  if (!tool) {
    return { ok: false, json: { error: `unknown tool: ${call.name}` } };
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
    return { ok: true, json: result.json };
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

function formatRoll(roll: RollBreakdown): string {
  const parts: string[] = [];
  if (roll.dice.length) parts.push(roll.dice.join(", "));
  if (roll.dropped.length) parts.push(`dropped: ${roll.dropped.join(", ")}`);
  if (roll.modifier) parts.push(`modifier: ${roll.modifier > 0 ? "+" : ""}${roll.modifier}`);
  return `${roll.expression} → [${parts.join(" | ")}] total ${roll.total}`;
}

/** Roll dice — the only source of randomness in warden. */
export const rollDice: Tool = {
  spec: {
    name: "roll_dice",
    description:
      "Roll dice. Use for every check, attack, save, damage, or random table. " +
      "Never invent a roll result: if a roll is needed, call this tool first, then narrate its actual result. " +
      "Supports expressions like '1d20+5', '2d6', '4d6kh3' (keep highest 3), '1d20-2+1d4'.",
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string", description: "Dice expression, e.g. '1d20+3'" },
        reason: { type: "string", description: "Why the roll is made, e.g. 'perception check'" },
      },
      required: ["expression", "reason"],
    },
  },
  run(args, ctx) {
    const expression = String(args.expression ?? "");
    const reason = String(args.reason ?? "unnamed roll");
    let roll: RollBreakdown;
    try {
      roll = rollExpression(expression);
    } catch (err) {
      throw new ToolError(`invalid dice expression '${expression}': ${(err as Error).message}`, "invalid_args");
    }
    const entry: DiceLogEntry = {
      turn: ctx.state.turn,
      expression: roll.expression,
      reason,
      total: roll.total,
      rolls: roll.dice,
    };
    ctx.state.diceLog.push(entry);
    ctx.events?.emit("dice:rolled", entry);
    return { json: { ...entry, formatted: formatRoll(roll) } };
  },
};
