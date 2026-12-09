import { describe, expect, it } from "vitest";
import { createSheet, XP_THRESHOLDS, xpForLevel } from "../src/engine/character.js";
import { awardExperience, hpGainPerLevel } from "../src/engine/levels.js";
import { buildTools } from "../src/tools/entities.js";
import { newState, type CampaignState } from "../src/store/state.js";

const abilities = { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 };
const caster = { str: 10, dex: 14, con: 13, int: 15, wis: 12, cha: 8 };

/** A queued-face rng: each call hand-rolls one die to the given face. */
function queue(faces: { face: number; sides: number }[]): () => number {
  let i = 0;
  return () => {
    const f = faces[i++ % faces.length]!;
    return (f.face - 0.5) / f.sides;
  };
}
const d10 = (face: number) => ({ face, sides: 10 });

const tools = buildTools();

function fighterState(): CampaignState {
  const state = newState("xp");
  state.character = createSheet({ name: "Kael", class: "fighter", abilities });
  return state;
}

describe("experience and leveling (engine)", () => {
  it("uses the SRD thresholds", () => {
    expect(XP_THRESHOLDS).toHaveLength(20);
    expect(xpForLevel(1)).toBe(0);
    expect(xpForLevel(2)).toBe(300);
    expect(xpForLevel(3)).toBe(900);
    expect(xpForLevel(20)).toBe(355000);
  });

  it("gains a hit die average plus CON, at least 1", () => {
    expect(hpGainPerLevel(10, 1)).toBe(7); // d10 average 6 + 1
    expect(hpGainPerLevel(6, -2)).toBe(2); // d6 average 4 − 2
    expect(hpGainPerLevel(6, -9)).toBe(1); // floored at 1
  });

  it("a threshold crossing raises level, proficiency, hp.max and slots", () => {
    const wiz = createSheet({ name: "Mira", class: "wizard", abilities: caster }); // hp 7, slots 1st 2
    const result = awardExperience(wiz, 300);
    expect(result).toMatchObject({ level: 2, levelsGained: 1, nextLevelXp: 900 });
    expect(wiz.proficiencyBonus).toBe(2);
    expect(wiz.hp.max).toBe(7 + hpGainPerLevel(6, 1));
    expect(wiz.hp.current).toBe(wiz.hp.max);
    expect(wiz.slots.max).toEqual({ "1": 3 });
    expect(wiz.hitDice.total).toBe(2);
    expect(result.changes[0]?.notes[0]).toMatch(/level 2: proficiency \+2, HP \+5/);
  });

  it("a big award crosses several thresholds and reports every level", () => {
    const wiz = createSheet({ name: "Mira", class: "wizard", abilities: caster });
    const result = awardExperience(wiz, 2700); // level 4
    expect(result).toMatchObject({ level: 4, levelsGained: 3, nextLevelXp: 6500 });
    expect(result.changes.map((c) => c.level)).toEqual([2, 3, 4]);
    expect(wiz.hp.max).toBe(7 + 3 * 5);
    expect(wiz.slots.max).toEqual({ "1": 4, "2": 3 }); // level-4 wizard
    expect(wiz.hitDice.total).toBe(4);
  });

  it("never levels past 20, and keeps the leftover xp", () => {
    const wiz = createSheet({ name: "Mira", class: "wizard", level: 19, abilities: caster });
    const result = awardExperience(wiz, 500000);
    expect(result.level).toBe(20);
    expect(result.nextLevelXp).toBeNull();
    expect(wiz.xp).toBe(xpForLevel(19) + 500000);
  });
});

describe("award_xp tool", () => {
  it("reports the level-up changes", async () => {
    const state = fighterState();
    const result = await tools.get("award_xp")!.run({ amount: 900, reason: "the mine" }, { state });
    const json = result.json as { xp: number; level: number; levelsGained: number; changes: string[]; hp: { max: number } };
    expect(json).toMatchObject({ xp: 900, level: 3, levelsGained: 2, hp: { current: 25, max: 25 } }); // 11 + 2×7
    expect(json.changes).toHaveLength(2);
    expect(state.character!.level).toBe(3);
    expect(state.character!.proficiencyBonus).toBe(2);
  });

  it("refuses a non-positive or fractional amount, and needs a character", async () => {
    const state = fighterState();
    // award_xp is synchronous: refusals throw, they do not reject
    expect(() => tools.get("award_xp")!.run({ amount: 0 }, { state })).toThrow(/amount must be a positive integer/);
    expect(() => tools.get("award_xp")!.run({ amount: 2.5 }, { state })).toThrow(/amount must be a positive integer/);
    expect(() => tools.get("award_xp")!.run({ amount: 10 }, { state: newState("t") })).toThrow(/no character yet/);
  });
});

describe("rest", () => {
  it("a short rest spends a hit die and heals its die plus CON", async () => {
    const state = fighterState(); // hp 11, hit dice 1/1, con +1
    state.character!.hp.current = 4;
    const result = await tools.get("rest")!.run({ kind: "short" }, { state, rng: queue([d10(6)]) });
    expect(result.json).toMatchObject({ kind: "short", hitDiceSpent: 1, healed: 7, rolls: [{ die: 6, healed: 7 }] });
    expect(state.character!.hp.current).toBe(11);
    expect(state.character!.hitDice).toEqual({ used: 1, total: 1 });
    expect(state.diceLog[0]).toMatchObject({ expression: "1d10", reason: "short rest hit die (Kael)", total: 6 });
  });

  it("a hit die heals at least 1, and healing past max is reported as wasted", async () => {
    const state = newState("rest");
    state.character = createSheet({ name: "Kael", class: "fighter", abilities: { ...abilities, con: 8 } }); // hp 9, con −1
    state.character.hp.current = 9; // already full: the healing is wasted
    const result = await tools.get("rest")!.run({ kind: "short" }, { state, rng: queue([d10(1)]) });
    const json = result.json as { rolls: { die: number; healed: number }[]; healed: number; note?: string };
    expect(json.rolls[0]).toMatchObject({ die: 1, healed: 1 }); // 1 − 1 is 0, floored at 1
    expect(json.healed).toBe(0);
    expect(json.note).toMatch(/beyond max HP was wasted/);
  });

  it("refuses to spend more hit dice than are left", async () => {
    const state = fighterState();
    expect(() => tools.get("rest")!.run({ kind: "short", hitDice: 2 }, { state })).toThrow(/only 1 of 1 hit dice left/);
    expect(() => tools.get("rest")!.run({ kind: "nap" }, { state })).toThrow(/kind must be 'short' or 'long'/);
  });

  it("a long rest restores HP and slots and clears concentration and conditions", async () => {
    const state = newState("rest");
    const wiz = createSheet({ name: "Mira", class: "wizard", abilities: caster }); // hp 7, slots 1st 2
    wiz.hp.current = 2;
    wiz.slots.used = { "1": 2 };
    wiz.concentration = { spell: "bless" };
    wiz.conditions.push("poisoned", "prone");
    wiz.hitDice.used = 1;
    state.character = wiz;

    const result = await tools.get("rest")!.run({ kind: "long" }, { state });
    expect(wiz.hp.current).toBe(7);
    expect(wiz.slots.used).toEqual({});
    expect(wiz.concentration).toBeNull();
    expect(wiz.conditions).toEqual([]);
    expect(wiz.hitDice).toEqual({ used: 0, total: 1 });
    expect(state.lastLongRestTurn).toBe(state.turn);
    expect((result.json as { changes: string[] }).changes).toEqual([
      "hp +5 → 7/7",
      "slots restored: 1st 2/2",
      "concentration ended: bless",
      "conditions cleared: poisoned, prone",
      "hit dice +1 → 1/1",
    ]);
  });

  it("refuses a second long rest in the same turn", () => {
    const state = fighterState();
    tools.get("rest")!.run({ kind: "long" }, { state });
    expect(() => tools.get("rest")!.run({ kind: "long" }, { state })).toThrow(/already took a long rest this turn/);
    // once the turn moves on, another long rest is allowed again
    state.turn += 1;
    const again = tools.get("rest")!.run({ kind: "long" }, { state }) as { json: unknown };
    expect(again.json).toMatchObject({ kind: "long" });
  });
});
