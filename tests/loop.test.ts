import { describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm } from "../src/agent/llm.js";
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
    expect(JSON.parse(outcome.toolCalls[0]!.result)).toEqual({ error: "unknown tool: no_such_tool" });
  });

  it("stops the tool budget after MAX_TOOL_ROUNDS and forces a narration", async () => {
    const endless = {
      content: null,
      toolCalls: [{ id: `c`, name: "roll_dice", args: '{"expression":"1d6","reason":"again"}' }],
    };
    const llm = new MockLlm([
      endless,
      endless,
      endless,
      endless,
      endless,
      endless, // 6 tool rounds
      { content: "(forced)", toolCalls: [] }, // forced final narration
    ]);
    const state = newState("test");
    const outcome = await runTurn(llm, buildTools(), { state }, "roll forever");
    expect(outcome.narration).toBe("(forced)");
    expect(outcome.toolCalls).toHaveLength(6);
    expect(state.diceLog).toHaveLength(6);
  });
});
