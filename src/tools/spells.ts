/**
 * The spell tool: the Warden names the spell and the parameters its text
 * calls for; the engine owns the slot, the concentration rule, the d20, and
 * the damage. Every number in the result came from a roll made here — the
 * model chooses the dice the spell's text gives, never the result.
 *
 * Two resolution shapes, and a spell is one or the other (or neither):
 *   - a spell attack: d20 + proficiency + the ability modifier, crit on 20;
 *   - a saving throw: rollSave, then damage, halved when the spell says so.
 * Cantrips spend no slot; a leveled spell spends one, and an upcast is
 * allowed only when the pack's entry carries `higherLevel` text.
 */
import type { Tool } from "./index.js";
import { logDice } from "./index.js";
import { ToolError } from "./errors.js";
import { ABILITY_KEYS } from "../engine/character.js";
import { cannotActReason, isAbilityKey } from "../engine/conditions.js";
import {
  concentrate,
  consumeSlot,
  planCast,
  resolveSpellAttack,
  resolveSpellSave,
  slotSummary,
  spellAttackBonus,
} from "../engine/spells.js";
import { findMonster, findSpell } from "../content/srd.js";
import { resolveTarget } from "./combat.js";

export const castSpell: Tool = {
  spec: {
    name: "cast_spell",
    description:
      "Cast one spell for the player character. Pass the spell (name or pack id), the slot level if the spell is " +
      "leveled (an upcast must be supported by its text), and — from the spell's own text — either a spell attack " +
      "(attackAbility: the engine rolls d20 + proficiency + that ability modifier, crit on 20) or the target's " +
      "saving throw (saveAbility + dc, and halfOnSave when the text says half damage on a success), plus " +
      "damageDice/damageMod/damageType. The engine spends the slot, enforces one concentration spell at a time, " +
      "applies the damage, and logs every roll. Narrate the result it returns — never a number of your own.",
    parameters: {
      type: "object",
      properties: {
        spell: { type: "string", description: "spell name or pack id, e.g. 'fire bolt', 'cure wounds'" },
        slotLevel: {
          type: "integer",
          description: "slot to spend (level 1-9); omit to use the spell's own level; cantrips never take one",
        },
        target: { type: "string", description: "the creature the spell resolves against, if any" },
        attackAbility: {
          type: "string",
          enum: [...ABILITY_KEYS],
          description: "spell attack only: the ability the spell attacks with (usually int, wis or cha)",
        },
        saveAbility: {
          type: "string",
          enum: [...ABILITY_KEYS],
          description: "saving-throw spell only: the ability the target saves with",
        },
        dc: { type: "integer", description: "saving-throw spell only: the save DC" },
        halfOnSave: { type: "boolean", description: "saving-throw spells that deal half damage on a success" },
        damageDice: { type: "string", description: "the damage dice the spell's text gives, e.g. '8d6'" },
        damageMod: { type: "number", description: "flat damage modifier (default 0)" },
        damageType: { type: "string", description: "e.g. fire, radiant, slashing" },
      },
      required: ["spell"],
    },
  },
  async run(args, ctx) {
    const sheet = ctx.state.character;
    if (!sheet) throw new ToolError("no character yet — create the character with set_character first", "invalid_operation");

    const spell = await findSpell(String(args.spell ?? ""));
    if (!spell) throw new ToolError(`no SRD spell named '${String(args.spell)}' — check the name with rules_lookup`, "not_found");

    // A creature that cannot act cannot cast (incapacitated and friends).
    const blocked = cannotActReason(sheet.conditions);
    if (blocked) throw new ToolError(`${sheet.name} cannot cast — ${blocked}`, "invalid_operation");

    const requested = args.slotLevel === undefined ? undefined : Number(args.slotLevel);
    if (requested !== undefined && !Number.isInteger(requested)) {
      throw new ToolError(`slotLevel must be an integer 1..9, got ${String(args.slotLevel)}`, "invalid_args");
    }
    let plan;
    try {
      plan = planCast(spell, requested, sheet.slots);
    } catch (err) {
      throw new ToolError((err as Error).message, "invalid_operation");
    }

    const attackAbility = args.attackAbility === undefined ? undefined : String(args.attackAbility).trim().toLowerCase();
    const saveAbility = args.saveAbility === undefined ? undefined : String(args.saveAbility).trim().toLowerCase();
    if (attackAbility !== undefined && !isAbilityKey(attackAbility)) {
      throw new ToolError(`attackAbility must be one of: ${ABILITY_KEYS.join(", ")}`, "invalid_args");
    }
    if (saveAbility !== undefined && !isAbilityKey(saveAbility)) {
      throw new ToolError(`saveAbility must be one of: ${ABILITY_KEYS.join(", ")}`, "invalid_args");
    }
    if (attackAbility && saveAbility) {
      throw new ToolError("a spell resolves as a spell attack or against a save, not both", "invalid_args");
    }
    const dc = args.dc === undefined ? undefined : Number(args.dc);
    if (saveAbility !== undefined && (dc === undefined || !Number.isInteger(dc) || dc < 1)) {
      throw new ToolError("a saving-throw spell needs dc: a positive integer (10 + the caster's own bonus)", "invalid_args");
    }
    if (dc !== undefined && saveAbility === undefined) {
      throw new ToolError("dc only applies with saveAbility — a spell attack rolls against AC", "invalid_args");
    }
    const damageDice = args.damageDice === undefined ? undefined : String(args.damageDice).trim();
    if (attackAbility && !damageDice) {
      throw new ToolError("a spell attack needs damageDice: the dice the spell's text gives", "invalid_args");
    }
    const damageMod = args.damageMod === undefined ? 0 : Number(args.damageMod);
    if (!Number.isFinite(damageMod)) throw new ToolError(`damageMod must be a number, got ${String(args.damageMod)}`, "invalid_args");
    const damageType = args.damageType === undefined ? "damage" : String(args.damageType);

    const targetName = args.target === undefined ? "" : String(args.target).trim();
    const target = targetName ? await resolveTarget(ctx.state, targetName) : undefined;
    if (damageDice && !target) {
      throw new ToolError("damage needs a target: pass the creature the spell resolves against", "invalid_args");
    }

    // ---------- resolve ----------
    let attackResult: ReturnType<typeof resolveSpellAttack> | undefined;
    let saveResult: ReturnType<typeof resolveSpellSave> | undefined;

    if (attackAbility && target) {
      attackResult = resolveSpellAttack(
        {
          toHit: spellAttackBonus(sheet, attackAbility),
          spellName: spell.name,
          targetAc: target.ac,
          targetHp: target.hp,
          damageDice: damageDice!,
          damageMod,
          damageType,
          targetUnconscious: target.hp.current === 0,
          attackerConditions: sheet.conditions,
          targetConditions: target.sheet?.conditions ?? target.entity?.conditions ?? [],
        },
        ctx.rng,
      );
      if (attackResult.attackRecord) {
        logDice(ctx, attackResult.attackRecord.expression, `spell attack: ${spell.name} vs ${target.label}`, attackResult.attackRecord.dice, attackResult.attackRecord.total);
      }
      if (attackResult.hit && attackResult.damageRecord) {
        logDice(ctx, attackResult.damageRecord.expression, `spell damage: ${spell.name}`, attackResult.damageRecord.dice, attackResult.damageRecord.total);
      }
      if (attackResult.hit && attackResult.damage !== undefined) {
        const hp = target.sheet?.hp ?? target.entity?.hp;
        if (hp) hp.current = attackResult.hpAfter!;
      }
    } else if (saveAbility && target) {
      const monsterSaves = target.sheet
        ? { sheet: target.sheet, proficient: target.sheet.saves.includes(saveAbility), conditions: target.sheet.conditions }
        : {
            // An entity saves on its statblock's scores, without proficiency.
            sheet: target.entity?.statblock
              ? await statblockSheet(target.entity.statblock)
              : { abilities: sheet.abilities, proficiencyBonus: 0 },
            proficient: false,
            conditions: target.entity?.conditions ?? [],
          };
      saveResult = resolveSpellSave(
        {
          ability: saveAbility,
          dc: dc!,
          sheet: monsterSaves.sheet,
          proficient: monsterSaves.proficient,
          conditions: monsterSaves.conditions,
          damageDice,
          damageMod,
          halfOnSuccess: args.halfOnSave === true,
          targetHp: target.hp,
        },
        ctx.rng,
      );
      const save = saveResult.save;
      if (save.rolls.length > 0) {
        logDice(ctx, save.expression, `save vs ${spell.name} (${target.label})`, save.rolls, save.total);
      }
      if (saveResult.damageRecord) {
        logDice(ctx, saveResult.damageRecord.expression, `spell damage: ${spell.name}`, saveResult.damageRecord.dice, saveResult.damageRecord.total);
      }
      if (saveResult.hpAfter !== undefined && saveResult.damage) {
        const hp = target.sheet?.hp ?? target.entity?.hp;
        if (hp) hp.current = saveResult.hpAfter;
      }
    }

    // ---------- commit: slot and concentration ----------
    const concentration = concentrate(sheet.concentration, spell);
    sheet.concentration = concentration.concentration;
    if (!plan.isCantrip) sheet.slots = consumeSlot(sheet.slots, plan.slotLevel);

    return {
      json: {
        spell: spell.name,
        spellLevel: plan.spellLevel,
        slotLevel: plan.isCantrip ? "cantrip" : plan.slotLevel,
        ...(plan.upcast ? { upcastLevels: plan.upcast } : {}),
        slotsRemaining: slotSummary(sheet.slots) || "none",
        ...(spell.concentration ? { concentrating: spell.id } : {}),
        ...(concentration.replaced ? { concentrationReplaced: concentration.replaced } : {}),
        ...(target ? { target: target.label } : {}),
        ...(attackResult ? { attack: attackResult } : {}),
        ...(saveResult ? { save: saveResult.save, ...(saveResult.damageRecord ? { damage: saveResult.damage, damageRecord: saveResult.damageRecord } : {}) } : {}),
        ...(target && (attackResult?.hpAfter !== undefined || saveResult?.hpAfter !== undefined)
          ? { hpAfter: attackResult?.hpAfter ?? saveResult?.hpAfter, hpMax: target.hp.max }
          : {}),
        spellText: spell.description,
        ...(spell.higherLevel ? { higherLevel: spell.higherLevel } : {}),
      },
    };
  },
};

/** An entity's statblock as the sheet shape a save needs. */
async function statblockSheet(id: string): Promise<{ abilities: { str: number; dex: number; con: number; int: number; wis: number; cha: number }; proficiencyBonus: number }> {
  const monster = await findMonster(id);
  if (!monster) throw new ToolError(`unknown statblock '${id}'`, "not_found");
  return { abilities: monster.abilities, proficiencyBonus: 0 };
}

/** The spell toolset. */
export function buildSpellTools(): Map<string, Tool> {
  return new Map([[castSpell.spec.name, castSpell]]);
}
