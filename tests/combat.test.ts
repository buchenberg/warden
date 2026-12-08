import { describe, expect, it } from "vitest";
import { makeSeededRng } from "../src/engine/dice.js";
import {
  characterAttackProfile,
  resolveAttack,
  rollDeathSave,
} from "../src/engine/combat.js";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { migrate, newState, type LegacySave } from "../src/store/state.js";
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

  it("resolves a miss: seed 0 rolls a 6, total 10 misses AC 15, no damage", () => {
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
    const outcome = resolveAttack(input, makeSeededRng(0));
    expect(outcome.attackRoll).toBe(6);
    expect(outcome.total).toBe(10);
    expect(outcome.hit).toBe(false);
    expect(outcome.crit).toBe(false);
    expect(outcome.damage).toBeUndefined();
    expect(outcome.hpAfter).toBeUndefined();
  });

  it("resolves a hit: seed 3 rolls a 15, damage 1d4(1)+2 = 3, target 7 -> 4", () => {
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
    const outcome = resolveAttack(input, makeSeededRng(3));
    expect(outcome.attackRoll).toBe(15);
    expect(outcome.hit).toBe(true);
    expect(outcome.crit).toBe(false);
    expect(outcome.damage).toBe(3);
    expect(outcome.hpAfter).toBe(4);
    expect(outcome.targetDown).toBe(false);
  });

  it("natural 20 (seed 36) always crits: doubled dice 1d4+1d4 = 6, +2 = 8", () => {
    const input = {
      toHit: 4,
      attackName: "scimitar",
      targetAc: 25, // only a nat 20 lands
      targetUnconscious: false,
      melee: true,
      damageDice: "1d4",
      damageMod: 2,
      damageType: "slashing",
      targetHp: { current: 7, max: 7 },
    };
    const outcome = resolveAttack(input, makeSeededRng(36));
    expect(outcome.attackRoll).toBe(20);
    expect(outcome.hit).toBe(true);
    expect(outcome.crit).toBe(true);
    expect(outcome.damageRoll).toBe(6); // two d4s: 2 + 4
    expect(outcome.damage).toBe(8);
    expect(outcome.hpAfter).toBe(0);
    expect(outcome.targetDown).toBe(true);
    expect(outcome.damageRecord?.expression).toBe("1d4+1d4+2");
  });

  it("auto-crits melee hits on unconscious targets and applies advantage (seed 5: 16)", () => {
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
      makeSeededRng(5),
    );
    expect(outcome.attackRoll).toBe(16);
    expect(outcome.hit).toBe(true);
    expect(outcome.crit).toBe(true); // melee vs unconscious: auto-crit
    expect(outcome.notes.join(" ")).toMatch(/advantage/);
    expect(outcome.notes.join(" ")).toMatch(/automatic critical hit/);
    expect(outcome.damage).toBe(6); // 1d4+1d4 = 4, +2
  });

  it("flags massive damage as instant death (seed 10: 14 damage vs 7/7)", () => {
    const outcome = resolveAttack(
      {
        toHit: 4,
        attackName: "greataxe",
        targetAc: 5,
        targetUnconscious: false,
        melee: true,
        damageDice: "1d8",
        damageMod: 6,
        damageType: "slashing",
        targetHp: { current: 7, max: 7 },
      },
      makeSeededRng(10),
    );
    expect(outcome.attackRoll).toBe(11);
    expect(outcome.hit).toBe(true);
    expect(outcome.crit).toBe(false);
    expect(outcome.damage).toBe(14); // 1d8(8) + 6
    expect(outcome.targetDead).toBe(true); // 14 >= 7 + 7
    expect(outcome.notes.join(" ")).toMatch(/massive damage/);
  });

  it("death saves: failure, nat 1 double failure, nat 20 recovery, stable, dead", () => {
    // seed 0: a 6 — one failure
    const fail = rollDeathSave({ successes: 0, failures: 0 }, makeSeededRng(0));
    expect(fail.roll).toBe(6);
    expect(fail.tally).toEqual({ successes: 0, failures: 1 });

    // seed 7: a nat 1 — two failures
    const nat1 = rollDeathSave({ successes: 0, failures: 0 }, makeSeededRng(7));
    expect(nat1.roll).toBe(1);
    expect(nat1.tally).toEqual({ successes: 0, failures: 2 });
    expect(nat1.notes.join(" ")).toMatch(/two failures/);

    // seed 36: a nat 20 — back up with 1 hp
    const nat20 = rollDeathSave({ successes: 0, failures: 0 }, makeSeededRng(36));
    expect(nat20.roll).toBe(20);
    expect(nat20.regainedConsciousness).toBe(true);
    expect(nat20.tally).toEqual({ successes: 0, failures: 0 });

    // seed 1: a 13 with two successes already banked — stable
    const stable = rollDeathSave({ successes: 2, failures: 0 }, makeSeededRng(1));
    expect(stable.roll).toBe(13);
    expect(stable.stable).toBe(true);
    expect(stable.tally).toEqual({ successes: 3, failures: 0 });

    // seed 0 twice: a 6 then a 1 — three failures, dead
    let tally = { successes: 0, failures: 0 };
    const rng = makeSeededRng(0);
    const first = rollDeathSave(tally, rng);
    expect(first.tally).toEqual({ successes: 0, failures: 1 });
    const second = rollDeathSave(first.tally, rng);
    expect(second.roll).toBe(1);
    expect(second.tally).toEqual({ successes: 0, failures: 3 });
    expect(second.dead).toBe(true);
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
      notes: {},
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
    await runTurn(llm, buildTools(), { state, rng: makeSeededRng(1) }, "I draw my sword!");

    expect(state.encounter).not.toBeNull();
    expect(state.encounter!.order).toHaveLength(2);
    // Seeded rng (1): Kael wins initiative 15 (13+2), goblin 3 (1+2).
    expect(state.encounter!.order.map((o) => o.name)).toEqual(["Kael", "Goblin One"]);

    // Player attack (seeded): longsword 1d20+4 = 15 vs AC 15 — hit; 1d8(8)+2 = 10.
    const attackCall = state.transcript[0]?.toolCalls.find((c) => c.name === "attack");
    const attackResult = JSON.parse(attackCall?.result ?? "{}");
    expect(attackResult.attacker).toBe("Kael's longsword");
    expect(attackResult.attackRoll).toBe(11);
    expect(attackResult.total).toBe(15);
    expect(attackResult.hit).toBe(true);
    expect(attackResult.damage).toBe(10);
    expect(attackResult.hpAfter).toBe(0);
    expect(attackResult.targetDown).toBe(true);
    expect(state.entities["goblin-1"]!.hp!.current).toBe(0);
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
      notes: {},
    });
    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [{ id: "g1", name: "attack", args: '{"attacker":"Goblin One","weapon":"scimitar","target":"Kael"}' }],
      },
      { content: "The goblin strikes!", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state, rng: makeSeededRng(1) }, "the goblin attacks me");
    const result = JSON.parse(state.transcript[0]?.toolCalls[0]?.result ?? "{}");
    expect(result.attacker).toBe("Goblin One's scimitar");
    // Seeded: scimitar 1d20+4 = 17 vs AC 12 — hit; 1d6(1)+2 = 3, Kael 11 -> 8.
    expect(result.attackRoll).toBe(13);
    expect(result.hit).toBe(true);
    expect(result.damage).toBe(3);
    expect(result.hpAfter).toBe(8);
    expect(state.character?.hp.current).toBe(8);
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
      hp: { current: 7, max: 7 }, ac: 15, statblock: "goblin", notes: {},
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
    const legacy: LegacySave = {
      ...newState("old-encounter"),
      character: { name: "Kael", class: "fighter", level: 1, abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 }, hp: { current: 11, max: 11 }, ac: 12, proficiencyBonus: 2 },
      encounter: {
        round: 2,
        // pre-id shape: display names only
        order: [
          { name: "Kael", initiative: 14, isPlayer: true },
          { name: "Goblin One", initiative: 11, isPlayer: false },
        ],
        activeIndex: 1,
        deathSaves: { "goblin-1": { successes: 1, failures: 0 } },
      },
    };
    const migrated = migrate(legacy);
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
      hp: { current: 7, max: 7 }, ac: 10, statblock: "goblin", notes: {},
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
    const ctx = { state, events: bus, rng: makeSeededRng(1) }; // seeded: Kael wins initiative and may attack
    await tools.get("begin_combat")!.run(
      { participants: [{ name: "Kael" }, { name: "Goblin One" }] },
      ctx,
    );
    await tools.get("attack")!.run(
      { attacker: "Kael", weapon: "longsword", target: "Goblin One" },
      ctx,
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
