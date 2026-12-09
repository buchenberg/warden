/**
 * Condition tools: apply and clear one condition on the character or a
 * tracked entity, validated against the canonical SRD registry
 * (engine/conditions.ts). Nothing else may write a free-text condition —
 * update_entity validates its condition lists against the same registry —
 * because an invented condition would be a standing lie in the state excerpt
 * and would silently match no mechanical effect.
 */
import type { CampaignState } from "../store/state.js";
import type { Tool } from "./index.js";
import { ToolError } from "./errors.js";
import { canonicalConditionId, conditionIds, CONDITION_EFFECTS } from "../engine/conditions.js";
import { findEntity } from "../store/lookup.js";

const CONDITION_PARAM = {
  type: "string",
  description: `canonical SRD condition id, e.g. 'prone', 'poisoned', 'restrained'`,
};

interface Holder {
  label: string;
  conditions: string[];
  /** Where the condition lives, for the tool result. */
  kind: "character" | "entity";
}

function holderFor(state: CampaignState, target: string | undefined): Holder {
  if (!target || !target.trim()) {
    if (!state.character) {
      throw new ToolError("no character yet — create the character with set_character first", "invalid_operation");
    }
    return { label: state.character.name, conditions: state.character.conditions, kind: "character" };
  }
  const found = findEntity(state, target);
  if (found.sheet) return { label: found.sheet.name, conditions: found.sheet.conditions, kind: "character" };
  if (found.entity) {
    found.entity.conditions ??= [];
    return { label: found.entity.name, conditions: found.entity.conditions, kind: "entity" };
  }
  throw new ToolError(`no tracked character or entity named '${target.trim()}'`, "not_found");
}

function conditionFrom(args: Record<string, unknown>): string {
  const raw = String(args.condition ?? "");
  const id = canonicalConditionId(raw);
  if (!id) {
    throw new ToolError(
      `unknown condition '${raw}'. Conditions: ${conditionIds().join(", ")}.`,
      "invalid_args",
    );
  }
  return id;
}

export const setCondition: Tool = {
  spec: {
    name: "set_condition",
    description:
      "Apply one canonical SRD condition. The engine enforces what it does to rolls: blinded, frightened and " +
      "poisoned change attack/check rolls; prone, restrained, invisible, stunned, paralyzed and petrified change " +
      "attacks against the creature; incapacitated, paralyzed, stunned, petrified and unconscious stop it acting; " +
      "a melee hit on a paralyzed, petrified or unconscious creature is a critical hit.",
    parameters: {
      type: "object",
      properties: {
        condition: CONDITION_PARAM,
        target: { type: "string", description: "who has it; default the player character" },
      },
      required: ["condition"],
    },
  },
  run(args, ctx) {
    const id = conditionFrom(args);
    const holder = holderFor(ctx.state, args.target === undefined ? undefined : String(args.target));
    if (holder.conditions.includes(id)) {
      return {
        json: { target: holder.label, condition: id, changes: [], conditions: holder.conditions, note: `${id} was already in force` },
      };
    }
    holder.conditions.push(id);
    const effects = CONDITION_EFFECTS[id]!;
    return {
      json: {
        target: holder.label,
        condition: id,
        changes: [`condition: ${id}`],
        conditions: holder.conditions,
        ...(effects.note ? { notModeled: effects.note } : {}),
      },
    };
  },
};

export const clearCondition: Tool = {
  spec: {
    name: "clear_condition",
    description:
      "End one condition on the character or a tracked entity (the effect expired, the save succeeded, the " +
      "grappler let go). A long rest clears every condition the sheet records.",
    parameters: {
      type: "object",
      properties: {
        condition: CONDITION_PARAM,
        target: { type: "string", description: "who has it; default the player character" },
      },
      required: ["condition"],
    },
  },
  run(args, ctx) {
    const id = conditionFrom(args);
    const holder = holderFor(ctx.state, args.target === undefined ? undefined : String(args.target));
    if (!holder.conditions.includes(id)) {
      throw new ToolError(`${holder.label} is not ${id}`, "invalid_operation");
    }
    const removed = holder.conditions.filter((c) => c !== id);
    holder.conditions.length = 0;
    holder.conditions.push(...removed);
    return {
      json: { target: holder.label, condition: id, changes: [`condition cleared: ${id}`], conditions: holder.conditions },
    };
  },
};

/** The condition toolset. */
export function buildConditionTools(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  for (const tool of [setCondition, clearCondition]) tools.set(tool.spec.name, tool);
  return tools;
}
