/**
 * Character rules: validation and derived stats. Code-owned — the Warden can
 * only create/modify a sheet through tools that call into this module.
 */
import type { CharacterSheet } from "../store/state.js";
import { resolveCheckName, SKILLS } from "./skills.js";

/** Hit die (max) per class, SRD 5.1. */
export const CLASS_HIT_DICE: Record<string, number> = {
  barbarian: 12,
  bard: 8,
  cleric: 8,
  druid: 8,
  fighter: 10,
  monk: 8,
  paladin: 10,
  ranger: 10,
  rogue: 8,
  sorcerer: 6,
  warlock: 8,
  wizard: 6,
};

export const ABILITY_KEYS = ["str", "dex", "con", "int", "wis", "cha"] as const;

/** Saving-throw proficiencies per class (SRD 5.1), canonical ability keys. */
export const CLASS_SAVE_PROFICIENCIES: Readonly<Record<string, readonly string[]>> = {
  barbarian: ["str", "con"],
  bard: ["dex", "cha"],
  cleric: ["wis", "cha"],
  druid: ["int", "wis"],
  fighter: ["str", "con"],
  monk: ["str", "dex"],
  paladin: ["wis", "cha"],
  ranger: ["str", "dex"],
  rogue: ["dex", "int"],
  sorcerer: ["con", "cha"],
  warlock: ["wis", "cha"],
  wizard: ["int", "wis"],
};

/**
 * Full-caster spell slots per character level (SRD 5.1): one row of slots by
 * slot level 1..9. Half casters and the warlock's pact magic are not modeled
 * (gap 17); a non-caster's sheet simply has no slots.
 */
export const FULL_CASTER_SLOTS: Readonly<Record<number, readonly number[]>> = {
  1: [2],
  2: [3],
  3: [4, 2],
  4: [4, 3],
  5: [4, 3, 2],
  6: [4, 3, 3],
  7: [4, 3, 3, 1],
  8: [4, 3, 3, 2],
  9: [4, 3, 3, 3, 1],
  10: [4, 3, 3, 3, 2],
  11: [4, 3, 3, 3, 2, 1],
  12: [4, 3, 3, 3, 2, 1],
  13: [4, 3, 3, 3, 2, 1, 1],
  14: [4, 3, 3, 3, 2, 1, 1],
  15: [4, 3, 3, 3, 2, 1, 1, 1],
  16: [4, 3, 3, 3, 2, 1, 1, 1],
  17: [4, 3, 3, 3, 2, 1, 1, 1, 1],
  18: [4, 3, 3, 3, 3, 1, 1, 1, 1],
  19: [4, 3, 3, 3, 3, 2, 1, 1, 1],
  20: [4, 3, 3, 3, 3, 2, 2, 1, 1],
};

/** Classes whose slots follow FULL_CASTER_SLOTS. */
export const FULL_CASTER_CLASSES: readonly string[] = ["bard", "cleric", "druid", "sorcerer", "wizard"];

export function isFullCaster(cls: string): boolean {
  return FULL_CASTER_CLASSES.includes(cls.trim().toLowerCase());
}

/**
 * A level's slot capacities keyed by slot level ("1".."9"). Only levels the
 * character actually has appear; a non-caster gets none.
 */
export function slotsForLevel(level: number, cls: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isFullCaster(cls)) return out;
  const l = Math.max(1, Math.min(20, Math.round(level)));
  const row = FULL_CASTER_SLOTS[l] ?? [];
  row.forEach((n, i) => {
    out[String(i + 1)] = n;
  });
  return out;
}

/** XP needed for each character level (SRD 5.1), index = level - 1. */
export const XP_THRESHOLDS: readonly number[] = [
  0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000,
  85000, 100000, 120000, 140000, 165000, 195000, 225000, 265000, 305000, 355000,
];

/** The XP a character of `level` has (the threshold it reached). */
export function xpForLevel(level: number): number {
  const l = Math.max(1, Math.min(20, Math.round(level)));
  return XP_THRESHOLDS[l - 1]!;
}

/** Fixed hit-point gain per level: the average of the hit die (SRD). */
export const HIT_DIE_AVERAGE: Readonly<Record<number, number>> = { 6: 4, 8: 5, 10: 6, 12: 7 };

/** The standard array (SRD 5.1): the scores a sheet gets when none were chosen. */
export const STANDARD_ARRAY: Readonly<Record<(typeof ABILITY_KEYS)[number], number>> = {
  str: 15,
  dex: 14,
  con: 13,
  int: 12,
  wis: 10,
  cha: 8,
};

/**
 * Validate a list of skill proficiencies into canonical names: every
 * entry must name a skill (not a bare ability), duplicates collapse.
 */
export function normalizeSkills(raw: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const entry of raw ?? []) {
    const name = typeof entry === "string" ? entry.trim() : "";
    const check = name ? resolveCheckName(name) : undefined;
    if (!check || check.kind !== "skill") {
      throw new Error(
        `unknown skill '${String(entry)}'; skills: ${Object.keys(SKILLS).join(", ")}`,
      );
    }
    if (!out.includes(check.name)) out.push(check.name);
  }
  return out;
}

export function abilityModifier(score: number): number {
  return Math.floor((score - 10) / 2);
}

export function proficiencyBonus(level: number): number {
  return 2 + Math.floor((Math.max(1, level) - 1) / 4);
}

/**
 * Validate saving-throw proficiencies into canonical ability keys. Every entry
 * must name an ability; duplicates collapse.
 */
export function normalizeSaves(raw: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const entry of raw ?? []) {
    const name = typeof entry === "string" ? entry.trim().toLowerCase() : "";
    if (!(ABILITY_KEYS as readonly string[]).includes(name)) {
      throw new Error(
        `unknown save proficiency '${String(entry)}'; abilities: ${ABILITY_KEYS.join(", ")}`,
      );
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** Spell ids: trimmed, lowercased slugs of the SRD pack's ids. */
export function normalizeSpellIds(raw: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const entry of raw ?? []) {
    const id = typeof entry === "string" ? entry.trim().toLowerCase() : "";
    if (!id) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export interface SheetInput {
  name: string;
  class: string;
  level?: number | undefined;
  /** Omitted or empty: the standard array. */
  abilities?: Record<string, number> | undefined;
  hpMax?: number | undefined;
  ac?: number | undefined;
  /** Skill proficiencies by name; validated and canonicalized. */
  skills?: readonly unknown[] | undefined;
  /** Saving-throw proficiencies; omitted: the class's SRD pair. */
  saves?: readonly unknown[] | undefined;
  /** Known or prepared spell ids (recorded, not enforced). */
  spells?: readonly unknown[] | undefined;
  /** Experience points; omitted: the threshold of `level`. */
  xp?: number | undefined;
}

/** Validate input and build a level-1 sheet with derived stats filled in. */
export function createSheet(input: SheetInput): CharacterSheet {
  const name = input.name?.trim();
  if (!name) throw new Error("character name is required");

  const cls = input.class?.trim().toLowerCase();
  if (!cls || !(cls in CLASS_HIT_DICE)) {
    throw new Error(`unknown class '${input.class}'; known: ${Object.keys(CLASS_HIT_DICE).join(", ")}`);
  }
  const level = input.level ?? 1;
  if (!Number.isInteger(level) || level < 1 || level > 20) throw new Error(`level must be 1..20, got ${level}`);

  // No scores, or an empty object: the standard array. Some-but-not-all
  // scores is still an error, key by key, below.
  const given = input.abilities && Object.keys(input.abilities).length > 0 ? input.abilities : STANDARD_ARRAY;
  const abilities: CharacterSheet["abilities"] = { str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0 };
  for (const key of ABILITY_KEYS) {
    const score = given[key];
    if (typeof score !== "number" || !Number.isInteger(score) || score < 1 || score > 30) {
      throw new Error(`ability ${key} must be an integer 1..30, got ${score}`);
    }
    abilities[key] = score;
  }

  const hitDie = CLASS_HIT_DICE[cls]!;
  const hpMax = input.hpMax ?? hitDie + abilityModifier(abilities.con); // level 1: max hit die + con
  if (!Number.isInteger(hpMax) || hpMax < 1) throw new Error(`hp max must be a positive integer, got ${hpMax}`);
  const ac = input.ac ?? 10 + abilityModifier(abilities.dex); // unarmored default
  if (!Number.isInteger(ac) || ac < 1) throw new Error(`ac must be a positive integer, got ${ac}`);

  return {
    name,
    class: cls,
    level,
    abilities,
    hp: { current: hpMax, max: hpMax },
    ac,
    proficiencyBonus: proficiencyBonus(level),
    skills: normalizeSkills(input.skills),
    saves: normalizeSaves(input.saves ?? CLASS_SAVE_PROFICIENCIES[cls]),
    xp: input.xp ?? xpForLevel(level),
    spells: normalizeSpellIds(input.spells),
    slots: { max: slotsForLevel(level, cls), used: {} },
    concentration: null,
    hitDice: { used: 0, total: level },
    inventory: [],
    gold: 0,
    conditions: [],
  };
}

export interface HpPool {
  current: number;
  max: number;
}

/** The result of an HP change. 0 HP is "down" (unconscious/dying) — dead is
 * a death-save outcome, not an HP value. */
export interface HpDeltaResult {
  current: number;
  max: number;
  down: boolean;
}

/**
 * Apply an HP delta to any hit-point pool, clamped to [0, max] — the one
 * HP clamping rule in the engine; every path that changes HP goes through
 * it. Pure: returns the new value, the caller assigns it. Healing past max
 * caps there; damage floors at 0.
 */
export function applyHpDelta(hp: HpPool, delta: number): HpDeltaResult {
  if (!Number.isFinite(delta)) throw new Error("hp delta must be a number");
  const current = Math.max(0, Math.min(hp.max, Math.round(hp.current + delta)));
  return { current, max: hp.max, down: current === 0 };
}
