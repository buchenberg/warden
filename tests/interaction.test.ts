import { describe, expect, it } from "vitest";
import { EventBus } from "../src/events/bus.js";
import { dispatchTool, type ToolContext } from "../src/tools/index.js";
import { askPlayer, buildInteractionTools, formatWizardAnswers, MAX_CHOICES, MAX_STEPS } from "../src/tools/interaction.js";
import { buildTools } from "../src/tools/entities.js";
import { newState } from "../src/store/state.js";

const tools = buildInteractionTools();

function ctx(events?: EventBus): ToolContext {
  return { state: newState("question-test"), ...(events ? { events } : {}) };
}

describe("ask_player", () => {
  it("is in the catalog and always loaded", () => {
    expect(buildTools().has("ask_player")).toBe(true);
    expect(tools.get("ask_player")).toBe(askPlayer);
  });

  it("poses the question on the bus and returns without blocking", async () => {
    const bus = new EventBus();
    const posed: { question: string; choices: string[] }[] = [];
    bus.on("question:posed", (e) => posed.push(e));
    const r = await dispatchTool(
      tools,
      { name: "ask_player", args: JSON.stringify({ question: "What do you do?", choices: ["fight", "  flee  ", ""] }) },
      ctx(bus),
    );
    expect(r.ok).toBe(true);
    expect(r.json).toMatchObject({ asked: true, question: "What do you do?", choices: ["fight", "flee"] });
    expect(posed).toEqual([{ question: "What do you do?", choices: ["fight", "flee"] }]);
  });

  it("allows an open question: choices omitted or empty", async () => {
    for (const args of [JSON.stringify({ question: "Who are you?" }), JSON.stringify({ question: "Who?", choices: [] })]) {
      const bus = new EventBus();
      const posed: { choices: string[] }[] = [];
      bus.on("question:posed", (e) => posed.push(e));
      const r = await dispatchTool(tools, { name: "ask_player", args }, ctx(bus));
      expect(r.ok).toBe(true);
      expect(posed[0]!.choices).toEqual([]);
    }
  });

  it("rejects more than five choices — a menu is not a question", async () => {
    const r = await dispatchTool(
      tools,
      {
        name: "ask_player",
        args: JSON.stringify({ question: "Pick.", choices: ["a", "b", "c", "d", "e", "f"] }),
      },
      ctx(),
    );
    expect(r.ok).toBe(false);
    expect(r.json).toMatchObject({ error: expect.stringContaining(String(MAX_CHOICES)) });
  });

  it("rejects an empty question", async () => {
    for (const args of [JSON.stringify({ question: "   " }), "{}"]) {
      const r = await dispatchTool(tools, { name: "ask_player", args }, ctx());
      expect(r.ok).toBe(false);
      expect(r.json).toMatchObject({ code: "invalid_args" });
    }
  });
});

describe("ask_player wizard", () => {
  const WIZARD = JSON.stringify({
    steps: [
      { question: "What is your name?" },
      { question: "Choose your class", choices: ["rogue", "fighter"] },
      { question: "Pick your skills", choices: ["stealth", "athletics", "deception"], multi: true },
    ],
  });

  it("poses each step on the bus, normalized, and returns without blocking", async () => {
    const bus = new EventBus();
    const posed: { steps: { question: string; choices: string[]; multi: boolean }[] }[] = [];
    bus.on("questions:posed", (e) => posed.push(e));
    const r = await dispatchTool(tools, { name: "ask_player", args: WIZARD }, ctx(bus));
    expect(r.ok).toBe(true);
    expect(posed).toHaveLength(1);
    expect(posed[0]!.steps).toEqual([
      { question: "What is your name?", choices: [], multi: false },
      { question: "Choose your class", choices: ["rogue", "fighter"], multi: false },
      { question: "Pick your skills", choices: ["stealth", "athletics", "deception"], multi: true },
    ]);
    expect(r.json).toMatchObject({ asked: true, steps: posed[0]!.steps });
  });

  it("composes finished answers as one labeled line per step", () => {
    const steps = [
      { question: "What is your name?", choices: [], multi: false },
      { question: "Choose your class", choices: ["rogue", "fighter"], multi: false },
      { question: "Pick your skills", choices: ["stealth", "athletics"], multi: true },
    ];
    expect(formatWizardAnswers(steps, ["Kestrel", "rogue", "stealth; athletics"])).toBe(
      "What is your name? — Kestrel\nChoose your class — rogue\nPick your skills — stealth; athletics",
    );
  });

  it("rejects an empty or oversized step list", async () => {
    for (const args of [
      JSON.stringify({ steps: [] }),
      JSON.stringify({ steps: Array.from({ length: MAX_STEPS + 1 }, (_, i) => ({ question: `q${i}` })) }),
    ]) {
      const r = await dispatchTool(tools, { name: "ask_player", args }, ctx());
      expect(r.ok).toBe(false);
      expect(r.json).toMatchObject({ code: "invalid_args" });
    }
  });

  it("rejects a step without a question or with too many choices", async () => {
    for (const args of [
      JSON.stringify({ steps: [{ question: "  " }, { question: "ok" }] }),
      JSON.stringify({ steps: [{ question: "pick", choices: ["a", "b", "c", "d", "e", "f"] }] }),
    ]) {
      const r = await dispatchTool(tools, { name: "ask_player", args }, ctx());
      expect(r.ok).toBe(false);
      expect(r.json).toMatchObject({ code: "invalid_args" });
    }
  });

  it("ignores multi on a step with no choices — nothing to pick several of", async () => {
    const bus = new EventBus();
    const posed: { steps: { multi: boolean; choices: string[] }[] }[] = [];
    bus.on("questions:posed", (e) => posed.push(e));
    const r = await dispatchTool(
      tools,
      { name: "ask_player", args: JSON.stringify({ steps: [{ question: "Who are you?", multi: true }] }) },
      ctx(bus),
    );
    expect(r.ok).toBe(true);
    expect(posed[0]!.steps[0]).toEqual({ question: "Who are you?", choices: [], multi: false });
  });
});
