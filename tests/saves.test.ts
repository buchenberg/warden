import { describe, expect, it } from "vitest";
import { rollSave } from "../src/engine/saves.js";
import { CLASS_SAVE_PROFICIENCIES, createSheet } from "../src/engine/character.js";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";

/** Deterministic d20s: hands back the given faces in order. */
function faces(values: number[]): () => number {
  let i = 0;
  return () => (values[i++ % values.length]! - 0.5) / 20;
}

const abilities = { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 };
const sheet = () => createSheet({ name: "Kael", class: "fighter", abilities });

describe("saving throws (engine)", () => {
  it("gives every class its SRD save proficiencies", () => {
    expect(sheet().saves).toEqual(["str", "con"]);
    expect(CLASS_SAVE_PROFICIENCIES.wizard).toEqual(["int", "wis"]);
    expect(createSheet({ name: "Mira", class: "wizard", abilities }).saves).toEqual(["int", "wis"]);
    expect(Object.keys(CLASS_SAVE_PROFICIENCIES)).toHaveLength(12);
  });

  it("adds the ability modifier, plus proficiency when proficient", () => {
    const proficient = rollSave({ ability: "con", dc: 12, proficient: true, sheet: sheet() }, faces([10]));
    expect(proficient).toMatchObject({ modifier: 3, expression: "1d20+3", rolls: [10], total: 13, success: true, mode: "normal" });
    const plain = rollSave({ ability: "con", dc: 13, proficient: false, sheet: sheet() }, faces([10]));
    expect(plain).toMatchObject({ modifier: 1, expression: "1d20+1", total: 11, success: false });
  });

  it("advantage keeps the higher d20, disadvantage the lower", () => {
    const adv = rollSave({ ability: "str", dc: 20, mode: "advantage", proficient: true, sheet: sheet() }, faces([4, 17]));
    expect(adv).toMatchObject({ expression: "2d20kh1+4", rolls: [17], dropped: [4], total: 21, success: true });
    const dis = rollSave({ ability: "str", dc: 10, mode: "disadvantage", proficient: true, sheet: sheet() }, faces([14, 3]));
    expect(dis).toMatchObject({ expression: "2d20kl1+4", rolls: [3], dropped: [14], total: 7, success: false });
  });

  it("a paralyzed creature fails STR and DEX saves without a roll", () => {
    const r = rollSave({ ability: "dex", dc: 5, proficient: true, sheet: sheet(), conditions: ["paralyzed"] }, faces([20]));
    expect(r).toMatchObject({ success: false, autoFail: true, rolls: [], expression: "auto-fail", total: 0 });
    expect(r.notes.join(" ")).toMatch(/paralyzed: DEX saving throws fail automatically/);
    // CHA is not auto-failed by paralysis: the die still decides
    expect(rollSave({ ability: "cha", dc: 5, proficient: false, sheet: sheet(), conditions: ["paralyzed"] }, faces([20])).success).toBe(true);
  });

  it("restrained imposes DEX-save disadvantage only", () => {
    const dex = rollSave({ ability: "dex", dc: 20, proficient: true, sheet: sheet(), conditions: ["restrained"] }, faces([9, 3]));
    expect(dex).toMatchObject({ mode: "disadvantage", expression: "2d20kl1+4", total: 7, success: false });
    expect(rollSave({ ability: "str", dc: 1, proficient: true, sheet: sheet(), conditions: ["restrained"] }, faces([10])).mode).toBe("normal");
  });

  it("rejects an unknown ability", () => {
    expect(() => rollSave({ ability: "luck" as never, dc: 10, proficient: false, sheet: sheet() })).toThrow(/unknown ability/);
  });
});

describe("saving_throw tool", () => {
  const tool = () => buildTools().get("saving_throw")!;

  it("needs a character and valid arguments", async () => {
    await expect(tool().run({ ability: "dex", dc: 12 }, { state: newState("t") })).rejects.toThrow(/no character yet/);
    const state = newState("t");
    state.character = sheet();
    await expect(tool().run({ ability: "luck", dc: 12 }, { state })).rejects.toThrow(/unknown ability 'luck'/);
    await expect(tool().run({ ability: "dex", dc: 0 }, { state })).rejects.toThrow(/dc must be a positive integer/);
    await expect(tool().run({ ability: "dex", dc: 12, mode: "smug" }, { state })).rejects.toThrow(/mode must be one of/);
    await expect(tool().run({ ability: "dex", dc: 12, target: "nobody" }, { state })).rejects.toThrow(
      /no tracked character or entity named 'nobody'/,
    );
  });

  it("rolls, logs the roll, and reports the total", async () => {
    const state = newState("t");
    state.character = sheet();
    const result = await tool().run({ ability: "con", dc: 12 }, { state, rng: faces([11]) });
    expect(result.json).toMatchObject({ ability: "con", total: 14, success: true, target: "Kael" });
    expect(state.diceLog).toHaveLength(1);
    expect(state.diceLog[0]).toMatchObject({ expression: "1d20+3", reason: "saving throw: con (Kael)", total: 14 });
    expect((result.json as { formatted: string }).formatted).toBe("1d20+3 → [11] total 14 vs DC 12 — success");
  });

  it("an entity saves on its statblock; one without a statblock is refused", async () => {
    const state = newState("t");
    state.character = sheet();
    state.entities["goblin-1"] = { id: "goblin-1", name: "Goblin One", kind: "creature", description: "scavenger", hp: { current: 7, max: 7 }, ac: 15, statblock: "goblin", notes: {} };
    state.entities.mystery = { id: "mystery", name: "Mystery", kind: "creature", description: "shapeless", notes: {} };
    const r = await tool().run({ ability: "dex", dc: 1, target: "Goblin One" }, { state, rng: faces([15]) });
    const json = r.json as { target: string; proficient: boolean; total: number };
    expect(json).toMatchObject({ target: "Goblin One", proficient: false });
    expect(json.total).toBeGreaterThanOrEqual(15); // 15 + the statblock's DEX modifier
    await expect(tool().run({ ability: "dex", dc: 10, target: "Mystery" }, { state })).rejects.toMatchObject({
      code: "invalid_operation",
      message: /no statblock/,
    });
  });

  it("an auto-failed save logs no dice at all", async () => {
    const state = newState("t");
    state.character = sheet();
    state.character.conditions.push("stunned");
    const r = await tool().run({ ability: "dex", dc: 5 }, { state, rng: faces([20]) });
    expect(r.json).toMatchObject({ autoFail: true, success: false });
    expect(state.diceLog).toHaveLength(0);
  });
});
