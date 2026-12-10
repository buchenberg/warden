import { describe, expect, it } from "vitest";
import { EXPOSURE_RULES, unavailableReason, visibleTools } from "../src/tools/exposure.js";
import { buildTools } from "../src/tools/entities.js";
import { newState, type CampaignState } from "../src/store/state.js";
import { setCharacterDirect } from "./helpers.js";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm, type ChatMessage, type ToolSchema } from "../src/agent/llm.js";

const loaded = (state: CampaignState): string[] => [...visibleTools(buildTools(), state).keys()];

describe("lazy tool loading", () => {
  it("while the character is being created, loads everything except encounter-, scenario- and sheet-only tools", () => {
    expect(loaded(newState("t"))).toEqual([
      "roll_dice", "skill_check", "set_character", "query_entity", "update_entity",
      "begin_combat", "attack",
      "ask_player", "add_memory", "rules_lookup",
    ]);
  });

  it("unloads set_character once a character exists, and loads the encounter tools only during an encounter", () => {
    const state = newState("t");
    setCharacterDirect(state, { name: "Kael", class: "fighter" });
    const exploring = loaded(state);
    expect(exploring).not.toContain("set_character");
    // The mechanics tools load with the sheet they read and write.
    expect(exploring).toEqual(
      expect.arrayContaining(["saving_throw", "cast_spell", "set_condition", "clear_condition", "rest", "award_xp"]),
    );
    expect(exploring).not.toContain("next_combatant");
    expect(exploring).toContain("attack"); // reactions and ambushes resolve outside the order

    state.encounter = { round: 1, order: [{ id: "Kael", name: "Kael", initiative: 3, isPlayer: true }], activeIndex: 0, deathSaves: {} };
    const fighting = loaded(state);
    expect(fighting).toEqual(expect.arrayContaining(["death_save", "next_combatant", "end_combat"]));
    expect(fighting).not.toContain("set_character");
  });

  it("loads advance_act only with a scenario attached", () => {
    const state = newState("t");
    expect(loaded(state)).not.toContain("advance_act");
    state.scenarioId = "hollow-bounty";
    expect(loaded(state)).toContain("advance_act");
  });

  it("explains why an unloaded tool is missing, and says nothing about loaded or unknown ones", () => {
    const state = newState("t");
    expect(unavailableReason(state, "death_save")).toBe("it loads only during an active encounter");
    expect(unavailableReason(state, "set_character")).toBeNull();
    expect(unavailableReason(state, "roll_dice")).toBeNull();
    expect(unavailableReason(state, "no_such_tool")).toBeNull();
  });

  it("every rule names a real tool", () => {
    const tools = buildTools();
    for (const rule of EXPOSURE_RULES) expect(tools.has(rule.tool)).toBe(true);
  });
});

describe("agent loop with lazy loading", () => {
  it("rebuilds the schema every round and refuses an unloaded tool with the reason", async () => {
    const scripted = new MockLlm([
      {
        content: null,
        toolCalls: [
          { id: "1", name: "next_combatant", args: "{}" }, // not loaded: no encounter yet
          { id: "2", name: "begin_combat", args: JSON.stringify({ participants: [{ name: "Kael" }, { name: "goblin" }] }) },
        ],
      },
      { content: null, toolCalls: [{ id: "3", name: "next_combatant", args: "{}" }] }, // loaded now
      { content: "Round one — the goblin circles you.", toolCalls: [] },
    ]);
    const schemas: ToolSchema[][] = [];
    const llm = {
      chat: async (messages: ChatMessage[], tools: ToolSchema[]) => {
        schemas.push(tools);
        return scripted.chat(messages, tools);
      },
    };
    const state = newState("t");
    setCharacterDirect(state, { name: "Kael", class: "fighter" });
    state.entities["goblin"] = { id: "goblin", name: "goblin", kind: "creature", description: "sentry", statblock: "goblin", notes: {} };

    const out = await runTurn(llm, buildTools(), { state }, "fight!");

    expect(schemas[0]!.map((t) => t.name)).not.toContain("next_combatant");
    expect(schemas[1]!.map((t) => t.name)).toContain("next_combatant"); // begin_combat made it usable this turn
    expect(schemas[1]!.map((t) => t.name)).not.toContain("set_character");

    const [refused, begun, passed] = out.toolCalls;
    expect(JSON.parse(refused!.result)).toEqual({
      error: "next_combatant is not available now: it loads only during an active encounter",
      code: "unavailable",
    });
    expect(JSON.parse(begun!.result)).toMatchObject({ round: 1 });
    expect(JSON.parse(passed!.result)).toMatchObject({ round: 1, whoseTurn: expect.any(String) });
    expect(out.narration).toBe("Round one — the goblin circles you.");
  });

  it("keeps an existing character sheet from being replaced through set_character", async () => {
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "1", name: "set_character", args: '{"name":"Imposter","class":"rogue"}' }] },
      { content: "Fine.", toolCalls: [] },
    ]);
    const state = newState("t");
    setCharacterDirect(state, { name: "Kael", class: "fighter" });
    const out = await runTurn(llm, buildTools(), { state }, "replace me");
    expect(JSON.parse(out.toolCalls[0]!.result)).toMatchObject({ code: "unavailable", error: /set_character is not available now/ });
    expect(state.character?.name).toBe("Kael");
  });
});
