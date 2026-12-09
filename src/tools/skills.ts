/**
 * The skill check tool: the Warden names the check, the engine rolls it.
 * This is where a model that wants to "roll Perception" should land — the
 * dice expression, the ability modifier and proficiency are the engine's
 * business, not the model's.
 */
import type { Tool } from "./index.js";
import { logDice } from "./index.js";
import { ToolError } from "./errors.js";
import { resolveCheckName, skillNames } from "../engine/skills.js";
import { rollSkillCheck, type CheckMode } from "../engine/checks.js";
import { cannotActReason } from "../engine/conditions.js";

const MODES: readonly CheckMode[] = ["normal", "advantage", "disadvantage"];

export const skillCheck: Tool = {
  spec: {
    name: "skill_check",
    description:
      "Roll a skill or ability check for the player: name the skill ('perception', 'stealth', " +
      "'survival', 'insight', 'investigation'…) or the ability ('strength'). The engine rolls 1d20, " +
      "adds the ability modifier and proficiency if the character has the skill, and logs the roll. " +
      "Use for every check outside structured combat, then narrate the total it returns — never a number of your own.",
    parameters: {
      type: "object",
      properties: {
        skill: { type: "string", description: "skill or ability name, e.g. 'perception', 'athletics', 'strength'" },
        mode: { type: "string", enum: [...MODES], description: "default normal" },
      },
      required: ["skill"],
    },
  },
  run(args, ctx) {
    const sheet = ctx.state.character;
    if (!sheet) throw new ToolError("no character yet — create the character with set_character first", "invalid_operation");
    // A creature that cannot act cannot make a check (incapacitated and friends).
    const blocked = cannotActReason(sheet.conditions);
    if (blocked) throw new ToolError(`${sheet.name} cannot make a check — ${blocked}`, "invalid_operation");

    const raw = String(args.skill ?? "").trim();
    const check = raw ? resolveCheckName(raw) : undefined;
    if (!check) {
      throw new ToolError(
        `unknown skill or ability '${raw}'. Skills: ${skillNames().join(", ")}; abilities: str, dex, con, int, wis, cha.`,
        "invalid_args",
      );
    }
    const mode = args.mode === undefined ? "normal" : String(args.mode);
    if (!(MODES as readonly string[]).includes(mode)) {
      throw new ToolError(`mode must be one of: ${MODES.join(", ")}`, "invalid_args");
    }

    const proficient = check.kind === "skill" && sheet.skills.includes(check.name);
    const result = rollSkillCheck(
      { check, mode: mode as CheckMode, proficient, sheet, conditions: sheet.conditions },
      ctx.rng,
    );
    logDice(ctx, result.expression, `${check.kind} check: ${check.name} (${sheet.name})`, result.rolls, result.total);
    const kept = result.rolls.join(", ");
    const dropped = result.dropped.length ? `, dropped ${result.dropped.join(", ")}` : "";
    return {
      json: {
        ...result,
        character: sheet.name,
        formatted: `${result.expression} → [${kept}${dropped}] total ${result.total}`,
      },
    };
  },
};
