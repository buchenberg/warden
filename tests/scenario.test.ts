import { describe, expect, it, afterEach } from "vitest";
import { loadScenario, listScenarios, scenarioBlock, currentAct, mapBlock } from "../src/content/scenario.js";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";
import { EventBus } from "../src/events/bus.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

describe("scenario loader", () => {
  it("loads the sample one-shot with acts, npcs, and endings", async () => {
    const scenario = await loadScenario("hollow-bounty");
    expect(scenario.title).toBe("The Hollow Bounty");
    expect(scenario.acts).toHaveLength(3);
    expect(scenario.acts[0]?.goal).toMatch(/goblin scouts/);
    expect(scenario.npcs.map((n) => n.name)).toContain("Kess");
    expect(scenario.endings.length).toBeGreaterThanOrEqual(3);
  });

  it("rejects malformed scenarios", async () => {
    await expect(loadScenario("no-such-scenario")).rejects.toThrow();
  });

  it("lists scenarios title-sorted and skips malformed ones", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "warden-scenarios-"));
    process.env.WARDEN_SCENARIOS_DIR = dir;
    await writeFile(
      path.join(dir, "zeta.yaml"),
      "id: zeta\ntitle: Zeta Run\npremise: p\nacts:\n  - title: One\n    goal: g\n",
    );
    await writeFile(
      path.join(dir, "alpha.yaml"),
      "id: alpha\ntitle: Alpha Run\npremise: p\nacts:\n  - title: One\n    goal: g\n",
    );
    await writeFile(path.join(dir, "broken.yaml"), "title: no id or acts\n");
    const listed = await listScenarios();
    expect(listed).toEqual([
      { id: "alpha", title: "Alpha Run" },
      { id: "zeta", title: "Zeta Run" },
    ]);
    await rm(dir, { recursive: true, force: true });
    // A missing dir is no scenarios, not an error.
    expect(await listScenarios()).toEqual([]);
    delete process.env.WARDEN_SCENARIOS_DIR;
  });

  afterEach(() => {
    delete process.env.WARDEN_SCENARIOS_DIR;
  });

  it("clamps act lookups and renders the block with goal and stakes", async () => {
    const scenario = await loadScenario("hollow-bounty");
    expect(currentAct(scenario, 99).title).toBe(scenario.acts[2]!.title);
    const block = scenarioBlock(scenario, 1);
    expect(block).toContain("Scenario: The Hollow Bounty");
    expect(block).toContain("Act 1 of 3");
    expect(block).toContain("Next act when the goal is met");
    const finalBlock = scenarioBlock(scenario, 3);
    expect(finalBlock).toContain("final act");
    expect(finalBlock).toContain("Endings:");
  });
});

describe("advance_act tool", () => {
  it("moves the story forward and refuses beyond the final act", async () => {
    const state = newState("test");
    state.scenarioId = "hollow-bounty";
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "a1", name: "advance_act", args: "{}" }] },
      { content: "The trail leads on.", toolCalls: [] },
      { content: null, toolCalls: [{ id: "a2", name: "advance_act", args: "{}" }] },
      { content: "The barrow waits.", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "goal met");
    expect(state.act).toBe(2);
    const r1 = JSON.parse(state.transcript[0]?.toolCalls[0]?.result ?? "{}");
    expect(r1.act).toBe(2);
    expect(r1.title).toBe("The Camp");
    await runTurn(llm, buildTools(), { state }, "goal met again");
    expect(state.act).toBe(3);
    const r2 = JSON.parse(state.transcript[1]?.toolCalls[0]?.result ?? "{}");
    expect(r2.stakes).toBeTruthy();
  });

  it("errors without a scenario and at the final act", async () => {
    const plain = newState("test");
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "a1", name: "advance_act", args: "{}" }] },
      { content: "hm", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state: plain }, "go");
    // With no scenario attached the tool is not even loaded (exposure.ts);
    // the loop refuses it with the reason before the tool's own check runs.
    expect(JSON.parse(plain.transcript[0]?.toolCalls[0]?.result ?? "{}").error).toMatch(/not available now: it loads only when a scenario is attached/);

    const state = newState("test");
    state.scenarioId = "hollow-bounty";
    state.act = 3;
    const llm2 = new MockLlm([
      { content: null, toolCalls: [{ id: "a2", name: "advance_act", args: "{}" }] },
      { content: "hm", toolCalls: [] },
    ]);
    await runTurn(llm2, buildTools(), { state }, "go");
    expect(JSON.parse(state.transcript[0]?.toolCalls[0]?.result ?? "{}").error).toMatch(/final act/);
  });

  it("resolves attacks for unique creatures via caller-supplied attack lines", async () => {
    const state = newState("test");
    // Player sheet (fighter defaults: AC 12, HP 11) and a unique boss entity.
    const { setCharacterDirect, registerEntityDirect } = await import("./helpers.js");
    setCharacterDirect(state, { name: "Kael", class: "fighter" });
    registerEntityDirect(state, {
      id: "maddock",
      name: "Hollow Maddock",
      kind: "npc",
      description: "bounty target",
      hp: { current: 11, max: 11 },
      ac: 12,
      notes: {},
    });
    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [
          {
            id: "x1",
            name: "attack",
            args: '{"attacker":"Hollow Maddock","weapon":"pickaxe","target":"Kael","toHit":4,"damageDice":"1d8","damageMod":2,"range":"melee"}',
          },
        ],
      },
      { content: "The pickaxe swings.", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "maddock attacks");
    const result = JSON.parse(state.transcript[0]?.toolCalls[0]?.result ?? "{}");
    expect(result.error).toBeUndefined();
    expect(result.attacker).toBe("Hollow Maddock's pickaxe");
    // Hit when the total meets the sheet's own AC (or a natural 20); damage
    // comes off the sheet's own max HP — not hard-coded numbers.
    const sheet = state.character!;
    expect(result.hit).toBe(result.total >= sheet.ac || result.attackRoll === 20);
    if (result.hit) {
      expect(state.character?.hp.current).toBe(Math.max(0, sheet.hp.max - (result.damageRoll + result.damageMod)));
    }
  });
});

describe("fog of war: keyed locations", () => {
  it("loads the hollow bounty with its map grid", async () => {
    const scenario = await loadScenario("hollow-bounty");
    expect(scenario.locations).toHaveLength(10);
    const ford = scenario.locations!.find((l) => l.id === "fords-crossing")!;
    expect(ford.grid).toEqual([0, 0]);
    expect(ford.exits).toEqual({ east: "salt-moor-road", door: "toll-house", ford: "burnt-barn" });
    expect(ford.read).toMatch(/toll house/i);
    expect(ford.details).toMatch(/Hale/i);
    const pit = scenario.locations!.find((l) => l.id === "the-pit")!;
    expect(pit.exits).toEqual({ up: "the-hollow" });
  });

  it("rejects duplicate location ids and exits to nowhere", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "warden-scenarios-"));
    process.env.WARDEN_SCENARIOS_DIR = dir;
    await writeFile(
      path.join(dir, "dup.yaml"),
      "id: dup\ntitle: Dup\npremise: p\nacts:\n  - title: One\n    goal: g\nlocations:\n" +
        "  - { id: a, name: A, read: r }\n  - { id: a, name: A2, read: r }\n",
    );
    await writeFile(
      path.join(dir, "dead-exit.yaml"),
      "id: dead-exit\ntitle: Dead Exit\npremise: p\nacts:\n  - title: One\n    goal: g\nlocations:\n" +
        "  - { id: a, name: A, read: r, exits: { north: nope } }\n",
    );
    await expect(loadScenario("dup")).rejects.toThrow(/duplicate location id 'a'/);
    await expect(loadScenario("dead-exit")).rejects.toThrow(/unknown location 'nope'/);
    // Malformed locations drop out of the picker entirely.
    expect(await listScenarios()).toEqual([]);
    await rm(dir, { recursive: true, force: true });
    delete process.env.WARDEN_SCENARIOS_DIR;
  });

  it("mapBlock shows only what has been revealed", async () => {
    const scenario = await loadScenario("hollow-bounty");
    const empty = mapBlock(scenario, { current: null, revealed: {} });
    expect(empty).toContain("nowhere yet");
    expect(empty).not.toContain("drowned alders");
    expect(empty).not.toContain("salt-bloody-home");

    const log = { current: "fords-crossing", revealed: { "fords-crossing": 1 } };
    const block = mapBlock(scenario, log);
    expect(block).toContain("Current location: Ford's Crossing");
    expect(block).toContain("Exits: east → The Salt Moor Road; door → The Toll House; ford → The Burnt Barn");
    // Geography is visible; keyed content is not.
    expect(block).not.toContain("Maud");
    expect(block).not.toContain("doubled");
  });

  it("enter_location reveals on first entry, enforces exits, and emits", async () => {
    const tools = buildTools();
    const state = newState("fog");
    state.scenarioId = "hollow-bounty";
    const events: { type: string; payload: unknown }[] = [];
    const bus = new EventBus();
    bus.onAny((type, payload) => events.push({ type, payload }));
    const ctx = { state, events: bus };

    const first = await tools.get("enter_location")!.run({ id: "fords-crossing" }, ctx);
    const firstJson = first.json as { name: string; firstVisit: boolean; read: string; details: string; exits: { id: string }[] };
    expect(firstJson.firstVisit).toBe(true);
    expect(firstJson.read).toMatch(/toll house/i);
    expect(firstJson.exits).toContainEqual({ direction: "east", id: "salt-moor-road", name: "The Salt Moor Road" });
    expect(state.locations).toEqual({ current: "fords-crossing", revealed: { "fords-crossing": 1 }, notes: {} });
    expect(state.scene.location).toBe("Ford's Crossing");
    expect(events.map((e) => e.type)).toEqual(["location:entered"]);

    // No exits into the barrow from the village — movement follows the map.
    await expect(
      tools.get("enter_location")!.run({ id: "the-hollow" }, ctx),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /not reachable from Ford's Crossing/ });

    // A return visit does not repeat the read-aloud.
    const again = await tools.get("enter_location")!.run({ id: "ford's crossing" }, ctx);
    const againJson = again.json as { firstVisit: boolean; note?: string };
    expect(againJson.firstVisit).toBe(false);
    expect(againJson.note).toMatch(/already explored/);

    await expect(tools.get("enter_location")!.run({ id: "atlantis" }, ctx)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("fog of war: mutations and movement", () => {
  const ctxFor = (state: ReturnType<typeof newState>, events: unknown[] = []) => {
    const bus = new EventBus();
    bus.onAny((type, payload) => events.push({ type, payload }));
    return { state, events: bus, seen: events };
  };

  it("update_location records lasting change and refuses the fog", async () => {
    const tools = buildTools();
    const state = newState("mut");
    state.scenarioId = "hollow-bounty";
    const seen: unknown[] = [];
    const ctx = ctxFor(state, seen);

    // Unexplored: the fog hides it, changes are rejected.
    await expect(
      tools.get("update_location")!.run({ id: "the-hollow", notes: { flooded: "waist deep" } }, ctx),
    ).rejects.toMatchObject({ code: "invalid_operation", message: /fog of war hides it/ });

    await tools.get("enter_location")!.run({ id: "fords-crossing" }, ctx);
    const res = await tools.get("update_location")!.run({ notes: { toll_house_door: "barred from inside" } }, ctx);
    expect((res.json as { notes: Record<string, string> }).notes).toMatchObject({
      toll_house_door: "barred from inside",
    });
    expect(state.locations.notes["fords-crossing"]).toEqual({ toll_house_door: "barred from inside" });
    expect(seen.map((e) => (e as { type: string }).type)).toContain("location:updated");

    // Re-entering reports the change alongside the recap.
    const again = await tools.get("enter_location")!.run({ id: "fords-crossing" }, ctx);
    expect(again.json).toMatchObject({ changes: { toll_house_door: "barred from inside" }, firstVisit: false });
  });

  it("move_entity places NPCs on the map and enter_location reports them", async () => {
    const tools = buildTools();
    const state = newState("move");
    state.scenarioId = "hollow-bounty";
    state.entities["kess"] = {
      id: "kess", name: "Kess", kind: "creature", description: "goblin warden",
      hp: { current: 7, max: 7 }, ac: 15, statblock: "goblin", notes: {},
    };
    const seen: unknown[] = [];
    const ctx = ctxFor(state, seen);

    await tools.get("enter_location")!.run({ id: "kess-watch" }, ctx);
    const moved = await tools.get("move_entity")!.run({ name: "Kess", location: "the barrow mound" }, ctx);
    expect(moved.json).toMatchObject({ name: "Kess", locationId: "barrow-mound" });
    expect(state.entities["kess"]!.locationId).toBe("barrow-mound");
    expect((seen.at(-1) as { type: string }).type).toBe("entity:moved");

    await tools.get("enter_location")!.run({ id: "barrow-mound" }, ctx);
    const entered = await tools.get("enter_location")!.run({ id: "kess-watch" }, ctx);
    expect((entered.json as { present: unknown[] }).present).toEqual([]);
    const atMound = await tools.get("enter_location")!.run({ id: "barrow-mound" }, ctx);
    expect((atMound.json as { present: unknown[] }).present).toEqual([{ name: "Kess", kind: "creature" }]);

    await expect(
      tools.get("move_entity")!.run({ name: "Kess", location: "atlantis" }, ctx),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("mapBlock shows current-location mutations and presence, not other places'", async () => {
    const scenario = await loadScenario("hollow-bounty");
    const block = mapBlock(
      scenario,
      { current: "fords-crossing", revealed: { "fords-crossing": 1, "the-hollow": 2 }, notes: {} },
      [],
    );
    expect(block).not.toContain("Changes here"); // no mutations at ford
    const withNotes = mapBlock(
      scenario,
      {
        current: "fords-crossing",
        revealed: { "fords-crossing": 1, "the-hollow": 2 },
        notes: { "fords-crossing": { door: "barred" } },
      },
      [{ id: "kess", name: "Kess", kind: "creature", locationId: "fords-crossing" }],
    );
    expect(withNotes).toContain("Changes here: door: barred");
    expect(withNotes).toContain("Present here: Kess (creature)");
    // Only names of other places — never their contents.
    expect(withNotes).toContain("Already explored");
    expect(withNotes).not.toContain("Maud");
  });
});

describe("fog of war: NPC home placement", () => {
  it("the hollow bounty gives every npc a home on the map", async () => {
    const scenario = await loadScenario("hollow-bounty");
    const homes = Object.fromEntries(scenario.npcs.map((n) => [n.name, n.home]));
    expect(homes["Kess"]).toBe("kess-watch");
    expect(homes['"Hollow" Maddock']).toBe("the-hollow");
    expect(homes["Magistrate Hale"]).toBe("toll-house");
  });

  it("first entry spawns home npcs with their statblocks and reports them present", async () => {
    const tools = buildTools();
    const state = newState("homes");
    state.scenarioId = "hollow-bounty";
    const bus = new EventBus();

    const res = await tools.get("enter_location")!.run({ id: "kess-watch" }, { state, events: bus });
    const json = res.json as { present: { name: string }[]; homeNpcs: string[] };
    const kess = state.entities["kess"];
    expect(kess).toMatchObject({
      name: "Kess",
      kind: "npc",
      statblock: "goblin",
      locationId: "kess-watch",
    });
    expect(kess!.hp).toEqual({ current: 7, max: 7 });
    expect(kess!.ac).toBe(15);
    expect(json.present).toEqual([{ name: "Kess", kind: "npc" }]);
    expect(json.homeNpcs).toEqual(["Kess"]);
  });

  it("the story beats the default: placed entities stay, unplaced ones take their home", async () => {
    const tools = buildTools();
    const bus = new EventBus();
    // The Warden moved Kess to the mound already; first entry of kess-watch
    // must not pull him back to his default home.
    const moved = newState("homes-moved");
    moved.scenarioId = "hollow-bounty";
    moved.entities["kess"] = {
      id: "kess", name: "Kess", kind: "npc", description: "bought off",
      locationId: "barrow-mound", notes: {},
    };
    await tools.get("enter_location")!.run({ id: "kess-watch" }, { state: moved, events: bus });
    expect(moved.entities["kess"]!.locationId).toBe("barrow-mound"); // untouched

    // And registered Hale without placing him: entering his home claims him.
    const unplaced = newState("homes-unplaced");
    unplaced.scenarioId = "hollow-bounty";
    unplaced.entities["magistrate-hale"] = {
      id: "magistrate-hale", name: "Magistrate Hale", kind: "npc",
      description: "the magistrate", notes: {},
    };
    await tools.get("enter_location")!.run({ id: "toll-house" }, { state: unplaced, events: bus });
    expect(unplaced.entities["magistrate-hale"]!.locationId).toBe("toll-house"); // took its home

    // No re-spawn on later visits: the entity stays singular.
    await tools.get("enter_location")!.run({ id: "toll-house" }, { state: unplaced, events: bus });
    expect(Object.values(unplaced.entities).filter((e) => e.name === "Magistrate Hale")).toHaveLength(1);
  });

  it("rejects an npc whose home is not on the map", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "warden-scenarios-"));
    process.env.WARDEN_SCENARIOS_DIR = dir;
    await writeFile(
      path.join(dir, "homeless.yaml"),
      "id: homeless\ntitle: Homeless\npremise: p\nacts:\n  - title: One\n    goal: g\nnpcs:\n" +
        "  - { name: Drifter, motivation: m, home: nowhere }\n",
    );
    await expect(loadScenario("homeless")).rejects.toThrow(/unknown home location 'nowhere'/);
    await rm(dir, { recursive: true, force: true });
    delete process.env.WARDEN_SCENARIOS_DIR;
  });
});
