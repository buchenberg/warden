/**
 * The DM's screen: tool definitions the Warden may call. Tools are the only
 * way the Warden touches state or produces numbers.
 */
import { rollExpression, type RollBreakdown } from "../engine/dice.js";
import type { CampaignState, DiceLogEntry } from "../store/state.js";

/** JSON-schema description sent to the LLM. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  json: unknown; // returned to the model as tool result JSON
}

export interface ToolContext {
  state: CampaignState;
}

export interface Tool {
  spec: ToolSpec;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}

function formatRoll(roll: RollBreakdown): string {
  const parts: string[] = [];
  if (roll.dice.length) parts.push(roll.dice.join(", "));
  if (roll.dropped.length) parts.push(`dropped: ${roll.dropped.join(", ")}`);
  if (roll.modifier) parts.push(`modifier: ${roll.modifier > 0 ? "+" : ""}${roll.modifier}`);
  return `${roll.expression} → [${parts.join(" | ")}] total ${roll.total}`;
}

const rollDice: Tool = {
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
      return { ok: false, json: { error: `invalid dice expression '${expression}': ${(err as Error).message}` } };
    }
    const entry: DiceLogEntry = {
      turn: ctx.state.turn,
      expression: roll.expression,
      reason,
      total: roll.total,
      rolls: roll.dice,
    };
    ctx.state.diceLog.push(entry);
    return { ok: true, json: { ...entry, formatted: formatRoll(roll) } };
  },
};

/** Milestone-1 toolset. Grows each milestone: rules_lookup, entities, scene, memory. */
export function buildTools(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  for (const tool of [rollDice]) tools.set(tool.spec.name, tool);
  return tools;
}
