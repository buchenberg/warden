/**
 * Experience and leveling. The SRD threshold table lives with the other
 * class/level tables in engine/character.ts; this module applies a gain to a
 * sheet — level, proficiency bonus, hit points, hit dice and spell slots —
 * and reports every change so the Warden can narrate it honestly.
 *
 * Multi-level jumps are allowed (a big award crosses several thresholds).
 * A level-up is a deliberate engine mutation of the sheet, like createSheet.
 */
import {
  abilityModifier,
  CLASS_HIT_DICE,
  HIT_DIE_AVERAGE,
  proficiencyBonus,
  xpForLevel,
} from "./character.js";
import { growthSlotsFor } from "./spells.js";
import type { CharacterSheet } from "../store/state.js";

export interface LevelChange {
  level: number;
  proficiencyBonus: number;
  /** Hit-point maximum gain (hit die average + CON modifier, at least 1). */
  hpGain: number;
  hpMax: number;
  /** The slot capacities at this level (empty for a non-caster). */
  slots: Record<string, number>;
  notes: string[];
}

export interface LevelUpResult {
  xp: number;
  level: number;
  levelsGained: number;
  changes: LevelChange[];
  /** XP the next level needs, or null at level 20. */
  nextLevelXp: number | null;
}

/** The hit-point gain one level adds: die average + CON modifier, at least 1. */
export function hpGainPerLevel(hitDie: number, conModifier: number): number {
  return Math.max(1, (HIT_DIE_AVERAGE[hitDie] ?? Math.floor(hitDie / 2) + 1) + conModifier);
}

/** Award XP and level the sheet up across every threshold it crossed. */
export function awardExperience(sheet: CharacterSheet, amount: number): LevelUpResult {
  if (!Number.isInteger(amount) || amount < 0) throw new Error(`xp award must be a non-negative integer, got ${amount}`);
  sheet.xp += amount;
  const changes: LevelChange[] = [];
  while (sheet.level < 20 && sheet.xp >= xpForLevel(sheet.level + 1)) {
    sheet.level += 1;
    sheet.proficiencyBonus = proficiencyBonus(sheet.level);
    const hitDie = CLASS_HIT_DICE[sheet.class] ?? 8;
    const gain = hpGainPerLevel(hitDie, abilityModifier(sheet.abilities.con));
    sheet.hp.max += gain;
    sheet.hp.current += gain; // a new level's hit points are the character's now
    sheet.hitDice.total = sheet.level;
    sheet.slots = growthSlotsFor(sheet.level, sheet.class, sheet.slots);
    const notes: string[] = [`level ${sheet.level}: proficiency ${signed(sheet.proficiencyBonus)}, HP +${gain} → ${sheet.hp.max}/${sheet.hp.max}`];
    if (Object.keys(sheet.slots.max).length) {
      notes.push(`slots: ${Object.entries(sheet.slots.max).map(([lvl, n]) => `L${lvl} ${n}`).join(", ")}`);
    }
    changes.push({ level: sheet.level, proficiencyBonus: sheet.proficiencyBonus, hpGain: gain, hpMax: sheet.hp.max, slots: sheet.slots.max, notes });
  }
  return {
    xp: sheet.xp,
    level: sheet.level,
    levelsGained: changes.length,
    changes,
    nextLevelXp: sheet.level < 20 ? xpForLevel(sheet.level + 1) : null,
  };
}

function signed(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`;
}
