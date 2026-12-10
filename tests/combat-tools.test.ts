import { describe, expect, it } from "vitest";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";
import { makeSeededRng } from "../src/engine/dice.js";
import { createSheet } from "../src/engine/character.js";
import type { Entity } from "../src/store/state.js";

describe("combat tool edge cases (error contract + turn order)", () => {
  const tools = buildTools();

  function stateWith(overrides: Record<string, Entity> = {}) {
    const state = newState("edges");
    state.character = createSheet({
      name: "Kael",
      class: "fighter",
      abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
    });
    state.entities = {
      "goblin-1": {
        id: "goblin-1", name: "Goblin One", kind: "creature", description: "scavenger",
        hp: { current: 7, max: 7 }, ac: 15, statblock: "goblin", notes: {},
      },
      mystery: {
        id: "mystery", name: "Mystery", kind: "creature", description: "shapeless",
        hp: { current: 5, max: 5 }, ac: 12, notes: {},
      },
      ghost: {
        id: "ghost", name: "Ghost", kind: "creature", description: "unstatted",
        notes: {},
      },
      ...overrides,
    };
    return state;
  }

  it("attack: unknown weapon is not_found", async () => {
    await expect(
      tools.get("attack")!.run({ attacker: "Kael", weapon: "lightsaber", target: "Goblin One" }, { state: stateWith() }),
    ).rejects.toMatchObject({ code: "not_found", message: /unknown weapon/ });
  });

  it("attack: an unarmed strike is a punch, not a club — 1 + STR damage, STR+prof to hit", async () => {
    // AC 5: any roll hits, so the damage record is always there to assert on.
    const state = stateWith({ "goblin-1": {
      id: "goblin-1", name: "Goblin One", kind: "creature", description: "scavenger",
      hp: { current: 7, max: 7 }, ac: 5, statblock: "goblin", notes: {},
    } });
    const outcome = await tools.get("attack")!.run(
      { attacker: "Kael", weapon: "unarmed strike", target: "Goblin One" },
      { state, rng: makeSeededRng(1) },
    );
    const json = outcome.json as { attacker: string; attackRecord: { expression: string }; damageRecord: { expression: string; total: number } };
    // STR 15 (+2) + proficiency (+2) to hit; damage is the flat SRD line, 1 + 2.
    expect(json.attacker).toBe("Kael's unarmed strike");
    expect(json.attackRecord.expression).toBe("1d20+4");
    expect(json.damageRecord.expression).toBe("1+2");
    expect(json.damageRecord.total).toBe(3);
  });

  it("attack: a statblock creature without that attack lists what it has (invalid_operation)", async () => {
    await expect(
      tools.get("attack")!.run({ attacker: "Goblin One", weapon: "laser", target: "Kael" }, { state: stateWith() }),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /available: scimitar/ });
  });

  it("attack: a unique creature without a statblock needs the attack line (invalid_operation)", async () => {
    await expect(
      tools.get("attack")!.run({ attacker: "Mystery", weapon: "claw", target: "Kael" }, { state: stateWith() }),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /pass the attack line/ });
  });

  it("attack: an unregistered attacker without an attack line is invalid_operation", async () => {
    await expect(
      tools.get("attack")!.run({ attacker: "nobody", weapon: "claw", target: "Kael" }, { state: stateWith() }),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /pass the attack line/ });
  });

  it("attack: an unknown target is not_found", async () => {
    await expect(
      tools.get("attack")!.run({ attacker: "Kael", weapon: "longsword", target: "nobody" }, { state: stateWith() }),
    ).rejects.toMatchObject({ code: "not_found", message: /no combatant named/ });
  });

  it("attack: a target with no AC or HP is invalid_operation", async () => {
    await expect(
      tools.get("attack")!.run({ attacker: "Kael", weapon: "longsword", target: "Ghost" }, { state: stateWith() }),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /no AC or HP/ });
  });

  it("death_save: rejects creatures not at 0 HP (invalid_operation)", async () => {
    await expect(async () =>
      tools.get("death_save")!.run({ name: "Kael" }, { state: stateWith() }),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /not at 0 HP/ });
  });

  it("death_save: requires an active encounter", async () => {
    const state = stateWith();
    state.character!.hp.current = 0;
    await expect(async () =>
      tools.get("death_save")!.run({ name: "Kael" }, { state }),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /no active encounter/ });
  });

  it("next_combatant walks the order and wraps to a new round; end_combat clears it", async () => {
    const state = stateWith();
    const ctx = { state, rng: makeSeededRng(1) }; // Kael 15, Goblin One 3
    await tools.get("begin_combat")!.run(
      { participants: [{ name: "Kael" }, { name: "Goblin One" }] },
      ctx,
    );
    expect(state.encounter!.round).toBe(1);
    expect(state.encounter!.activeIndex).toBe(0);

    const next = await tools.get("next_combatant")!.run({}, ctx);
    expect((next.json as { whoseTurn: string }).whoseTurn).toBe("Goblin One");
    expect(state.encounter!.round).toBe(1);

    const wrap = await tools.get("next_combatant")!.run({}, ctx);
    expect((wrap.json as { whoseTurn: string; round: number }).whoseTurn).toBe("Kael");
    expect(state.encounter!.round).toBe(2);

    const ended = await tools.get("end_combat")!.run({}, ctx);
    expect((ended.json as { ended: boolean }).ended).toBe(true);
    expect(state.encounter).toBeNull();
    await expect(async () => tools.get("end_combat")!.run({}, ctx)).rejects.toMatchObject({ code: "invalid_operation" });
    await expect(async () => tools.get("next_combatant")!.run({}, ctx)).rejects.toMatchObject({ code: "invalid_operation" });
  });

  it("begin_combat requires at least two named participants", async () => {
    const state = stateWith();
    await expect(async () =>
      tools.get("begin_combat")!.run({ participants: [{ name: "Kael" }] }, { state }),
    ).rejects.toMatchObject({ code: "invalid_args", message: /at least two participants/ });
    await expect(async () =>
      tools.get("begin_combat")!.run({ participants: [{ name: "Kael" }, { name: "" }] }, { state }),
    ).rejects.toMatchObject({ code: "invalid_args", message: /needs a name/ });
  });

  it("death_save resolves deterministically with an injected rng", async () => {
    const state = stateWith();
    state.encounter = {
      round: 1,
      order: [
        { id: "Kael", name: "Kael", initiative: 15, isPlayer: true },
        { id: "goblin-1", name: "Goblin One", initiative: 3, isPlayer: false },
      ],
      activeIndex: 0,
      deathSaves: {},
    };
    state.character!.hp.current = 0;
    // seed 0 rolls a 6: one failure
    const result = await tools.get("death_save")!.run({ name: "Kael" }, { state, rng: makeSeededRng(0) });
    expect(result.json).toMatchObject({ roll: 6, tally: { successes: 0, failures: 1 } });
    expect(state.encounter!.deathSaves["Kael"]).toEqual({ successes: 0, failures: 1 });
  });
});

describe("initiative enforcement in attack (bleat-ezbz)", () => {
  const tools = buildTools();

  function encounterState(activeIndex = 0) {
    const state = newState("initiative");
    state.character = createSheet({
      name: "Kael",
      class: "fighter",
      abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
    });
    state.entities = {
      "goblin-1": {
        id: "goblin-1", name: "Goblin One", kind: "creature", description: "scavenger",
        hp: { current: 7, max: 7 }, ac: 15, statblock: "goblin", notes: {},
      },
      lurker: {
        id: "lurker", name: "Lurker", kind: "creature", description: "ambusher",
        hp: { current: 5, max: 5 }, ac: 12, notes: {},
      },
    };
    state.encounter = {
      round: 1,
      order: [
        { id: "Kael", name: "Kael", initiative: 15, isPlayer: true },
        { id: "goblin-1", name: "Goblin One", initiative: 3, isPlayer: false },
      ],
      activeIndex,
      deathSaves: {},
    };
    return state;
  }

  it("the active combatant may attack", async () => {
    const state = encounterState(0); // Kael's turn
    const result = await tools.get("attack")!.run(
      { attacker: "Kael", weapon: "longsword", target: "Goblin One" },
      { state, rng: makeSeededRng(1) },
    );
    expect((result.json as { outOfInitiative?: boolean }).outOfInitiative).toBeUndefined();
  });

  it("a listed combatant cannot attack out of turn — the error says whose turn it is", async () => {
    const state = encounterState(1); // Goblin One's turn
    await expect(
      tools.get("attack")!.run({ attacker: "Kael", weapon: "longsword", target: "Goblin One" }, { state }),
    ).rejects.toMatchObject({
      code: "invalid_operation",
      message: "it is Goblin One's turn — Kael cannot attack now; call next_combatant when their turn comes",
    });
    // the goblin, whose turn it is, may attack
    const result = await tools.get("attack")!.run(
      { attacker: "Goblin One", weapon: "scimitar", target: "Kael" },
      { state, rng: makeSeededRng(1) },
    );
    expect((result.json as { outOfInitiative?: boolean }).outOfInitiative).toBeUndefined();
  });

  it("an attacker outside the initiative order is allowed and flagged (reaction/ambush)", async () => {
    const state = encounterState(0); // Kael's turn
    const result = await tools.get("attack")!.run(
      {
        attacker: "Lurker", weapon: "claw", target: "Kael",
        toHit: 4, damageDice: "1d4", damageMod: 1, range: "melee",
      },
      { state, rng: makeSeededRng(1) },
    );
    expect(result.json).toMatchObject({ outOfInitiative: true, note: expect.stringMatching(/initiative order/) });
  });

  it("no encounter: free-form combat still works", async () => {
    const state = encounterState(0);
    state.encounter = null;
    const result = await tools.get("attack")!.run(
      { attacker: "Kael", weapon: "longsword", target: "Goblin One" },
      { state, rng: makeSeededRng(1) },
    );
    expect((result.json as { outOfInitiative?: boolean }).outOfInitiative).toBeUndefined();
  });
});
