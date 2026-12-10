import { describe, expect, it } from "vitest";
import { FORCED_NARRATION_PROMPT, runTurn } from "../src/agent/loop.js";
import { MockLlm, type ChatMessage, type ToolSchema } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";

describe("agent loop", () => {
  it("executes tool calls, records the turn, and narrates the tool's real result", async () => {
    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [{ id: "call-1", name: "roll_dice", args: '{"expression":"1d20+3","reason":"perception check"}' }],
      },
      { content: "The passage is silent — but you notice the seams of a hidden door.", toolCalls: [] },
    ]);
    const state = newState("test");
    const tools = buildTools();
    const outcome = await runTurn(llm, tools, { state }, "I search the room.");

    expect(outcome.toolCalls).toHaveLength(1);
    expect(outcome.toolCalls[0]?.name).toBe("roll_dice");
    const result = JSON.parse(outcome.toolCalls[0]!.result);
    expect(result.total).toBeGreaterThanOrEqual(4);
    expect(result.total).toBeLessThanOrEqual(23);
    expect(state.diceLog).toHaveLength(1);
    expect(state.transcript).toHaveLength(1);
    expect(state.turn).toBe(2);
  });

  it("feeds unknown tools an error instead of crashing", async () => {
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "call-1", name: "no_such_tool", args: "{}" }] },
      { content: "Fine — no roll needed.", toolCalls: [] },
    ]);
    const state = newState("test");
    const outcome = await runTurn(llm, buildTools(), { state }, "go");
    expect(JSON.parse(outcome.toolCalls[0]!.result)).toEqual({
      // Only loaded tools are listed: no encounter, so no death_save, next_combatant or end_combat;
      // no scenario, so no advance_act; no sheet yet, so none of the sheet-reading mechanics tools.
      error:
        "unknown tool: no_such_tool. available: roll_dice, skill_check, set_character, query_entity, update_entity, begin_combat, attack, ask_player, add_memory, rules_lookup",
    });
  });

  it("stops the tool budget after MAX_TOOL_ROUNDS and forces a narration", async () => {
    const endless = {
      content: null,
      toolCalls: [{ id: `c`, name: "roll_dice", args: '{"expression":"1d6","reason":"again"}' }],
    };
    const llm = new MockLlm([
      ...Array.from({ length: 10 }, () => endless),
      { content: "(forced)", toolCalls: [] }, // forced final narration
    ]);
    const state = newState("test");
    const outcome = await runTurn(llm, buildTools(), { state }, "roll forever");
    expect(outcome.narration).toBe("(forced)");
    expect(outcome.toolCalls).toHaveLength(10);
    expect(state.diceLog).toHaveLength(10);
  });

  it("asks the forced round for an honest pause, not an outcome, with no tools", async () => {
    const endless = {
      content: null,
      toolCalls: [{ id: `c`, name: "roll_dice", args: '{"expression":"1d6","reason":"again"}' }],
    };
    const scripted = new MockLlm([
      ...Array.from({ length: 10 }, () => endless),
      { content: "The goblin's blade is still falling — what do you do?", toolCalls: [] },
    ]);
    const calls: { messages: ChatMessage[]; tools: ToolSchema[] }[] = [];
    const llm = {
      chat: async (messages: ChatMessage[], tools: ToolSchema[]) => {
        calls.push({ messages, tools });
        return scripted.chat(messages, tools);
      },
    };
    const outcome = await runTurn(llm, buildTools(), { state: newState("test") }, "roll forever");

    // The old text asked the model to "resolve the scene and narrate the
    // outcome without further rolls" — an invitation to invent one.
    expect(FORCED_NARRATION_PROMPT).not.toMatch(/resolve the scene|narrate the outcome/i);
    expect(FORCED_NARRATION_PROMPT).toMatch(/leave any unresolved/i);
    const last = calls[calls.length - 1]!;
    expect(last.tools).toEqual([]);
    expect(last.messages[last.messages.length - 1]).toEqual({ role: "user", content: FORCED_NARRATION_PROMPT });
    expect(outcome.narration).toBe("The goblin's blade is still falling — what do you do?");
  });
});
