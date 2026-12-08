import { describe, expect, it } from "vitest";
import { dispatchTool } from "../src/tools/index.js";
import { buildTools } from "../src/tools/entities.js";
import { ToolError } from "../src/tools/errors.js";
import { newState } from "../src/store/state.js";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm } from "../src/agent/llm.js";

describe("dispatchTool — the one tool error contract", () => {
  const tools = buildTools();
  const ctx = () => ({ state: newState("dispatch") });

  it("returns the tool payload on success", async () => {
    const r = await dispatchTool(tools, { name: "roll_dice", args: '{"expression":"1d20","reason":"test"}' }, ctx());
    expect(r.ok).toBe(true);
    expect(r.json).toMatchObject({ reason: "test" });
  });

  it("serializes ToolError as { ok:false, error, code }", async () => {
    const r = await dispatchTool(tools, { name: "query_entity", args: '{"name":"nobody"}' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.json).toEqual({ error: expect.stringMatching(/no tracked character/), code: "not_found" });
  });

  it("attributes malformed JSON arguments to the call, not the tool", async () => {
    const r = await dispatchTool(tools, { name: "roll_dice", args: '{"expression": "1d2' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.json).toMatchObject({
      error: expect.stringMatching(/invalid arguments for roll_dice/),
      code: "invalid_args",
    });
    expect(JSON.stringify(r.json)).not.toMatch(/roll_dice failed/);
  });

  it("reports unknown tools", async () => {
    const r = await dispatchTool(tools, { name: "wish", args: "{}" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.json).toMatchObject({ error: /unknown tool/ });
  });

  it("flags unexpected internal failures without leaking a raw stack", async () => {
    const throwing = new Map(tools);
    throwing.set("boom", {
      spec: { name: "boom", description: "test", parameters: { type: "object" } },
      run: () => {
        throw new Error("sqlite exploded");
      },
    });
    const r = await dispatchTool(throwing, { name: "boom", args: "{}" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.json).toEqual({ error: "tool boom failed: sqlite exploded", code: "internal" });
  });

  it("loop integration: a bad-args call is recorded as an argument error, and the turn survives", async () => {
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "c1", name: "roll_dice", args: '{"expression": ' }] },
      { content: "The die clatters away unfinished.", toolCalls: [] },
    ]);
    const state = newState("dispatch-loop");
    const outcome = await runTurn(llm, tools, { state }, "roll me a d20");
    expect(outcome.toolCalls[0]?.result).toMatch(/invalid arguments for roll_dice/);
    expect(state.transcript).toHaveLength(1);
  });

  it("ToolError carries its code", () => {
    const e = new ToolError("nope", "not_found");
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe("not_found");
    expect(e.message).toBe("nope");
  });
});
