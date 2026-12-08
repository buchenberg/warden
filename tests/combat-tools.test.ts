import { describe, expect, it } from "vitest";
import { buildTools } from "../src/tools/entities.js";
import { ToolError } from "../src/tools/errors.js";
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
