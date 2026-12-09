import { describe, expect, it, afterEach } from "vitest";
import { loadScenario, listScenarios, scenarioBlock, currentAct } from "../src/content/scenario.js";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";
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
