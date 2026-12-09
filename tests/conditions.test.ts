import { describe, expect, it } from "vitest";
import {
  CONDITION_EFFECTS,
  attackRollMode,
  autoCritReason,
  canonicalConditionId,
  cannotActReason,
  checkRollMode,
  combineModes,
  conditionIds,
  isConditionId,
  saveRollMode,
} from "../src/engine/conditions.js";
import { conditions } from "../src/content/srd.js";
import { resolveAttack, type AttackInput } from "../src/engine/combat.js";
import { rollSkillCheck } from "../src/engine/checks.js";
import { resolveCheckName } from "../src/engine/skills.js";
import { createSheet } from "../src/engine/character.js";
import { buildTools } from "../src/tools/entities.js";
import { newState, type CampaignState } from "../src/store/state.js";
import { makeSeededRng } from "../src/engine/dice.js";

const abilities = { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 };
const sheet = () => createSheet({ name: "Kael", class: "fighter", abilities });

function characterState(): CampaignState {
  const state = newState("conditions");
  state.character = sheet();
  state.entities["goblin-1"] = {
    id: "goblin-1", name: "Goblin One", kind: "creature", description: "scavenger",
    hp: { current: 7, max: 7 }, ac: 15, statblock: "goblin", notes: {},
  };
  return state;
}

/** An attack that always lands (AC 5), so only the condition mode varies. */
function attackWith(overrides: Partial<AttackInput>): ReturnType<typeof resolveAttack> {
  return resolveAttack(
    {
      toHit: 4,
      attackName: "longsword",
      targetAc: 5,
      targetUnconscious: false,
      melee: true,
      damageDice: "1d8",
      damageMod: 2,
      damageType: "slashing",
      targetHp: { current: 20, max: 20 },
      ...overrides,
    },
    makeSeededRng(3),
  );
}

describe("condition registry", () => {
  it("covers exactly the canonical SRD conditions, and nothing else", async () => {
    const pack = (await conditions()).map((c) => c.id).sort();
    expect(conditionIds().sort()).toEqual(pack);
    expect(conditionIds()).toHaveLength(14);
    expect(canonicalConditionId("Blinded")).toBe("blinded");
    expect(canonicalConditionId("sleight_of_hand")).toBeUndefined();
    expect(isConditionId("bleeding")).toBe(false);
    expect(CONDITION_EFFECTS.paralyzed).toMatchObject({ cannotAct: true, meleeAutoCrit: true, defense: "advantage" });
  });

  it("cancels advantage and disadvantage the SRD way", () => {
    expect(combineModes("advantage", "disadvantage")).toBe("normal");
    expect(combineModes("advantage", "normal", undefined)).toBe("advantage");
    expect(combineModes("disadvantage")).toBe("disadvantage");
    expect(combineModes()).toBe("normal");
  });

  it("gives the attacker advantage/disadvantage from its own conditions", () => {
    expect(attackRollMode([], [], { melee: true }).mode).toBe("normal");
    expect(attackRollMode(["invisible"], [], { melee: true }).mode).toBe("advantage");
    expect(attackRollMode(["blinded"], [], { melee: false }).mode).toBe("disadvantage");
    expect(attackRollMode(["poisoned"], [], { melee: true }).mode).toBe("disadvantage");
    expect(attackRollMode(["restrained"], [], { melee: true }).mode).toBe("disadvantage");
    // incapacitated/movement conditions do not move the die
    expect(attackRollMode(["grappled"], [], { melee: true }).mode).toBe("normal");
    expect(attackRollMode(["charmed"], [], { melee: true }).mode).toBe("normal");
  });

  it("gives the defender's conditions their melee/range split", () => {
    expect(attackRollMode([], ["blinded"], { melee: true })).toMatchObject({ mode: "advantage" });
    expect(attackRollMode([], ["prone"], { melee: true })).toMatchObject({ mode: "advantage" });
    expect(attackRollMode([], ["prone"], { melee: false })).toMatchObject({ mode: "disadvantage" });
    expect(attackRollMode([], ["restrained"], { melee: false }).mode).toBe("advantage");
    expect(attackRollMode([], ["invisible"], { melee: true }).mode).toBe("disadvantage");
    expect(attackRollMode([], ["prone"], { melee: true }).reasons.join(" ")).toMatch(
      /prone: attacks against it at melee have advantage/,
    );
  });

  it("cancels an attacker's disadvantage against a prone target in melee", () => {
    expect(attackRollMode(["poisoned"], ["prone"], { melee: true }).mode).toBe("normal");
    expect(attackRollMode([], ["blinded", "prone"], { melee: false }).mode).toBe("normal");
  });

  it("applies conditions to checks and saves", () => {
    expect(checkRollMode(["poisoned"]).mode).toBe("disadvantage");
    expect(checkRollMode(["frightened"]).mode).toBe("disadvantage");
    expect(checkRollMode(["blinded"]).mode).toBe("normal");
    expect(saveRollMode(["stunned"], "str")).toMatchObject({ autoFail: true });
    expect(saveRollMode(["paralyzed"], "dex")).toMatchObject({ autoFail: true });
    expect(saveRollMode(["stunned"], "wis")).toMatchObject({ autoFail: false, mode: "normal" });
    expect(saveRollMode(["restrained"], "dex")).toMatchObject({ mode: "disadvantage", autoFail: false });
    expect(saveRollMode(["restrained"], "str").mode).toBe("normal");
  });

  it("knows who cannot act and who is auto-crit", () => {
    expect(cannotActReason(["incapacitated"])).toMatch(/incapacitated/);
    expect(cannotActReason(["paralyzed"])).toMatch(/paralyzed/);
    expect(cannotActReason(["prone"])).toBeUndefined();
    expect(cannotActReason([])).toBeUndefined();
    expect(autoCritReason(["paralyzed"], true)).toMatch(/paralyzed/);
    expect(autoCritReason(["paralyzed"], false)).toBeUndefined();
    expect(autoCritReason(["poisoned"], true)).toBeUndefined();
  });
});

describe("the matrix in a resolved attack", () => {
  it("rolls two d20s and records the real expression", () => {
    const prone = attackWith({ targetConditions: ["prone"] });
    expect(prone.mode).toBe("advantage");
    expect(prone.attackRecord?.expression).toBe("2d20kh1+4");
    expect(prone.notes.join(" ")).toMatch(/prone: attacks against it at melee have advantage/);

    const atRange = attackWith({ targetConditions: ["prone"], melee: false });
    expect(atRange.mode).toBe("disadvantage");
    expect(atRange.attackRecord?.expression).toBe("2d20kl1+4");

    const poisoned = attackWith({ attackerConditions: ["poisoned"] });
    expect(poisoned.mode).toBe("disadvantage");
  });

  it("a melee hit on a paralyzed creature is a critical hit", () => {
    const hit = attackWith({ targetConditions: ["paralyzed"] });
    expect(hit.hit).toBe(true);
    expect(hit.crit).toBe(true);
    expect(hit.damageRecord?.expression).toBe("1d8+1d8+2");
    expect(hit.notes.join(" ")).toMatch(/paralyzed: a melee attack that hits it is an automatic critical hit/);
    // the same target at range is not auto-critted
    const ranged = attackWith({ targetConditions: ["paralyzed"], melee: false });
    expect(ranged.crit).toBe(false);
  });

  it("an unconscious (0 HP) target keeps its advantage and melee auto-crit", () => {
    const r = attackWith({ targetUnconscious: true });
    expect(r.mode).toBe("advantage");
    expect(r.crit).toBe(true);
    expect(r.notes.join(" ")).toMatch(/melee hit against unconscious target/);
  });

  it("poisoned disadvantage on a skill check, and an explicit advantage cancels it", () => {
    const check = resolveCheckName("athletics")!; // str 15 → +2
    const poisoned = rollSkillCheck(
      { check, proficient: false, sheet: sheet(), conditions: ["poisoned"] },
      makeSeededRng(1),
    );
    expect(poisoned.mode).toBe("disadvantage");
    expect(poisoned.expression).toBe("2d20kl1+2");
    expect(poisoned.notes.join(" ")).toMatch(/poisoned: ability checks have disadvantage/);
    const cancelled = rollSkillCheck(
      { check, proficient: false, sheet: sheet(), conditions: ["poisoned"], mode: "advantage" },
      makeSeededRng(1),
    );
    expect(cancelled.mode).toBe("normal");
    expect(cancelled.expression).toBe("1d20+2");
  });
});

describe("cannot-act guards on the tools", () => {
  it("attack, skill_check and cast_spell all refuse an incapacitated character", async () => {
    const tools = buildTools();
    const state = characterState();
    state.character!.conditions.push("incapacitated");
    await expect(
      tools.get("attack")!.run({ attacker: "Kael", weapon: "longsword", target: "Goblin One" }, { state }),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /cannot attack/ });
    // skill_check is synchronous, so its refusal throws rather than rejecting
    expect(() => tools.get("skill_check")!.run({ skill: "perception" }, { state })).toThrow(/cannot make a check/);
    await expect(tools.get("cast_spell")!.run({ spell: "fire bolt" }, { state })).rejects.toMatchObject({
      code: "invalid_operation",
      message: /cannot cast/,
    });
  });

  it("an incapacitated attacker cannot attack, but an able one still can", async () => {
    const tools = buildTools();
    const state = characterState();
    state.entities["goblin-1"]!.conditions = ["stunned"];
    await expect(
      tools.get("attack")!.run({ attacker: "Goblin One", weapon: "scimitar", target: "Kael" }, { state }),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /Goblin One.*cannot attack/ });
    const able = await tools.get("attack")!.run(
      { attacker: "Kael", weapon: "longsword", target: "Goblin One" },
      { state },
    );
    expect((able.json as { attacker: string }).attacker).toContain("Kael");
  });
});

describe("set_condition / clear_condition", () => {
  const tools = buildTools();

  it("validates against the registry and is idempotent", () => {
    const state = characterState();
    const set = tools.get("set_condition")!.run({ condition: "Prone" }, { state }) as { json: unknown };
    expect(set.json).toMatchObject({ target: "Kael", condition: "prone", changes: ["condition: prone"] });
    expect(state.character!.conditions).toEqual(["prone"]);

    const again = tools.get("set_condition")!.run({ condition: "prone" }, { state }) as { json: unknown };
    expect(again.json).toMatchObject({ changes: [], note: "prone was already in force" });
    expect(state.character!.conditions).toEqual(["prone"]);

    expect(() => tools.get("set_condition")!.run({ condition: "bleeding" }, { state })).toThrow(
      /unknown condition 'bleeding'\. Conditions: blinded, charmed/,
    );
    expect(() => tools.get("set_condition")!.run({ condition: "prone", target: "ghost" }, { state })).toThrow(
      /no tracked character or entity named 'ghost'/,
    );
  });

  it("clears a condition, and refuses one that is not in force", () => {
    const state = characterState();
    tools.get("set_condition")!.run({ condition: "frightened" }, { state });
    const cleared = tools.get("clear_condition")!.run({ condition: "frightened" }, { state }) as { json: unknown };
    expect(cleared.json).toMatchObject({ condition: "frightened", changes: ["condition cleared: frightened"] });
    expect(state.character!.conditions).toEqual([]);
    expect(() => tools.get("clear_condition")!.run({ condition: "frightened" }, { state })).toThrow(/Kael is not frightened/);
  });

  it("holds conditions on a tracked entity too", () => {
    const state = characterState();
    tools.get("set_condition")!.run({ condition: "prone", target: "Goblin One" }, { state });
    expect(state.entities["goblin-1"]!.conditions).toEqual(["prone"]);
    expect(state.character!.conditions).toEqual([]);
  });

  it("update_entity refuses a condition id outside the registry, and applies a canonical one", async () => {
    const state = characterState();
    await expect(
      tools.get("update_entity")!.run({ name: "Kael", add_conditions: ["bleeding"] }, { state }),
    ).rejects.toMatchObject({ code: "invalid_args", message: /unknown condition 'bleeding'/ });
    expect(state.character!.conditions).toEqual([]);
    await expect(
      tools.get("update_entity")!.run({ name: "Kael", remove_conditions: ["dizzy"] }, { state }),
    ).rejects.toMatchObject({ code: "invalid_args", message: /unknown condition 'dizzy'/ });
    const ok = await tools.get("update_entity")!.run({ name: "Kael", add_conditions: ["Blinded"] }, { state });
    expect(ok.json).toMatchObject({ changes: ["condition: blinded"] });
    expect(state.character!.conditions).toEqual(["blinded"]);
  });
});
