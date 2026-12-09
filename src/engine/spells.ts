/**
 * Spells: slot bookkeeping and casting resolution. The SRD packs carry the
 * spells and their text; this module owns the rules mechanics — what level a
 * spell is, what a slot costs, that only one concentration spell runs at a
 * time, and how a spell attack or a target's save resolves into damage.
 *
 * The engine stays content-free: `SpellLike` is the shape it needs, and the
 * pack's Spell satisfies it structurally. Damage numbers always come from
 * this module's rolls; the caller only chooses the dice the spell's text
 * gives (including upcast scaling, which is not computed here — gap 17).
 */
import { abilityModifier, applyHpDelta, slotsForLevel } from "./character.js";
import { resolveAttack, type AttackOutcome, type RollRecord } from "./combat.js";
import { rollExpression, type Rng } from "./dice.js";
import { rollSave, type SaveResult } from "./saves.js";
import type { RollMode } from "./conditions.js";
import type { AbilityKey } from "./skills.js";
import type { CharacterSheet } from "../store/state.js";

/** The spell-relevant shape of a pack entry (content/srd spells.json). */
export interface SpellLike {
  id: string;
  name: string;
  /** "Cantrip" or "Nth-level", as the pack writes it. */
  level: string;
  concentration: boolean;
  higherLevel?: string | undefined;
}

const ORDINALS: Readonly<Record<string, number>> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5,
  sixth: 6, seventh: 7, eighth: 8, ninth: 9,
};

/**
 * The slot level a spell occupies: 0 for a cantrip, 1..9 for a leveled
 * spell. Throws on text that is neither.
 */
export function spellLevel(level: string): number {
  const text = level.trim().toLowerCase();
  if (text === "cantrip" || text === "cantrips" || text === "0") return 0;
  const m = /^(\d+)(?:st|nd|rd|th)?(?:-level)?$/.exec(text) ?? /^([a-z]+)-level$/.exec(text);
  if (m) {
    const raw = m[1]!;
    const n = /^\d+$/.test(raw) ? Number(raw) : ORDINALS[raw];
    if (n !== undefined && Number.isInteger(n) && n >= 1 && n <= 9) return n;
  }
  throw new Error(`unreadable spell level '${level}' (expected 'Cantrip' or 'Nth-level')`);
}

export function isCantrip(level: string): boolean {
  return spellLevel(level) === 0;
}

/** Slot capacity and spend, keyed by slot level ("1".."9"). */
export interface SpellSlots {
  max: Record<string, number>;
  used: Record<string, number>;
}

export function remainingSlots(slots: SpellSlots, level: number): number {
  const key = String(level);
  const max = slots.max[key] ?? 0;
  const used = slots.used[key] ?? 0;
  return Math.max(0, max - used);
}

/** "1st 2/2, 2nd 1/3" — compact, for errors and the state excerpt; "" when no slots. */
export function slotSummary(slots: SpellSlots | undefined): string {
  if (!slots) return "";
  const levels = Object.keys(slots.max)
    .filter((k) => (slots.max[k] ?? 0) > 0)
    .sort((a, b) => Number(a) - Number(b));
  if (!levels.length) return "";
  return levels.map((k) => `${k}${ordinalSuffix(Number(k))} ${remainingSlots(slots, Number(k))}/${slots.max[k]}`).join(", ");
}

function ordinalSuffix(n: number): string {
  if (n === 1) return "st";
  if (n === 2) return "nd";
  if (n === 3) return "rd";
  return "th";
}

export interface CastPlan {
  /** The spell's own level: 0 for a cantrip. */
  spellLevel: number;
  /** The slot it will spend: 0 for a cantrip. */
  slotLevel: number;
  /** How many levels above the spell's own level (0 when cast normally). */
  upcast: number;
  isCantrip: boolean;
}

/**
 * Validate a cast and say what it costs. Throws (Error, not ToolError) on:
 * an unreadable spell level, a slot below the spell's level, a slot the
 * character does not have or has spent, or an upcast the spell's text does
 * not support.
 */
export function planCast(spell: SpellLike, requested: number | undefined, slots: SpellSlots): CastPlan {
  const own = spellLevel(spell.level);
  if (own === 0) {
    if (requested !== undefined && requested !== 0) {
      throw new Error(`${spell.name} is a cantrip: it spends no slot (do not pass a slot level)`);
    }
    return { spellLevel: 0, slotLevel: 0, upcast: 0, isCantrip: true };
  }
  const slotLevel = requested ?? own;
  if (!Number.isInteger(slotLevel) || slotLevel < 1 || slotLevel > 9) {
    throw new Error(`slot level must be an integer 1..9, got ${String(requested)}`);
  }
  if (slotLevel < own) {
    throw new Error(`${spell.name} is a level-${own} spell: it needs a level-${own} slot or higher, not level ${slotLevel}`);
  }
  if (slotLevel > own && !spell.higherLevel) {
    throw new Error(`${spell.name} cannot be cast at a higher level: its text has no upcast effect`);
  }
  if (remainingSlots(slots, slotLevel) < 1) {
    const have = slotSummary(slots) || "none";
    throw new Error(`no level-${slotLevel} spell slots left (slots: ${have}); the character must rest`);
  }
  return { spellLevel: own, slotLevel, upcast: slotLevel - own, isCantrip: false };
}

/** Spend one slot of `level`. Pure: returns the new slot state (max unchanged). */
export function consumeSlot(slots: SpellSlots, level: number): SpellSlots {
  const key = String(level);
  if (remainingSlots(slots, level) < 1) throw new Error(`no level-${level} spell slots left`);
  return { max: { ...slots.max }, used: { ...slots.used, [key]: (slots.used[key] ?? 0) + 1 } };
}

/** A long rest: every slot back. */
export function restoreSlots(slots: SpellSlots): SpellSlots {
  return { max: { ...slots.max }, used: {} };
}

/** The slot capacities for a new character level (spent slots carry over). */
export function growthSlotsFor(level: number, cls: string, current: SpellSlots): SpellSlots {
  return { max: slotsForLevel(level, cls), used: { ...current.used } };
}

/** d20 + proficiency + the ability modifier, for a spell attack. */
export function spellAttackBonus(
  sheet: Pick<CharacterSheet, "abilities" | "proficiencyBonus">,
  ability: AbilityKey,
): number {
  return abilityModifier(sheet.abilities[ability]) + sheet.proficiencyBonus;
}

/**
 * One concentration spell at a time: starting a new one ends the old one.
 * Returns the new state and the spell it replaced, if any.
 */
export function concentrate(
  current: { spell: string } | null,
  spell: SpellLike,
): { concentration: { spell: string } | null; replaced?: string } {
  if (!spell.concentration) return { concentration: current };
  const replaced = current && current.spell !== spell.id ? current.spell : undefined;
  return { concentration: { spell: spell.id }, ...(replaced ? { replaced } : {}) };
}

export interface SpellAttackInput {
  toHit: number;
  spellName: string;
  targetAc: number;
  targetHp: { current: number; max: number };
  damageDice: string;
  damageMod: number;
  damageType: string;
  targetUnconscious?: boolean | undefined;
  /** Conditions on the caster and the target — the same matrix as a weapon attack. */
  attackerConditions?: readonly string[] | undefined;
  targetConditions?: readonly string[] | undefined;
  /** An extra advantage/disadvantage source the caller supplies (never a number). */
  mode?: RollMode | undefined;
}

/** A spell attack is an attack: d20 + bonus vs AC, natural 20 crits, damage applies. */
export function resolveSpellAttack(input: SpellAttackInput, rng?: Rng): AttackOutcome {
  return resolveAttack(
    {
      toHit: input.toHit,
      attackName: `${input.spellName} (spell attack)`,
      targetAc: input.targetAc,
      targetUnconscious: input.targetUnconscious ?? false,
      melee: false,
      targetHp: input.targetHp,
      damageDice: input.damageDice,
      damageMod: input.damageMod,
      damageType: input.damageType,
      ...(input.attackerConditions ? { attackerConditions: input.attackerConditions } : {}),
      ...(input.targetConditions ? { targetConditions: input.targetConditions } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
    },
    rng,
  );
}

export interface SpellSaveInput {
  /** The saving throw the spell calls for. */
  ability: AbilityKey;
  dc: number;
  /** The saving creature's sheet shape (abilities + proficiency). */
  sheet: Pick<CharacterSheet, "abilities" | "proficiencyBonus">;
  proficient?: boolean | undefined;
  /** Conditions on the saving creature. */
  conditions?: readonly string[] | undefined;
  /** The spell's damage dice, when it deals any. */
  damageDice?: string | undefined;
  damageMod?: number | undefined;
  /** SRD "half damage on a success" spells: true halves the roll instead of sparing it. */
  halfOnSuccess?: boolean | undefined;
  targetHp?: { current: number; max: number } | undefined;
}

export interface SpellSaveOutcome {
  save: SaveResult;
  /** The damage roll, when the spell dealt damage. */
  damageRecord?: RollRecord;
  /** Damage taken after the save (half or none on a success). */
  damage?: number;
  hpAfter?: number;
}

function withSign(mod: number): string {
  return mod >= 0 ? `+${mod}` : `${mod}`;
}

/**
 * Resolve a spell that calls for a saving throw: the save is rolled, then the
 * damage (if any) is rolled and reduced on a success, and applied through the
 * engine's one HP clamp.
 */
export function resolveSpellSave(input: SpellSaveInput, rng?: Rng): SpellSaveOutcome {
  const save = rollSave(
    {
      ability: input.ability,
      dc: input.dc,
      proficient: input.proficient ?? false,
      sheet: input.sheet,
      ...(input.conditions ? { conditions: input.conditions } : {}),
    },
    rng,
  );
  if (!input.damageDice) return { save };

  const roll = rollExpression(input.damageDice, rng);
  const modifier = input.damageMod ?? 0;
  const rolled = Math.max(0, roll.total + modifier);
  const damage = save.success ? (input.halfOnSuccess ? Math.floor(rolled / 2) : 0) : rolled;
  const outcome: SpellSaveOutcome = {
    save,
    // Same record format as a weapon attack: dice plus the signed modifier.
    damageRecord: { expression: `${roll.expression}${withSign(modifier)}`, dice: roll.dice, total: rolled },
    damage,
  };
  if (input.targetHp) outcome.hpAfter = applyHpDelta(input.targetHp, -damage).current;
  return outcome;
}
