/**
 * Skill and ability checks: the Warden names the check, the engine
 * produces the number — 1d20 plus the ability modifier, plus proficiency
 * when the character has the skill, with advantage or disadvantage as two
 * d20s keeping the higher or lower.
 */
import { abilityModifier } from "./character.js";
import { checkRollMode, combineModes, type RollMode } from "./conditions.js";
import { rollExpression, type Rng } from "./dice.js";
import { type AbilityKey, type ResolvedCheck } from "./skills.js";
import type { CharacterSheet } from "../store/state.js";

/** A check's d20 mode. Kept as a named export: tools and tests import it. */
export type CheckMode = RollMode;

export interface SkillCheckInput {
  check: ResolvedCheck;
  mode?: CheckMode | undefined;
  proficient: boolean;
  sheet: Pick<CharacterSheet, "abilities" | "proficiencyBonus">;
  /** Conditions on the character; poisoned and frightened impose disadvantage. */
  conditions?: readonly string[] | undefined;
}

export interface SkillCheckResult {
  /** Canonical lowercase name of the skill or ability checked. */
  skill: string;
  kind: "skill" | "ability";
  ability: AbilityKey;
  proficient: boolean;
  mode: CheckMode;
  /** Ability modifier plus proficiency when proficient. */
  modifier: number;
  /** The dice expression rolled, e.g. "1d20+3" or "2d20kh1+3". */
  expression: string;
  /** The d20s that counted. */
  rolls: number[];
  /** The d20 dropped by advantage or disadvantage. */
  dropped: number[];
  total: number;
  /** Condition effects that moved the mode, one phrase each. */
  notes: string[];
}

export function rollSkillCheck(input: SkillCheckInput, rng?: Rng): SkillCheckResult {
  const modifier =
    abilityModifier(input.sheet.abilities[input.check.ability]) + (input.proficient ? input.sheet.proficiencyBonus : 0);
  const condition = checkRollMode(input.conditions);
  const mode = combineModes(input.mode ?? "normal", condition.mode);
  const die = mode === "advantage" ? "2d20kh1" : mode === "disadvantage" ? "2d20kl1" : "1d20";
  const sign = modifier === 0 ? "" : modifier > 0 ? `+${modifier}` : `${modifier}`;
  const expression = `${die}${sign}`;
  const roll = rollExpression(expression, rng);
  return {
    skill: input.check.name,
    kind: input.check.kind,
    ability: input.check.ability,
    proficient: input.proficient,
    mode,
    modifier,
    expression,
    rolls: roll.dice,
    dropped: roll.dropped,
    total: roll.total,
    notes: condition.reasons,
  };
}
