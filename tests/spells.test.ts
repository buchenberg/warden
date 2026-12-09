import { describe, expect, it } from "vitest";
import { FULL_CASTER_SLOTS, createSheet, slotsForLevel } from "../src/engine/character.js";
import { consumeSlot, planCast, remainingSlots, slotSummary, spellLevel } from "../src/engine/spells.js";
import { findSpell } from "../src/content/srd.js";
import { buildTools } from "../src/tools/entities.js";
import { newState, type CampaignState } from "../src/store/state.js";

const abilities = { str: 10, dex: 14, con: 13, int: 15, wis: 12, cha: 8 };

/** A queued-face rng: each call hand-rolls one die to the given face. */
function queue(faces: { face: number; sides: number }[]): () => number {
  let i = 0;
  return () => {
    const f = faces[i++ % faces.length]!;
    return (f.face - 0.5) / f.sides;
  };
}
const d20 = (face: number) => ({ face, sides: 20 });
const d10 = (face: number) => ({ face, sides: 10 });
const d6 = (face: number) => ({ face, sides: 6 });

function wizardState(level = 3): CampaignState {
  const state = newState("spells");
  state.character = createSheet({ name: "Mira", class: "wizard", level, abilities });
  state.entities["goblin-1"] = {
    id: "goblin-1", name: "Goblin One", kind: "creature", description: "scavenger",
    hp: { current: 7, max: 7 }, ac: 15, statblock: "goblin", notes: {},
  };
  return state;
}

describe("spell rules (engine)", () => {
  it("parses the pack's level text", () => {
    expect(spellLevel("Cantrip")).toBe(0);
    expect(spellLevel("cantrip")).toBe(0);
    expect(spellLevel("1st-level")).toBe(1);
    expect(spellLevel("2nd-level")).toBe(2);
    expect(spellLevel("9th-level")).toBe(9);
    expect(() => spellLevel("banana")).toThrow(/unreadable spell level/);
  });

  it("carries the SRD full-caster slot table", () => {
    expect(FULL_CASTER_SLOTS[1]).toEqual([2]);
    expect(FULL_CASTER_SLOTS[20]).toEqual([4, 3, 3, 3, 3, 2, 2, 1, 1]);
    expect(slotsForLevel(1, "wizard")).toEqual({ "1": 2 });
    expect(slotsForLevel(5, "wizard")).toEqual({ "1": 4, "2": 3, "3": 2 });
    expect(slotsForLevel(5, "fighter")).toEqual({}); // not a full caster (gap 17)
  });

  it("refuses a cantrip slot, a slot below the spell, and a missing slot", async () => {
    const fireBolt = (await findSpell("fire bolt"))!;
    expect(fireBolt.level).toBe("Cantrip");
    expect(() => planCast(fireBolt, 1, { max: { "1": 2 }, used: {} })).toThrow(/cantrip/);

    const acidArrow = (await findSpell("acid arrow"))!;
    expect(() =>
      planCast(acidArrow, 1, { max: { "1": 4, "2": 2 }, used: {} }),
    ).toThrow(/needs a level-2 slot or higher, not level 1/);
    expect(() => planCast(acidArrow, 2, { max: { "2": 2 }, used: { "2": 2 } })).toThrow(
      /no level-2 spell slots left \(slots: 2nd 0\/2\)/,
    );
  });

  it("allows an upcast only when the spell carries higherLevel text", async () => {
    const acidArrow = (await findSpell("acid arrow"))!;
    expect(planCast(acidArrow, 3, { max: { "3": 2 }, used: {} })).toMatchObject({ spellLevel: 2, slotLevel: 3, upcast: 1 });
    const shield = (await findSpell("shield"))!;
    expect(shield.higherLevel).toBeUndefined();
    expect(() => planCast(shield, 2, { max: { "2": 3 }, used: {} })).toThrow(/cannot be cast at a higher level/);
  });

  it("consumes a slot without mutating the input", () => {
    const slots = { max: { "1": 2 }, used: {} };
    const after = consumeSlot(slots, 1);
    expect(after).toEqual({ max: { "1": 2 }, used: { "1": 1 } });
    expect(slots.used).toEqual({});
    expect(remainingSlots(after, 1)).toBe(1);
    expect(slotSummary(after)).toBe("1st 1/2");
    expect(slotSummary({ max: {}, used: {} })).toBe("");
  });
});

describe("cast_spell", () => {
  const tools = buildTools();
  const cast = (args: Record<string, unknown>, ctx: { state: CampaignState; rng?: () => number }) =>
    tools.get("cast_spell")!.run(args, ctx);

  it("needs a character and a known spell", async () => {
    await expect(cast({ spell: "fire bolt" }, { state: newState("t") })).rejects.toMatchObject({
      code: "invalid_operation",
      message: /no character yet/,
    });
    await expect(cast({ spell: "flumph blast" }, { state: wizardState() })).rejects.toMatchObject({ code: "not_found" });
  });

  it("a cantrip spends no slot; a natural 20 crits and the damage is the tool's own roll", async () => {
    const state = wizardState(3); // slots 1st 4/4, 2nd 2/2
    const result = await cast(
      { spell: "fire bolt", attackAbility: "int", damageDice: "1d10", damageType: "fire", target: "Goblin One" },
      { state, rng: queue([d20(20), d10(4), d10(6)]) }, // crit → 1d10 + 1d10
    );
    const json = result.json as {
      slotLevel: string;
      slotsRemaining: string;
      attack: { hit: boolean; crit: boolean; damage: number; damageRecord: { expression: string; total: number } };
      hpAfter: number;
      spellText: string;
    };
    expect(json.slotLevel).toBe("cantrip");
    expect(json.slotsRemaining).toBe("1st 4/4, 2nd 2/2");
    expect(json.attack).toMatchObject({ hit: true, crit: true, damage: 10 });
    expect(json.attack.damageRecord.expression).toBe("1d10+1d10+0");
    expect(state.character!.slots.used).toEqual({});
    expect(state.entities["goblin-1"]!.hp!.current).toBe(0);
    expect(json.hpAfter).toBe(0);
    expect(json.spellText.length).toBeGreaterThan(0);
    expect(state.diceLog).toHaveLength(2);
    expect(state.diceLog[1]).toMatchObject({ expression: "1d10+1d10+0", reason: "spell damage: Fire Bolt", total: 10 });
  });

  it("a leveled spell spends one slot of its own level", async () => {
    const state = wizardState(3);
    const result = await cast({ spell: "shield" }, { state });
    expect((result.json as { slotLevel: number }).slotLevel).toBe(1);
    expect(state.character!.slots.used).toEqual({ "1": 1 });
    expect((result.json as { slotsRemaining: string }).slotsRemaining).toBe("1st 3/4, 2nd 2/2");
  });

  it("refuses a slot below the spell's level, and an empty slot", async () => {
    await expect(
      cast({ spell: "acid arrow", slotLevel: 1, saveAbility: "dex", dc: 13, damageDice: "4d4", target: "Goblin One" }, { state: wizardState(3) }),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /needs a level-2 slot or higher/ });

    const state = wizardState(1); // slots: 1st 2/2
    await cast({ spell: "shield" }, { state });
    await cast({ spell: "shield" }, { state });
    await expect(cast({ spell: "shield" }, { state })).rejects.toMatchObject({
      code: "invalid_operation",
      message: /no level-1 spell slots left/,
    });
  });

  it("uses the parameters the spell's text gives, and needs them", async () => {
    const state = wizardState(3);
    await expect(
      cast({ spell: "shield", attackAbility: "int" }, { state }),
    ).rejects.toMatchObject({ code: "invalid_args", message: /spell attack needs damageDice/ });
    await expect(
      cast({ spell: "burning hands", saveAbility: "dex", damageDice: "3d6" }, { state }),
    ).rejects.toMatchObject({ code: "invalid_args", message: /needs dc/ });
    await expect(
      cast({ spell: "burning hands", saveAbility: "dex", dc: 13, damageDice: "3d6", attackAbility: "int" }, { state }),
    ).rejects.toMatchObject({ code: "invalid_args", message: /not both/ });
  });

  it("a save spell halves its rolled damage on a successful save", async () => {
    const state = wizardState(3);
    const result = await cast(
      { spell: "burning hands", saveAbility: "dex", dc: 13, damageDice: "2d6", damageType: "fire", halfOnSave: true, target: "Goblin One" },
      { state, rng: queue([d20(15), d6(5), d6(6)]) }, // goblin dex +2 → 17 vs DC 13 saves; 2d6 = 11 → 5
    );
    const json = result.json as {
      save: { success: boolean; total: number; modifier: number };
      damage: number;
      damageRecord: { expression: string; total: number };
      hpAfter: number;
    };
    expect(json.save).toMatchObject({ success: true, modifier: 2 });
    expect(json.damageRecord).toMatchObject({ expression: "2d6+0", total: 11 });
    expect(json.damage).toBe(5); // floor(11 / 2) — from the roll, never invented
    expect(json.hpAfter).toBe(2);
    expect(state.entities["goblin-1"]!.hp!.current).toBe(2);
    expect(state.diceLog.map((e) => e.reason)).toEqual(["save vs Burning Hands (Goblin One)", "spell damage: Burning Hands"]);
  });

  it("a failed save takes the whole roll", async () => {
    const state = wizardState(3);
    const result = await cast(
      { spell: "burning hands", saveAbility: "dex", dc: 20, damageDice: "2d6", halfOnSave: true, target: "Goblin One" },
      { state, rng: queue([d20(3), d6(5), d6(6)]) }, // 3 + 2 = 5 fails; 11 damage, no halving
    );
    expect((result.json as { save: { success: boolean } }).save.success).toBe(false);
    expect((result.json as { damage: number }).damage).toBe(11);
    expect((result.json as { hpAfter: number }).hpAfter).toBe(0);
  });

  it("enforces one concentration spell at a time", async () => {
    const state = wizardState(5);
    await cast({ spell: "bless" }, { state });
    expect(state.character!.concentration).toEqual({ spell: "bless" });
    const second = await cast({ spell: "magic missile" }, { state });
    expect((second.json as { concentrationReplaced?: string }).concentrationReplaced).toBe("bless");
    expect(state.character!.concentration).toEqual({ spell: "magic-missile" });
  });
});
