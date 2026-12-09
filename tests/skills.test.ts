import { describe, expect, it } from "vitest";
import { resolveCheckName, skillNames } from "../src/engine/skills.js";
import { rollSkillCheck } from "../src/engine/checks.js";
import { createSheet } from "../src/engine/character.js";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";

/** Deterministic rng for d20s: hands back the given faces in order (rng is Math.random-compatible, a unit interval). */
function faces(values: number[]): () => number {
  let i = 0;
  return () => (values[i++ % values.length]! - 0.5) / 20;
}

describe("check names", () => {
  it("resolves the ways a check gets named", () => {
    expect(resolveCheckName("Perception")).toEqual({ kind: "skill", name: "perception", ability: "wis" });
    expect(resolveCheckName("animal_handling")).toEqual({ kind: "skill", name: "animal handling", ability: "wis" });
    expect(resolveCheckName("Sleight of Hand")).toMatchObject({ kind: "skill", name: "sleight of hand", ability: "dex" });
    expect(resolveCheckName("WIS")).toEqual({ kind: "ability", name: "wis", ability: "wis" });
    expect(resolveCheckName("Dexterity")).toEqual({ kind: "ability", name: "dexterity", ability: "dex" });
    expect(resolveCheckName("1d20+3")).toBeUndefined();
    expect(resolveCheckName("swimming")).toBeUndefined();
  });

  it("knows the eighteen SRD skills", () => {
    expect(skillNames()).toHaveLength(18);
  });
});

describe("rollSkillCheck", () => {
  const sheet = createSheet({ name: "Kael", class: "fighter", skills: ["Perception", "survival", "perception"] });

  it("canonicalizes and deduplicates proficiencies", () => {
    expect(sheet.skills).toEqual(["perception", "survival"]);
  });

  it("adds the ability modifier and proficiency for a known skill", () => {
    const r = rollSkillCheck(
      { check: resolveCheckName("perception")!, proficient: sheet.skills.includes("perception"), sheet },
      faces([11]),
    );
    expect(r).toMatchObject({ expression: "1d20+2", rolls: [11], dropped: [], total: 13, modifier: 2, proficient: true }); // wis 10 → +0, proficiency +2
  });

  it("adds only the ability modifier when not proficient", () => {
    const r = rollSkillCheck({ check: resolveCheckName("athletics")!, proficient: false, sheet }, faces([11]));
    expect(r).toMatchObject({ expression: "1d20+2", total: 13, proficient: false }); // str 15 → +2, no proficiency added
  });

  it("advantage keeps the higher d20, disadvantage the lower", () => {
    const check = resolveCheckName("stealth")!; // dex 14 → +2
    const adv = rollSkillCheck({ check, mode: "advantage", proficient: false, sheet }, faces([4, 15]));
    expect(adv).toMatchObject({ expression: "2d20kh1+2", rolls: [15], dropped: [4], total: 17 });
    const dis = rollSkillCheck({ check, mode: "disadvantage", proficient: false, sheet }, faces([4, 15]));
    expect(dis).toMatchObject({ expression: "2d20kl1+2", rolls: [4], dropped: [15], total: 6 });
  });

  it("rejects an unknown skill, and a bare ability, as a proficiency", () => {
    expect(() => createSheet({ name: "K", class: "fighter", skills: ["swimming"] })).toThrow(/unknown skill 'swimming'/);
    expect(() => createSheet({ name: "K", class: "fighter", skills: ["wisdom"] })).toThrow(/unknown skill 'wisdom'/);
  });
});

describe("skill_check tool", () => {
  const skillCheck = () => buildTools().get("skill_check")!;
  const sheet = createSheet({ name: "Kael", class: "fighter", skills: ["perception"] });

  it("needs a character", () => {
    expect(() => skillCheck().run({ skill: "perception" }, { state: newState("t") })).toThrow(/no character yet/);
  });

  it("names the known skills when it cannot resolve one", () => {
    const state = newState("t");
    state.character = sheet;
    expect(() => skillCheck().run({ skill: "swimming" }, { state })).toThrow(
      /unknown skill or ability 'swimming'\. Skills: acrobatics, animal handling/,
    );
  });

  it("rolls, logs the roll to the audit trail, and reports proficiency", async () => {
    const state = newState("t");
    state.character = sheet;
    const r = await skillCheck().run({ skill: "Perception", mode: "advantage" }, { state, rng: faces([3, 14]) });
    expect(r.json).toMatchObject({
      skill: "perception",
      kind: "skill",
      ability: "wis",
      proficient: true,
      mode: "advantage",
      rolls: [14],
      dropped: [3],
      total: 16,
      character: "Kael",
    });
    expect(state.diceLog).toHaveLength(1);
    expect(state.diceLog[0]).toMatchObject({ expression: "2d20kh1+2", reason: "skill check: perception (Kael)", total: 16 });
    expect((r.json as { formatted: string }).formatted).toBe("2d20kh1+2 → [14, dropped 3] total 16");
  });

  it("query_entity redirects a skill name to skill_check", () => {
    const state = newState("t");
    state.character = sheet;
    expect(() => buildTools().get("query_entity")!.run({ name: "Perception" }, { state })).toThrow(
      /'Perception' is a skill, not an entity — call skill_check/,
    );
  });

  it("roll_dice redirects a skill name to skill_check", () => {
    const state = newState("t");
    state.character = sheet;
    expect(() => buildTools().get("roll_dice")!.run({ expression: "Perception", reason: "look" }, { state })).toThrow(
      /is a skill name, not a dice expression — call skill_check with {"skill":"perception"} instead/,
    );
  });
});
