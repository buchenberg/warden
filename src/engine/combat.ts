/**
 * Rules-enforced combat. The engine resolves attacks end to end — to-hit,
 * crits, damage, massive damage, death saves — so the Warden only narrates
 * outcomes. Dice come from the dice engine; nothing is model-invented.
 */
import { rollExpression, type Rng } from "./dice.js";
import { abilityModifier, applyHpDelta } from "./character.js";
import { attackRollMode, autoCritReason, combineModes, type RollMode } from "./conditions.js";

/**
 * The attack-relevant shape of a weapon. The engine stays pure: it defines
 * the structure it needs, and the SRD content satisfies it structurally —
 * no dependency from engine on content.
 */
export interface WeaponProfile {
  damage: string;
  range: "melee" | "ranged";
  properties: string[];
}

/** The attack-relevant shape of a monster attack entry. */
export interface MonsterAttackProfile {
  damage: { dice: string; mod: number };
  range: "melee" | "ranged";
}

export interface AttackOutcome {
  attackRoll: number; // natural d20
  total: number; // d20 + to-hit bonus
  targetAc: number;
  hit: boolean;
  crit: boolean;
  /** The d20 mode the conditions produced (advantage/disadvantage/normal). */
  mode?: RollMode;
  damageRoll?: number; // damage dice result (crit doubles dice)
  damageMod?: number;
  damage?: number; // total applied
  damageType?: string;
  hpAfter?: number;
  hpMax?: number;
  targetDown?: boolean; // reached 0 hp
  targetDead?: boolean; // massive damage or failed death saves
  notes: string[];
  /** Audit record for the to-hit roll (expression + dice + total). */
  attackRecord?: RollRecord;
  /** Audit record for the damage roll, when the attack hit. */
  damageRecord?: RollRecord;
}

/** A single roll as recorded for the audit trail (dice log, events). */
export interface RollRecord {
  expression: string;
  dice: number[];
  total: number;
}

function withSign(mod: number): string {
  return mod >= 0 ? `+${mod}` : `${mod}`;
}

/** Roll one d20, with optional advantage/disadvantage. */
export function rollD20(rng: Rng = Math.random, mode: "normal" | "advantage" | "disadvantage" = "normal"): number {
  if (mode === "normal") return 1 + Math.floor(rng() * 20);
  const a = 1 + Math.floor(rng() * 20);
  const b = 1 + Math.floor(rng() * 20);
  return mode === "advantage" ? Math.max(a, b) : Math.min(a, b);
}

export interface AttackInput {
  toHit: number;
  attackName: string;
  targetAc: number;
  targetUnconscious: boolean;
  melee: boolean;
  damageDice: string; // e.g. "1d8"
  damageMod: number;
  damageType: string;
  targetHp: { current: number; max: number };
  /** Conditions on the attacker (poisoned, blinded, prone, paralyzed…). */
  attackerConditions?: readonly string[] | undefined;
  /** Conditions on the target (prone, restrained, invisible, paralyzed…). */
  targetConditions?: readonly string[] | undefined;
  /** An extra mode source the caller supplies; it stacks the SRD way. */
  mode?: RollMode | undefined;
}

/**
 * Resolve a full attack against a target: to-hit (with SRD rules for
 * unconscious targets: advantage and melee auto-crit on hit), damage
 * (crits double the dice), and the massive-damage instant-death rule.
 * Pure: returns the outcome without mutating anything.
 */
export function resolveAttack(input: AttackInput, rng: Rng = Math.random): AttackOutcome {
  const notes: string[] = [];
  if (input.targetUnconscious) notes.push("target is unconscious: attack has advantage");

  // Condition matrix (engine/conditions.ts) stacked with the unconscious rule.
  const conditions = attackRollMode(input.attackerConditions, input.targetConditions, { melee: input.melee });
  notes.push(...conditions.reasons);
  const mode = combineModes(
    input.targetUnconscious ? "advantage" : "normal",
    conditions.mode,
    input.mode ?? "normal",
  );

  const natural = rollD20(rng, mode);
  const total = natural + input.toHit;
  const critReason = autoCritReason(input.targetConditions, input.melee);
  const autoCrit = (input.targetUnconscious && input.melee) || critReason !== undefined;
  const crit = natural === 20 || (autoCrit && total >= input.targetAc);
  const hit = crit || total >= input.targetAc || natural === 20;
  if (crit && natural !== 20 && autoCrit) {
    notes.push(
      input.targetUnconscious && input.melee
        ? "melee hit against unconscious target: automatic critical hit"
        : `automatic critical hit (${critReason})`,
    );
  }

  // The audit record shows the dice that were actually asked for, so the log
  // cannot claim a flat 1d20 when two were rolled and one dropped.
  const die = mode === "advantage" ? "2d20kh1" : mode === "disadvantage" ? "2d20kl1" : "1d20";
  const outcome: AttackOutcome = {
    attackRoll: natural,
    total,
    targetAc: input.targetAc,
    hit,
    crit,
    mode,
    notes,
    attackRecord: {
      expression: `${die}${withSign(input.toHit)}`,
      dice: [natural],
      total,
    },
  };
  if (!hit) return outcome;

  // Damage: crits roll the weapon dice twice.
  const diceExpr = crit ? `${input.damageDice}+${input.damageDice}` : input.damageDice;
  const damageRoll = rollExpression(diceExpr, rng);
  const damage = damageRoll.total + input.damageMod;
  const hpAfter = applyHpDelta(input.targetHp, -damage).current;
  const massive = input.targetHp.current > 0 && damage >= input.targetHp.current + input.targetHp.max;

  outcome.damageRoll = damageRoll.total;
  outcome.damageMod = input.damageMod;
  outcome.damage = damage;
  outcome.damageType = input.damageType;
  outcome.hpAfter = hpAfter;
  outcome.hpMax = input.targetHp.max;
  outcome.targetDown = hpAfter === 0;
  outcome.damageRecord = {
    expression: `${diceExpr}${withSign(input.damageMod)}`,
    dice: damageRoll.dice,
    total: damage,
  };
  if (massive) {
    outcome.targetDead = true;
    notes.push("massive damage: target dies instantly");
  }
  return outcome;
}

export interface DeathSaveTally {
  successes: number;
  failures: number;
}

export interface DeathSaveOutcome {
  roll: number;
  tally: DeathSaveTally;
  stable: boolean;
  dead: boolean;
  regainedConsciousness: boolean;
  notes: string[];
}

/** Roll a death saving throw and update the tally. */
export function rollDeathSave(tally: DeathSaveTally, rng: Rng = Math.random): DeathSaveOutcome {
  const t: DeathSaveTally = { ...tally };
  const notes: string[] = [];
  const roll = rollD20(rng);
  let stable = false;
  let dead = false;
  let regained = false;
  if (roll === 1) {
    t.failures += 2;
    notes.push("a 1 counts as two failures");
  } else if (roll === 20) {
    t.successes = 0;
    t.failures = 0;
    regained = true;
    notes.push("a 20: the creature returns to consciousness with 1 hit point");
  } else if (roll >= 10) {
    t.successes += 1;
  } else {
    t.failures += 1;
  }
  if (t.successes >= 3) {
    stable = true;
    notes.push("three successes: the creature is stable but unconscious");
  }
  if (t.failures >= 3) {
    dead = true;
    notes.push("three failures: the creature is dead");
  }
  return { roll, tally: t, stable, dead, regainedConsciousness: regained, notes };
}

/** To-hit and damage for the player character using a weapon. */
export function characterAttackProfile(sheet: {
  abilities: { str: number; dex: number };
  proficiencyBonus: number;
}, weapon: WeaponProfile): { toHit: number; damageDice: string; damageMod: number; melee: boolean } {
  const strMod = abilityModifier(sheet.abilities.str);
  const dexMod = abilityModifier(sheet.abilities.dex);
  const finesse = weapon.properties.includes("finesse");
  const melee = weapon.range === "melee";
  // Ranged: dex. Finesse melee: better of str/dex. Other melee: str.
  const mod = !melee ? dexMod : finesse ? Math.max(strMod, dexMod) : strMod;
  return {
    toHit: mod + sheet.proficiencyBonus,
    damageDice: weapon.damage,
    damageMod: mod,
    melee,
  };
}

/** Damage expression for a monster attack entry (dice + mod). */
export function monsterAttackProfile(attack: MonsterAttackProfile): { damageDice: string; damageMod: number; melee: boolean } {
  return { damageDice: attack.damage.dice, damageMod: attack.damage.mod, melee: attack.range === "melee" };
}
