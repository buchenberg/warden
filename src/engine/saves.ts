/**
 * Saving throws: 1d20 plus the ability modifier, plus proficiency when the
 * character is proficient in that save — the same shape as a skill check,
 * with the same advantage/disadvantage arithmetic. Conditions on the saving
 * creature are applied here (engine/conditions.ts), so a paralyzed creature
 * fails STR and DEX saves without a roll.
 */
import { abilityModifier } from "./character.js";
import { combineModes, isAbilityKey, saveRollMode, type RollMode } from "./conditions.js";
import { rollExpression, type Rng } from "./dice.js";
import type { AbilityKey } from "./skills.js";
import type { CharacterSheet } from "../store/state.js";

export interface SaveInput {
  ability: AbilityKey;
  dc: number;
  mode?: RollMode | undefined;
  proficient: boolean;
  sheet: Pick<CharacterSheet, "abilities" | "proficiencyBonus">;
  /** Conditions on the creature making the save. */
  conditions?: readonly string[] | undefined;
}

export interface SaveResult {
  ability: AbilityKey;
  dc: number;
  proficient: boolean;
  mode: RollMode;
  /** Ability modifier plus proficiency when proficient. */
  modifier: number;
  /** The dice expression rolled, e.g. "1d20+5"; "auto-fail" when no roll happened. */
  expression: string;
  /** The d20s that counted. */
  rolls: number[];
  /** The d20 dropped by advantage or disadvantage. */
  dropped: number[];
  total: number;
  success: boolean;
  /** True when a condition forced the failure (no die was rolled). */
  autoFail?: boolean;
  notes: string[];
}

export function rollSave(input: SaveInput, rng?: Rng): SaveResult {
  if (!isAbilityKey(input.ability)) {
    throw new Error(`unknown ability '${String(input.ability)}' (str, dex, con, int, wis, cha)`);
  }
  if (!Number.isFinite(input.dc)) throw new Error("save dc must be a number");
  const modifier =
    abilityModifier(input.sheet.abilities[input.ability]) +
    (input.proficient ? input.sheet.proficiencyBonus : 0);
  const condition = saveRollMode(input.conditions, input.ability);
  const mode = combineModes(input.mode ?? "normal", condition.mode);
  const base = { ability: input.ability, dc: input.dc, proficient: input.proficient, mode, modifier };

  if (condition.autoFail) {
    return { ...base, expression: "auto-fail", rolls: [], dropped: [], total: 0, success: false, autoFail: true, notes: condition.reasons };
  }

  const die = mode === "advantage" ? "2d20kh1" : mode === "disadvantage" ? "2d20kl1" : "1d20";
  const sign = modifier === 0 ? "" : modifier > 0 ? `+${modifier}` : `${modifier}`;
  const expression = `${die}${sign}`;
  const roll = rollExpression(expression, rng);
  return {
    ...base,
    expression,
    rolls: roll.dice,
    dropped: roll.dropped,
    total: roll.total,
    success: roll.total >= input.dc,
    notes: condition.reasons,
  };
}
