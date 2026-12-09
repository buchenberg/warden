/**
 * Saving-throw tool. The Warden names the ability and the DC; the engine rolls
 * the d20, adds the modifier and proficiency, and applies the conditions on
 * the creature making the save — so a poisoned character rolls honestly and a
 * paralyzed one fails without a roll.
 */
import type { Tool } from "./index.js";
import { logDice } from "./index.js";
import { ToolError } from "./errors.js";
import { ABILITY_KEYS } from "../engine/character.js";
import { isAbilityKey, type RollMode } from "../engine/conditions.js";
import { rollSave } from "../engine/saves.js";
import { findMonster } from "../content/srd.js";
import { findEntity } from "../store/lookup.js";

const MODES: readonly RollMode[] = ["normal", "advantage", "disadvantage"];

export const savingThrow: Tool = {
  spec: {
    name: "saving_throw",
    description:
      "Roll a saving throw: the ability ('dex', 'wis'…), the DC, and whoever is saving (default: the player " +
      "character). The engine rolls 1d20, adds the ability modifier plus proficiency when the character is " +
      "proficient in that save, applies conditions (paralyzed/stunned/petrified/unconscious fail STR and DEX " +
      "saves; restrained has DEX disadvantage), and logs the roll. Narrate the total it returns — never your own.",
    parameters: {
      type: "object",
      properties: {
        ability: { type: "string", enum: [...ABILITY_KEYS], description: "the ability saved with" },
        dc: { type: "integer", description: "the difficulty class set by the effect" },
        mode: { type: "string", enum: [...MODES], description: "default normal" },
        target: { type: "string", description: "who saves; default the player character" },
      },
      required: ["ability", "dc"],
    },
  },
  async run(args, ctx) {
    const sheet = ctx.state.character;
    if (!sheet) throw new ToolError("no character yet — create the character with set_character first", "invalid_operation");

    const rawAbility = String(args.ability ?? "").trim().toLowerCase();
    if (!isAbilityKey(rawAbility)) {
      throw new ToolError(`unknown ability '${rawAbility}'. Abilities: ${ABILITY_KEYS.join(", ")}.`, "invalid_args");
    }
    const dc = args.dc;
    if (typeof dc !== "number" || !Number.isInteger(dc) || dc < 1) {
      throw new ToolError(`dc must be a positive integer, got ${String(args.dc)}`, "invalid_args");
    }
    const mode = args.mode === undefined ? "normal" : String(args.mode);
    if (!(MODES as readonly string[]).includes(mode)) {
      throw new ToolError(`mode must be one of: ${MODES.join(", ")}`, "invalid_args");
    }

    // Default: the character. A named entity saves with its statblock's
    // ability scores and no proficiency — the engine still rolls the die.
    const targetName = args.target === undefined ? "" : String(args.target).trim();
    const isSelf = !targetName || targetName.toLowerCase() === sheet.name.toLowerCase();
    let who = sheet.name;
    let subject: { abilities: typeof sheet.abilities; proficiencyBonus: number } = sheet;
    let proficient = sheet.saves.includes(rawAbility);
    let conditions: readonly string[] = sheet.conditions;
    if (!isSelf) {
      const found = findEntity(ctx.state, targetName);
      if (found.sheet) {
        who = found.sheet.name;
        subject = found.sheet;
        proficient = found.sheet.saves.includes(rawAbility);
        conditions = found.sheet.conditions;
      } else if (found.entity) {
        const monster = found.entity.statblock ? await findMonster(found.entity.statblock) : undefined;
        if (!monster) {
          throw new ToolError(
            `'${found.entity.name}' has no statblock, so it has no ability scores to save with; give it one (create it with a statblock id) or roll for it plainly`,
            "invalid_operation",
          );
        }
        who = found.entity.name;
        subject = { abilities: monster.abilities, proficiencyBonus: 0 };
        proficient = false;
        conditions = found.entity.conditions ?? [];
      } else {
        throw new ToolError(`no tracked character or entity named '${targetName}'`, "not_found");
      }
    }

    const result = rollSave(
      { ability: rawAbility, dc, mode: mode as RollMode, proficient, sheet: subject, conditions },
      ctx.rng,
    );
    if (result.rolls.length > 0) {
      logDice(ctx, result.expression, `saving throw: ${rawAbility} (${who})`, result.rolls, result.total);
    }
    const kept = result.rolls.join(", ");
    const dropped = result.dropped.length ? `, dropped ${result.dropped.join(", ")}` : "";
    return {
      json: {
        ...result,
        target: who,
        formatted: result.autoFail
          ? `${rawAbility.toUpperCase()} save vs DC ${dc} → automatic failure`
          : `${result.expression} → [${kept}${dropped}] total ${result.total} vs DC ${dc} — ${result.success ? "success" : "failure"}`,
      },
    };
  },
};

/** The saving-throw toolset. */
export function buildSaveTools(): Map<string, Tool> {
  return new Map([[savingThrow.spec.name, savingThrow]]);
}
