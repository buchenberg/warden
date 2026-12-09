import { describe, expect, it } from "vitest";
import { abilityModifier, applyHpDelta, createSheet, proficiencyBonus } from "../src/engine/character.js";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { migrate, newState, type CharacterSheet, type LegacySave } from "../src/store/state.js";

describe("character engine", () => {
  it("derives level-1 stats from the standard array", () => {
    const sheet = createSheet({
      name: "Kael",
      class: "fighter",
      abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
    });
    expect(sheet.hp).toEqual({ current: 11, max: 11 }); // d10 + con mod (+1)
    expect(sheet.ac).toBe(12); // 10 + dex mod (+2)
    expect(sheet.proficiencyBonus).toBe(2);
    expect(sheet.conditions).toEqual([]);
  });

  it("computes modifiers and proficiency correctly", () => {
    expect(abilityModifier(10)).toBe(0);
    expect(abilityModifier(9)).toBe(-1);
    expect(abilityModifier(20)).toBe(5);
    expect(proficiencyBonus(1)).toBe(2);
    expect(proficiencyBonus(5)).toBe(3);
    expect(proficiencyBonus(9)).toBe(4);
  });

  it("applyHpDelta: one clamp for every HP change — pure, capped, down not dead", () => {
    const hp = { current: 7, max: 10 };
    expect(applyHpDelta(hp, -4)).toEqual({ current: 3, max: 10, down: false });
    expect(applyHpDelta(hp, -20)).toEqual({ current: 0, max: 10, down: true }); // floors at 0
    expect(applyHpDelta(hp, 99)).toEqual({ current: 10, max: 10, down: false }); // caps at max
    expect(applyHpDelta({ current: 7, max: 10 }, -2.5)).toEqual({ current: 5, max: 10, down: false }); // rounds
    // pure: the input pool is never mutated — callers own the assignment
    expect(hp).toEqual({ current: 7, max: 10 });
    expect(() => applyHpDelta(hp, Number.NaN)).toThrow(/must be a number/);
  });

  it("rejects invalid sheets", () => {
    expect(() => createSheet({ name: "", class: "fighter", abilities: {} })).toThrow();
    expect(() => createSheet({ name: "K", class: "pirate", abilities: {} })).toThrow(/unknown class/);
    expect(() =>
      createSheet({ name: "K", class: "fighter", abilities: { str: 99, dex: 14, con: 13, int: 12, wis: 10, cha: 8 } }),
    ).toThrow(/ability str/);
    expect(() => createSheet({ name: "K", class: "fighter", level: 21, abilities: {} })).toThrow(/level/);
  });
});

describe("entity tools via the agent loop", () => {
  const sheetArgs = {
    name: "Kael",
    class: "fighter",
    abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
  };

  it("creates a character through set_character, then damage persists through update_entity", async () => {
    const state = newState("test");
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "c1", name: "set_character", args: JSON.stringify(sheetArgs) }] },
      { content: "Kael stands ready.", toolCalls: [] },
      {
        content: null,
        toolCalls: [
          { id: "c2", name: "roll_dice", args: '{"expression":"1d8+3","reason":"goblin spear damage"}' },
        ],
      },
      {
        content: null,
        toolCalls: [{ id: "c3", name: "update_entity", args: '{"name":"Kael","hp_delta":-6}' }],
      },
      { content: "The spear bites deep — Kael staggers, badly wounded.", toolCalls: [] },
    ]);

    await runTurn(llm, buildTools(), { state }, "I ready my weapon.");
    expect(state.character?.hp.current).toBe(11);
    await runTurn(llm, buildTools(), { state }, "The goblin stabs me.");

    // Acceptance for milestone 2: damage persists and is correctly recorded.
    expect(state.character?.hp.current).toBe(5);
    expect(state.character?.hp.max).toBe(11);
    const update = state.transcript[1]?.toolCalls.find((t) => t.name === "update_entity");
    expect(JSON.parse(update?.result ?? "{}").changes).toContain("hp -6 → 5/11");
  });

  it("heals, tracks inventory, gold, and clamps at 0 hp", async () => {
    const state = newState("test");
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "c1", name: "set_character", args: JSON.stringify(sheetArgs) }] },
      { content: null, toolCalls: [{ id: "c2", name: "update_entity", args: '{"name":"Kael","hp_delta":-20}' }] },
      { content: "Down!", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "ambush");
    expect(state.character?.hp.current).toBe(0); // clamped, not negative

    const llm2 = new MockLlm([
      { content: null, toolCalls: [{ id: "c3", name: "update_entity", args: '{"name":"Kael","hp_delta":4,"add_items":[{"name":"healing potion","qty":2}],"gold_delta":25}' }] },
      { content: "Kael drinks and loots.", toolCalls: [] },
    ]);
    await runTurn(llm2, buildTools(), { state }, "heal and loot");
    expect(state.character?.hp.current).toBe(4);
    expect(state.character?.inventory).toEqual([{ name: "healing potion", qty: 2, description: undefined }]);
    expect(state.character?.gold).toBe(25);
  });

  it("registers NPCs, sets notes, and query_entity finds them", async () => {
    const state = newState("test");
    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [
          { id: "c1", name: "update_entity", args: '{"name":"Old Marn","create":{"kind":"npc","description":"innkeeper"},"set_notes":{"mood":"suspicious"}}' },
          { id: "c2", name: "query_entity", args: '{"name":"old marn"}' },
        ],
      },
      { content: "Marn eyes you over the bar.", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "talk to the innkeeper");
    expect(Object.keys(state.entities)).toContain("old-marn");
    expect(state.entities["old-marn"]?.notes.mood).toBe("suspicious");
  });

  it("succeeds when update_entity only registers a new entity", async () => {
    const state = newState("test");
    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [{ id: "c1", name: "update_entity", args: '{"name":"goblin","create":{"kind":"creature","description":"scavenger","hpMax":7}}' }],
      },
      { content: "It snarls.", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "a goblin appears");
    const result = JSON.parse(state.transcript[0]?.toolCalls[0]?.result ?? "{}");
    expect(result.error).toBeUndefined();
    expect(result.changes).toContain("registered creature: goblin");
    expect(state.entities["goblin"]?.hp).toEqual({ current: 7, max: 7 });
  });

  it("migrates old saves missing newer fields", () => {
    const old: LegacySave = {
      ...newState("old"),
      character: { name: "K", class: "fighter", level: 1, abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 }, hp: { current: 10, max: 10 }, ac: 10, proficiencyBonus: 2 },
    };
    delete old.entities;
    const migrated = migrate(old);
    expect(migrated.entities).toEqual({});
    expect(migrated.character?.inventory).toEqual([]);
    expect(migrated.character?.gold).toBe(0);
  });
});

describe("update_entity atomicity (validate before mutate)", () => {
  const makeState = () => {
    const state = newState("atomic");
    state.character = createSheet({
      name: "Kael",
      class: "fighter",
      abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
    });
    state.character.inventory.push({ name: "rope", qty: 1 });
    return state;
  };
  const updateEntity = () => buildTools().get("update_entity")!;

  it("applies nothing when any part of the call is invalid", async () => {
    const state = makeState();
    await expect(
      updateEntity().run({ name: "Kael", hp_delta: -4, remove_items: [{ name: "torch" }] }, { state }),
    ).rejects.toMatchObject({ code: "not_found" });
    // the damage must NOT have been applied before the item check failed
    expect(state.character?.hp.current).toBe(11);
    expect(state.character?.inventory).toHaveLength(1);
  });

  it("does not register an entity when a later change in the same call fails", async () => {
    const state = makeState();
    await expect(
      updateEntity().run(
        { name: "barkeep", create: { kind: "npc", description: "innkeeper" }, hp_delta: -2 },
        { state },
      ),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /no HP to change/ });
    expect(state.entities["barkeep"]).toBeUndefined();
  });

  it("validates cumulative removals within one call", async () => {
    const state = makeState();
    await expect(
      updateEntity().run(
        { name: "Kael", remove_items: [{ name: "rope", qty: 1 }, { name: "rope", qty: 1 }] },
        { state },
      ),
    ).rejects.toMatchObject({ code: "invalid_operation" });
    expect(state.character?.inventory[0]?.qty).toBe(1);
  });

  it("rejects character-only changes aimed at an entity", async () => {
    const state = makeState();
    state.entities["goblin"] = {
      id: "goblin", name: "goblin", kind: "creature", description: "scavenger",
      hp: { current: 7, max: 7 }, ac: 15, notes: {},
    };
    await expect(
      updateEntity().run({ name: "goblin", add_items: [{ name: "sword" }] }, { state }),
    ).rejects.toMatchObject({ code: "invalid_args", message: /only apply to the player character/ });
  });
});

describe("set_character", () => {
  const setCharacter = () => buildTools().get("set_character")!;
  const sheetOf = (r: { json: unknown }) => (r.json as { character: CharacterSheet }).character;

  it("uses the standard array when no abilities are given", async () => {
    const state = newState("test");
    const sheet = sheetOf(await setCharacter().run({ name: "Kael", class: "fighter" }, { state }));
    expect(sheet.abilities).toEqual({ str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 });
    expect(sheet.hp).toEqual({ current: 11, max: 11 }); // d10 hit die + con +1
    expect(sheet.ac).toBe(12); // 10 + dex +2
    expect(state.character?.name).toBe("Kael");
  });

  it("treats an empty abilities object as no scores", async () => {
    const sheet = sheetOf(await setCharacter().run({ name: "Kael", class: "rogue", abilities: {} }, { state: newState("test") }));
    expect(sheet.abilities.str).toBe(15);
  });

  it("does not require abilities in its schema, but requires all six when present", () => {
    const params = setCharacter().spec.parameters as { required: string[]; properties: { abilities: { required: string[] } } };
    expect(params.required).toEqual(["name", "class"]);
    expect(params.properties.abilities.required).toEqual(["str", "dex", "con", "int", "wis", "cha"]);
  });

  it("accepts scores a model sent as numeric strings", async () => {
    const sheet = sheetOf(
      await setCharacter().run(
        { name: "Kael", class: "fighter", abilities: { str: "15", dex: 14, con: 13, int: 12, wis: 10, cha: 8 } },
        { state: newState("test") },
      ),
    );
    expect(sheet.abilities.str).toBe(15);
  });

  it("refuses some-but-not-all scores, naming what is missing and how to recover", async () => {
    const state = newState("test");
    // run() throws synchronously here, so this is toThrow rather than rejects.
    expect(() =>
      setCharacter().run(
        { name: "Kael", class: "fighter", abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10 } },
        { state },
      ),
    ).toThrow(/missing: cha\).*standard array/);
    expect(state.character).toBeNull();
  });
});

describe("update_entity results are compact", () => {
  const updateEntity = () => buildTools().get("update_entity")!;

  it("return the numbers narration must match, with inventory only when it changed", async () => {
    const state = newState("test");
    state.character = createSheet({ name: "Kael", class: "fighter" });

    const added = await updateEntity().run({ name: "Kael", add_items: [{ name: "torch" }, { name: "rope", qty: 2 }] }, { state });
    expect((added.json as { character: { inventory: unknown } }).character.inventory).toEqual([
      { name: "torch", qty: 1 },
      { name: "rope", qty: 2 },
    ]);

    const hurt = await updateEntity().run({ name: "Kael", hp_delta: -4 }, { state });
    const view = (hurt.json as { character: Record<string, unknown> }).character;
    expect(view.hp).toEqual({ current: 7, max: 11 });
    expect(view.ac).toBe(12);
    expect(view).not.toHaveProperty("inventory");
    expect(view).not.toHaveProperty("abilities");
    expect(hurt.json).toMatchObject({ changes: ["hp -4 → 7/11"] });
  });
});
