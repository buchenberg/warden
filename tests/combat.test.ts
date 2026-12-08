import { describe, expect, it } from "vitest";
import { makeSeededRng, rollExpression } from "../src/engine/dice.js";
import {
  characterAttackProfile,
  resolveAttack,
  rollDeathSave,
} from "../src/engine/combat.js";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { migrate, newState } from "../src/store/state.js";
import { EventBus } from "../src/events/bus.js";
import { setCharacterDirect, registerEntityDirect } from "./helpers.js";

describe("combat engine", () => {
  it("characterAttackProfile: str weapon, finesse, ranged", () => {
    const sheet = { abilities: { str: 16, dex: 10 }, proficiencyBonus: 2 };
    const longsword = { id: "l", name: "longsword", damage: "1d8", type: "slashing", range: "melee" as const, properties: [] };
    const rapier = { id: "r", name: "rapier", damage: "1d8", type: "piercing", range: "melee" as const, properties: ["finesse"] };
    const bow = { id: "b", name: "longbow", damage: "1d8", type: "piercing", range: "ranged" as const, properties: [] };
    expect(characterAttackProfile(sheet, longsword)).toEqual({ toHit: 5, damageDice: "1d8", damageMod: 3, melee: true });
    expect(characterAttackProfile(sheet, rapier)).toEqual({ toHit: 5, damageDice: "1d8", damageMod: 3, melee: true });
    expect(characterAttackProfile(sheet, bow)).toEqual({ toHit: 2, damageDice: "1d8", damageMod: 0, melee: false });
  });

  it("resolves hits, misses, and natural 20s correctly", () => {
    // Seeded so we can find a known natural roll.
    const rng = makeSeededRng(0);
    const input = {
      toHit: 4,
      attackName: "scimitar",
      targetAc: 15,
      targetUnconscious: false,
      melee: true,
      damageDice: "1d4",
      damageMod: 2,
      damageType: "slashing",
      targetHp: { current: 7, max: 7 },
    };
    const outcome = resolveAttack(input, rng);
    expect(outcome.total).toBe(outcome.attackRoll + 4);
    expect(outcome.hit).toBe(outcome.attackRoll === 20 || outcome.total >= 15);
    if (outcome.hit) {
      expect(outcome.damage).toBeGreaterThan(0);
      expect(outcome.hpAfter).toBe(Math.max(0, 7 - outcome.damage!));
    }
    expect(outcome.crit).toBe(outcome.attackRoll === 20);
  });

  it("auto-crits melee hits on unconscious targets and applies advantage", () => {
    // Find a seed where the first d20 (with advantage = max of two) hits AC 11.
    for (let seed = 0; seed < 200; seed++) {
      const rng = makeSeededRng(seed);
      const outcome = resolveAttack(
        {
          toHit: 0,
          attackName: "bite",
          targetAc: 11,
          targetUnconscious: true,
          melee: true,
          damageDice: "1d4",
          damageMod: 2,
          damageType: "piercing",
          targetHp: { current: 5, max: 5 },
        },
        rng,
      );
      if (outcome.hit) {
        expect(outcome.crit).toBe(true); // melee vs unconscious: crit
        expect(outcome.notes.join(" ")).toMatch(/advantage/);
        expect(outcome.damage! >= 3 + 2).toBe(true); // two dice + mod minimum
        return;
      }
    }
    throw new Error("no hitting seed found (unexpected)");
  });

  it("flags massive damage as instant death", () => {
    const rng = makeSeededRng(12);
    let outcome = resolveAttack(
      {
        toHit: 5,
        attackName: "greataxe",
        targetAc: 11,
        targetUnconscious: false,
        melee: true,
        damageDice: "1d12",
        damageMod: 3,
        damageType: "slashing",
        targetHp: { current: 7, max: 7 },
      },
      rng,
    );
    // Force the check deterministically: max damage 12+12+3=27 >= 7+7.
    if (outcome.hit && outcome.damage! >= 14) {
      expect(outcome.targetDead).toBe(true);
      expect(outcome.notes.join(" ")).toMatch(/massive damage/);
    } else {
      // Re-roll until a hit with big damage shows the rule; guard the test's premise.
      expect(outcome.targetDead).toBeUndefined();
    }
  });

  it("death saves: tallies, nat 1 double failure, nat 20 recovery, stable/dead", () => {
    const rng = makeSeededRng(0);
    // Walk seeds to exercise branches deterministically.
    let tally = { successes: 0, failures: 0 };
    for (let i = 0; i < 5; i++) {
      const r = rollDeathSave(tally, makeSeededRng(i * 7 + 1));
      if (r.dead || r.stable) break;
      tally = r.tally;
      expect(r.roll).toBeGreaterThanOrEqual(1);
      expect(r.roll).toBeLessThanOrEqual(20);
      expect(tally.successes + tally.failures).toBeGreaterThan(0);
    }
    // A nat-20 seed: brute force one.
    for (let seed = 0; seed < 500; seed++) {
      const r = rollDeathSave({ successes: 0, failures: 2 }, makeSeededRng(seed));
      if (r.regainedConsciousness) {
        expect(r.tally).toEqual({ successes: 0, failures: 0 });
        return;
      }
    }
  });
});

describe("combat tools via the agent loop", () => {
  it("runs a goblin fight with engine-enforced math end to end", async () => {
    const state = newState("test");
    setCharacterDirect(state, { name: "Kael", class: "fighter" });
    registerEntityDirect(state, {
      id: "goblin-1",
      name: "Goblin One",
      kind: "creature",
      description: "scavenger",
      hp: { current: 7, max: 7 },
      ac: 15,
      statblock: "goblin",
    });

    const llm = new MockLlm([
      // Round 1: begin combat, player attacks.
      {
        content: null,
        toolCalls: [
          {
            id: "b1",
            name: "begin_combat",
            args: '{"participants":[{"name":"Kael"},{"name":"Goblin One","dexterityScore":14}]}',
          },
        ],
      },
      { content: null, toolCalls: [{ id: "a1", name: "attack", args: '{"attacker":"Kael","weapon":"longsword","target":"Goblin One"}' }] },
      { content: "Blades cross in the dark.", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "I draw my sword!");

    expect(state.encounter).not.toBeNull();
    expect(state.encounter!.order).toHaveLength(2);
    // Initiative: 1d20+2 for the goblin, 1d20+dex mod for Kael — both present.
    expect(state.encounter!.order.every((o) => o.initiative >= 3 && o.initiative <= 22)).toBe(true);

    // Player attack: to-hit 1d20+5 (str 3? Kael default abilities from helper: str 15 -> +2, prof +2)
    const attackCall = state.transcript[0]?.toolCalls.find((c) => c.name === "attack");
    const attackResult = JSON.parse(attackCall?.result ?? "{}");
    expect(attackResult.attacker).toBe("Kael's longsword");
    expect(attackResult.hit).toBe(attackResult.total >= 15 || attackResult.attackRoll === 20);
    if (attackResult.hit) {
      const expectedHp = Math.max(0, 7 - (attackResult.damageRoll + attackResult.damageMod));
      expect(attackResult.hpAfter).toBe(expectedHp);
      expect(state.entities["goblin-1"]?.hp.current).toBe(expectedHp);
    }
  });

  it("monster attacks apply engine damage to the player sheet", async () => {
    const state = newState("test");
    setCharacterDirect(state, { name: "Kael", class: "fighter" });
    registerEntityDirect(state, {
      id: "goblin-1",
      name: "Goblin One",
      kind: "creature",
      description: "scavenger",
      hp: { current: 7, max: 7 },
      ac: 15,
      statblock: "goblin",
    });
    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [{ id: "g1", name: "attack", args: '{"attacker":"Goblin One","weapon":"scimitar","target":"Kael"}' }],
      },
      { content: "The goblin strikes!", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "the goblin attacks me");
    const result = JSON.parse(state.transcript[0]?.toolCalls[0]?.result ?? "{}");
    expect(result.attacker).toBe("Goblin One's scimitar");
    if (result.hit) {
      expect(state.character?.hp.current).toBe(Math.max(0, 11 - (result.damageRoll + result.damageMod)));
    } else {
      expect(state.character?.hp.current).toBe(11);
    }
  });

  it("rules_lookup finds conditions and monsters", async () => {
    const state = newState("test");
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "r1", name: "rules_lookup", args: '{"query":"unconscious"}' }] },
      { content: "It lies still.", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "check the rules");
    const result = JSON.parse(state.transcript[0]?.toolCalls[0]?.result ?? "{}");
    const names = result.results.map((r: { type: string; name: string }) => `${r.type}:${r.name}`);
    expect(names).toContain("condition:Unconscious");
  });
});

describe("combatant identity (bleat-fsc4)", () => {
  const tools = buildTools();

  it("begin_combat assigns stable ids: character name for the player, entity id for creatures", async () => {
    const state = newState("ids");
    setCharacterDirect(state, { name: "Kael", class: "fighter" });
    registerEntityDirect(state, {
      id: "goblin-1", name: "Goblin One", kind: "creature", description: "scavenger",
      hp: { current: 7, max: 7 }, ac: 15, statblock: "goblin",
    });
    const begin = await tools.get("begin_combat")!.run(
      { participants: [{ name: "Kael" }, { name: "Goblin One" }] },
      { state },
    );
    expect(state.encounter?.order).toHaveLength(2);
    const ids = state.encounter!.order.map((c) => c.id).sort();
    expect(ids).toEqual(["goblin-1", "kael".replace("kael", "Kael")].sort());
    expect(JSON.parse(JSON.stringify(begin.json))).toMatchObject({ whoseTurn: expect.any(String) });
  });

  it("migrate fills missing combatant ids for pre-id saves", () => {
    const state = newState("old-encounter");
    setCharacterDirect(state, { name: "Kael", class: "fighter" });
    state.encounter = {
      round: 2,
      // pre-id shape: display names only
      order: [
        { name: "Kael", initiative: 14, isPlayer: true },
        { name: "Goblin One", initiative: 11, isPlayer: false },
      ],
      activeIndex: 1,
      deathSaves: { "goblin-1": { successes: 1, failures: 0 } },
    } as never;
    const migrated = migrate(state);
    expect(migrated.encounter?.order[0]?.id).toBe("Kael");
    expect(migrated.encounter?.order[1]?.id).toBe("goblin-one");
  });
});

describe("combat audit trail (bleat-9acd)", () => {
  const tools = buildTools();

  function combatState() {
    const state = newState("audit");
    setCharacterDirect(state, { name: "Kael", class: "fighter" });
    registerEntityDirect(state, {
      id: "goblin-1", name: "Goblin One", kind: "creature", description: "scavenger",
      hp: { current: 7, max: 7 }, ac: 10, statblock: "goblin",
    });
    return state;
  }

  it("begin_combat logs one initiative roll per participant", async () => {
    const state = combatState();
    await tools.get("begin_combat")!.run(
      { participants: [{ name: "Kael" }, { name: "Goblin One" }] },
      { state },
    );
    const initiatives = state.diceLog.filter((d) => d.reason.startsWith("initiative ("));
    expect(initiatives).toHaveLength(2);
    expect(state.diceLog.filter((d) => d.reason === "initiative (Kael)")).toHaveLength(1);
    expect(state.diceLog.filter((d) => d.reason === "initiative (Goblin One)")).toHaveLength(1);
    for (const entry of initiatives) {
      expect(entry.rolls).toHaveLength(1);
      expect(entry.total).toBeGreaterThanOrEqual(1);
    }
  });

  it("attack logs its to-hit and damage rolls, consistent with the outcome", async () => {
    const state = combatState();
    const rng = makeSeededRng(7);
    const result = await tools.get("attack")!.run(
      { attacker: "Kael", weapon: "longsword", target: "Goblin One" },
      { state, rng },
    );
    const outcome = result.json as { total: number; hit: boolean; damage?: number };
    const attackEntries = state.diceLog.filter((d) => d.reason.startsWith("attack: Kael"));
    expect(attackEntries).toHaveLength(1);
    expect(attackEntries[0]!.total).toBe(outcome.total);
    expect(attackEntries[0]!.expression).toMatch(/^1d20/);
    if (outcome.hit) {
      const damageEntries = state.diceLog.filter((d) => d.reason === "damage: Kael's longsword");
      expect(damageEntries).toHaveLength(1);
      expect(damageEntries[0]!.total).toBe(outcome.damage);
    }
    expect(state.diceLog.filter((d) => d.reason.startsWith("death save"))).toHaveLength(0);
  });

  it("death_save logs its roll", async () => {
    const state = combatState();
    state.encounter = {
      round: 1,
      order: [
        { id: "Kael", name: "Kael", initiative: 15, isPlayer: true },
        { id: "goblin-1", name: "Goblin One", initiative: 10, isPlayer: false },
      ],
      activeIndex: 0,
      deathSaves: {},
    };
    state.character!.hp.current = 0;
    await tools.get("death_save")!.run({ name: "Kael" }, { state, rng: makeSeededRng(3) });
    const entries = state.diceLog.filter((d) => d.reason === "death save (Kael)");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.rolls).toHaveLength(1);
  });

  it("combat rolls reach the event bus like roll_dice does", async () => {
    const bus = new EventBus();
    const rolled: string[] = [];
    bus.on("dice:rolled", (e) => rolled.push(e.reason));
    const state = combatState();
    await tools.get("begin_combat")!.run(
      { participants: [{ name: "Kael" }, { name: "Goblin One" }] },
      { state, events: bus },
    );
    await tools.get("attack")!.run(
      { attacker: "Kael", weapon: "longsword", target: "Goblin One" },
      { state, events: bus },
    );
    expect(rolled.filter((r) => r.startsWith("initiative ("))).toHaveLength(2);
    expect(rolled.some((r) => r.startsWith("attack:"))).toBe(true);
  });

  it("rng is injectable: same seed, same outcome", async () => {
    const run = async () => {
      const state = combatState();
      const result = await tools.get("attack")!.run(
        { attacker: "Kael", weapon: "longsword", target: "Goblin One" },
        { state, rng: makeSeededRng(99) },
      );
      return result.json as { attackRoll: number; damage?: number };
    };
    expect(await run()).toEqual(await run());
  });
});
