import { describe, expect, it } from "vitest";
import { EventBus, DeferredQuestionBus } from "../src/events/bus.js";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";
import { defaultPipeline } from "../src/agent/middleware/index.js";

describe("EventBus", () => {
  it("delivers typed events to subscribers", () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.on("dice:rolled", (e) => seen.push(`dice:${e.total}`));
    bus.on("narration", (e) => seen.push(`narration:${e.text}`));
    bus.emit("dice:rolled", { turn: 1, expression: "1d20", reason: "test", total: 11, rolls: [11] });
    bus.emit("narration", { turn: 1, text: "hello" });
    expect(seen).toEqual(["dice:11", "narration:hello"]);
  });

  it("unsubscribe stops delivery", () => {
    const bus = new EventBus();
    const seen: string[] = [];
    const off = bus.on("narration", () => seen.push("x"));
    off();
    bus.emit("narration", { turn: 1, text: "hello" });
    expect(seen).toEqual([]);
  });

  it("onAny sees every event with its type", () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.onAny((type) => seen.push(type));
    bus.emit("turn:started", { turn: 1, input: "go" });
    bus.emit("narration", { turn: 1, text: "hi" });
    expect(seen).toEqual(["turn:started", "narration"]);
  });
});

describe("engine events through a turn", () => {
  it("emits the full lifecycle: started, rolls, tool results, narration, committed", async () => {
    const bus = new EventBus();
    const seen: { type: string; event: Record<string, unknown> }[] = [];
    bus.onAny((type, event) => seen.push({ type, event: event as Record<string, unknown> }));

    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "c1", name: "roll_dice", args: '{"expression":"1d20+3","reason":"attack"}' }] },
      { content: "It dies.", toolCalls: [] },
    ]);
    const state = newState("events-test");
    await runTurn(llm, buildTools(), { state, events: bus }, "I attack!", defaultPipeline(llm));

    expect(seen.map((s) => s.type)).toEqual([
      "turn:started",
      "dice:rolled",
      "tool:result",
      "narration",
      "turn:committed",
    ]);
    expect(seen[0]!.event).toMatchObject({ turn: 1, input: "I attack!" });
    expect(seen[1]!.event).toMatchObject({ expression: "1d20+3", reason: "attack", total: expect.any(Number) });
    expect(seen[2]!.event).toMatchObject({ name: "roll_dice" });
    expect(seen[3]!.event).toMatchObject({ turn: 1, text: "It dies." });
    expect(seen[4]!.event).toMatchObject({ turn: 1, narration: "It dies.", toolCalls: 1 });
  });

  it("emits nothing when no bus is attached (tests, scripts)", async () => {
    const llm = new MockLlm([{ content: "fine", toolCalls: [] }]);
    const state = newState("events-test");
    await expect(
      runTurn(llm, buildTools(), { state }, "go", defaultPipeline(llm)),
    ).resolves.toMatchObject({ narration: "fine" });
  });
});

describe("questions wait for the end of the turn", () => {
  it("holds a question until the turn commits, after narration", async () => {
    const bus = new DeferredQuestionBus();
    const seen: string[] = [];
    bus.onAny((type) => seen.push(type));

    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [
          {
            id: "c1",
            name: "ask_player",
            args: '{"question":"What do you do?","choices":["fight","flee"]}',
          },
        ],
      },
      { content: "The toll-keeper waits.", toolCalls: [] },
    ]);
    const state = newState("deferred-test");
    await runTurn(llm, buildTools(), { state, events: bus }, "approach", defaultPipeline(llm));

    // The question is the last event of the turn: the narration and the
    // commit land first, so no dialog appears before the text has rendered.
    expect(seen).toEqual([
      "turn:started",
      "tool:result",
      "narration",
      "turn:committed",
      "question:posed",
    ]);
  });

  it("holds a wizard the same way", async () => {
    const bus = new DeferredQuestionBus();
    const seen: string[] = [];
    bus.onAny((type) => seen.push(type));

    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [
          {
            id: "c1",
            name: "ask_player",
            args: '{"steps":[{"question":"Name?"},{"question":"Class?"}]}',
          },
        ],
      },
      { content: "Who are you?", toolCalls: [] },
    ]);
    const state = newState("deferred-wizard-test");
    await runTurn(llm, buildTools(), { state, events: bus }, "hi", defaultPipeline(llm));

    expect(seen).toEqual([
      "turn:started",
      "tool:result",
      "narration",
      "turn:committed",
      "questions:posed",
    ]);
  });

  it("drops held questions when the next turn starts", () => {
    const bus = new DeferredQuestionBus();
    const seen: string[] = [];
    bus.onAny((type) => seen.push(type));

    bus.emit("question:posed", { question: "orphaned?", choices: [] });
    bus.emit("turn:started", { turn: 2, input: "next" });
    bus.emit("turn:committed", { turn: 2, narration: "done", toolCalls: 0 });

    // The question never surfaces: its turn ended without an answer.
    expect(seen).toEqual(["turn:started", "turn:committed"]);
  });

  it("passes question events straight through on the plain bus", () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.onAny((type) => seen.push(type));
    bus.emit("question:posed", { question: "now?", choices: [] });
    expect(seen).toEqual(["question:posed"]);
  });
});
