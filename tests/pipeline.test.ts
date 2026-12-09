import { describe, expect, it, vi } from "vitest";
import { runTurn, MAX_TOOL_ROUNDS } from "../src/agent/loop.js";
import { MockLlm, type ChatMessage, type Llm, type LlmReply } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";
import { defaultPipeline } from "../src/agent/middleware/index.js";
import { turnPersister } from "../src/agent/middleware/turn-persister.js";
import { gameEvents } from "../src/agent/middleware/events.js";
import type { TurnMiddleware } from "../src/agent/pipeline.js";
import type { CampaignStore } from "../src/store/campaign-store.js";
import { EventBus } from "../src/events/bus.js";

/** LLM stub that records the messages it was called with. */
function recordingLlm(script: LlmReply[]): Llm & { calls: ChatMessage[][] } {
  const mock = new MockLlm(script);
  const calls: ChatMessage[][] = [];
  return {
    calls,
    async chat(messages: ChatMessage[], _tools: never) {
      calls.push(messages.map((m) => ({ ...m })));
      return mock.chat(messages, _tools);
    },
  };
}

describe("turn pipeline", () => {
  it("runs hooks in pipeline order: assemble -> beforeRound -> afterToolCall -> finalize", async () => {
    const events: string[] = [];
    const probe = (): TurnMiddleware => ({
      name: "probe",
      assemble: () => void events.push("assemble"),
      beforeRound: (_ctx, round) => void events.push(`beforeRound:${round}`),
      afterToolCall: (_ctx, call) => void events.push(`afterToolCall:${call.name}`),
      finalize: () => void events.push("finalize"),
    });
    const llm = recordingLlm([
      { content: null, toolCalls: [{ id: "c1", name: "roll_dice", args: '{"expression":"1d20","reason":"test"}' }] },
      { content: "done", toolCalls: [] },
    ]);
    const state = newState("test");
    await runTurn(llm, buildTools(), { state }, "go", [probe()]);

    expect(events).toEqual(["assemble", "beforeRound:0", "afterToolCall:roll_dice", "beforeRound:1", "finalize"]);
  });

  it("lets assemble middleware rewrite the message list the LLM sees", async () => {
    const inject: TurnMiddleware = {
      name: "inject",
      assemble: (ctx) => {
        ctx.messages = [
          ...ctx.messages,
          { role: "system", content: "secret table note: the door is trapped" },
        ];
      },
    };
    const llm = recordingLlm([{ content: "ok", toolCalls: [] }]);
    await runTurn(llm, buildTools(), { state: newState("test") }, "go", [inject]);

    const last = llm.calls[0]!;
    expect(last.some((m: ChatMessage) => m.content?.includes("the door is trapped"))).toBe(true);
  });

  it("passes the forced-narration round through beforeRound after the budget", async () => {
    const rounds: number[] = [];
    const probe: TurnMiddleware = {
      name: "probe",
      beforeRound: (_ctx, round) => void rounds.push(round),
    };
    // A model that always wants one more tool call until forced.
    const script: LlmReply[] = Array.from({ length: MAX_TOOL_ROUNDS }, () => ({
      content: null,
      toolCalls: [{ id: "c", name: "roll_dice", args: '{"expression":"1d20","reason":"loop"}' }],
    }));
    script.push({ content: "forced", toolCalls: [] });
    const llm = recordingLlm(script);
    const state = newState("test");
    const outcome = await runTurn(llm, buildTools(), { state }, "go", [probe]);

    expect(rounds).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, MAX_TOOL_ROUNDS]);
    expect(outcome.narration).toBe("forced");
    expect(outcome.toolCalls).toHaveLength(MAX_TOOL_ROUNDS);
  });

  it("a throwing finalize hook aborts later hooks but the recorder may already have run", async () => {
    const boom = vi.fn(() => {
      throw new Error("summary exploded");
    });
    const ok = vi.fn();
    const pipeline = [
      { name: "a", finalize: () => void ok() },
      { name: "b", finalize: boom },
      { name: "c", finalize: () => void ok() },
    ] satisfies { name: string; finalize: () => void }[];
    const llm = recordingLlm([{ content: "hi", toolCalls: [] }]);
    await expect(runTurn(llm, buildTools(), { state: newState("t") }, "go", pipeline)).rejects.toThrow(
      "summary exploded",
    );
    expect(ok).toHaveBeenCalledTimes(1); // hook before the throw ran; hook after did not
  });

  it("turn-persister fails loudly when the recorder has not run (no silent skip)", async () => {
    const store: CampaignStore = {
      load: async () => { throw new Error("unused"); },
      list: async () => [],
      save: async () => "unused",
      commitTurn: async () => {},
      memoryIndex: () => { throw new Error("unused"); },
      probe: async () => ({ ok: true, detail: "unused" }),
    };
    const llm = recordingLlm([{ content: "hi", toolCalls: [] }]);
    await expect(
      runTurn(llm, buildTools(), { state: newState("t") }, "go", [turnPersister(store)]),
    ).rejects.toThrow(/recorder/);
  });

  it("game-events refuses to emit a wrong turn number without the recorder", async () => {
    const bus = new EventBus();
    const llm = recordingLlm([{ content: "hi", toolCalls: [] }]);
    await expect(
      runTurn(llm, buildTools(), { state: newState("t"), events: bus }, "go", [gameEvents()]),
    ).rejects.toThrow(/recorder/);
    expect(bus).toBeDefined();
  });

  it("the default pipeline still records and summarizes like the monolithic loop did", async () => {
    const llm = recordingLlm([{ content: "The goblin dies.", toolCalls: [] }]);
    const state = newState("test");
    const outcome = await runTurn(llm, buildTools(), { state }, "go", defaultPipeline(llm));

    expect(outcome.narration).toBe("The goblin dies.");
    expect(state.transcript).toHaveLength(1);
    expect(state.turn).toBe(2);
  });
});
