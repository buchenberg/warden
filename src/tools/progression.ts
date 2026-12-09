/**
 * Progression tools: rests and experience. Both are rules the player earns
 * rather than narrates — the engine rolls the hit dice, restores the slots,
 * and levels the sheet up, and the tool reports every change it made.
 */
import type { Tool, ToolContext } from "./index.js";
import { logDice } from "./index.js";
import { ToolError } from "./errors.js";
import { abilityModifier, applyHpDelta, CLASS_HIT_DICE } from "../engine/character.js";
import { restoreSlots, slotSummary } from "../engine/spells.js";
import { awardExperience, type LevelUpResult } from "../engine/levels.js";
import { rollExpression, type Rng } from "../engine/dice.js";

/** Conditions a long rest does not remove. Exhaustion is not modeled (gap 19). */
const LONG_REST_PERSISTS: readonly string[] = [];

const rest: Tool = {
  spec: {
    name: "rest",
    description:
      "Take a rest. 'short': spend hit dice — each die heals its class hit die + CON modifier (at least 1 HP); " +
      "pass hitDice to spend more than one. 'long': full HP, every spell slot, all hit dice halved back, " +
      "concentration and conditions cleared — at most once per turn. The engine rolls and applies it; " +
      "narrate the numbers it returns.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["short", "long"] },
        hitDice: { type: "integer", description: "short rest only: how many hit dice to spend (default 1)" },
      },
      required: ["kind"],
    },
  },
  run(args, ctx) {
    const sheet = ctx.state.character;
    if (!sheet) throw new ToolError("no character yet — create the character with set_character first", "invalid_operation");
    const kind = String(args.kind ?? "").trim().toLowerCase();
    if (kind !== "short" && kind !== "long") {
      throw new ToolError(`kind must be 'short' or 'long', got '${kind}'`, "invalid_args");
    }

    if (kind === "short") {
      const conMod = abilityModifier(sheet.abilities.con);
      const hitDie = CLASS_HIT_DICE[sheet.class] ?? 8;
      const available = Math.max(0, sheet.hitDice.total - sheet.hitDice.used);
      const spend = args.hitDice === undefined ? 1 : Number(args.hitDice);
      if (!Number.isInteger(spend) || spend < 1) {
        throw new ToolError(`hitDice must be a positive integer, got ${String(args.hitDice)}`, "invalid_args");
      }
      if (spend > available) {
        throw new ToolError(
          `only ${available} of ${sheet.hitDice.total} hit dice left; a long rest gives half of them back`,
          "invalid_operation",
        );
      }
      const rolls: { die: number; healed: number }[] = [];
      let healed = 0;
      for (let i = 0; i < spend; i++) {
        healed += rollHitDie(ctx.rng, hitDie, conMod, sheet.name, ctx, rolls);
      }
      const before = sheet.hp.current;
      const after = applyHpDelta(sheet.hp, healed);
      sheet.hp.current = after.current;
      sheet.hitDice.used += spend;
      return {
        json: {
          kind: "short",
          hitDiceSpent: spend,
          hitDice: sheet.hitDice,
          rolls,
          healed: after.current - before,
          hp: sheet.hp,
          ...(healed > after.current - before ? { note: "healing beyond max HP was wasted" } : {}),
        },
      };
    }

    // Long rest: refuses a second one in the same turn — there is no day clock
    // to enforce "once per day" against (gap 18).
    if (ctx.state.lastLongRestTurn === ctx.state.turn) {
      throw new ToolError(
        "the character already took a long rest this turn; a long rest is a night's sleep, not a pause",
        "invalid_operation",
      );
    }
    const changes: string[] = [];
    const hpGain = sheet.hp.max - sheet.hp.current;
    if (hpGain > 0) {
      sheet.hp.current = applyHpDelta(sheet.hp, hpGain).current;
      changes.push(`hp +${hpGain} → ${sheet.hp.current}/${sheet.hp.max}`);
    }
    const slotsBefore = slotSummary(sheet.slots);
    sheet.slots = restoreSlots(sheet.slots);
    if (slotsBefore) changes.push(`slots restored: ${slotSummary(sheet.slots)}`);
    if (sheet.concentration) {
      changes.push(`concentration ended: ${sheet.concentration.spell}`);
      sheet.concentration = null;
    }
    const cleared = sheet.conditions.filter((c) => !LONG_REST_PERSISTS.includes(c));
    if (cleared.length) {
      sheet.conditions = sheet.conditions.filter((c) => LONG_REST_PERSISTS.includes(c));
      changes.push(`conditions cleared: ${cleared.join(", ")}`);
    }
    const regained = Math.min(sheet.hitDice.used, Math.max(1, Math.floor(sheet.hitDice.total / 2)));
    if (regained > 0) {
      sheet.hitDice.used -= regained;
      changes.push(`hit dice +${regained} → ${sheet.hitDice.total - sheet.hitDice.used}/${sheet.hitDice.total}`);
    }
    ctx.state.lastLongRestTurn = ctx.state.turn;
    return {
      json: { kind: "long", changes, hp: sheet.hp, hitDice: sheet.hitDice, slots: slotSummary(sheet.slots) || "none", conditions: sheet.conditions },
    };
  },
};

/** Roll one hit die; returns the HP it healed and records the die for the audit trail. */
function rollHitDie(
  rng: Rng | undefined,
  hitDie: number,
  conMod: number,
  name: string,
  ctx: ToolContext,
  rolls: { die: number; healed: number }[],
): number {
  const roll = rollExpression(`1d${hitDie}`, rng);
  const healed = Math.max(1, roll.total + conMod);
  logDice(ctx, roll.expression, `short rest hit die (${name})`, roll.dice, roll.total);
  rolls.push({ die: roll.total, healed });
  return healed;
}

const awardXp: Tool = {
  spec: {
    name: "award_xp",
    description:
      "Award experience for what the player overcame; the characters level up the moment a threshold is crossed " +
      "(SRD thresholds: 300 for level 2, 900 for level 3…). A level raises proficiency, HP (hit die average + CON), " +
      "hit dice and spell slots. Pass the amount the encounter or milestone is worth; narrate every change it reports.",
    parameters: {
      type: "object",
      properties: {
        amount: { type: "integer", description: "experience points to award" },
        reason: { type: "string", description: "what earned it, for the record" },
      },
      required: ["amount"],
    },
  },
  run(args, ctx) {
    const sheet = ctx.state.character;
    if (!sheet) throw new ToolError("no character yet — create the character with set_character first", "invalid_operation");
    const amount = Number(args.amount);
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new ToolError(`amount must be a positive integer, got ${String(args.amount)}`, "invalid_args");
    }
    let result: LevelUpResult;
    try {
      result = awardExperience(sheet, amount);
    } catch (err) {
      throw new ToolError((err as Error).message, "invalid_args");
    }
    return {
      json: {
        ...(typeof args.reason === "string" && args.reason.trim() ? { reason: args.reason.trim() } : {}),
        xpGained: amount,
        xp: result.xp,
        level: result.level,
        levelsGained: result.levelsGained,
        nextLevelXp: result.nextLevelXp,
        changes: result.changes.flatMap((c) => c.notes),
        hp: sheet.hp,
        proficiencyBonus: sheet.proficiencyBonus,
        slots: slotSummary(sheet.slots) || "none",
        hitDice: sheet.hitDice,
      },
    };
  },
};

/** The progression toolset: rests and experience. */
export function buildProgressionTools(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  for (const tool of [rest, awardXp]) tools.set(tool.spec.name, tool);
  return tools;
}
