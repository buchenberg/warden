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
