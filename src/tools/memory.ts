/**
 * Durable memory: the Warden records facts that must survive past the recent
 * transcript window. Facts are retrieved into context each turn.
 */
import type { Tool } from "./index.js";
import { ToolError } from "./errors.js";

const addMemory: Tool = {
  spec: {
    name: "add_memory",
    description:
      "Record a durable campaign fact that must never be forgotten: NPC identities and dispositions, " +
      "promises, debts, secrets the player learned, quest hooks, oaths, aliases, or major story beats. " +
      "Use it whenever something permanent happens. importance 5 = campaign-defining, 1 = color. " +
      "The fact is written in your own words; a key lets you correct or refine an existing fact.",
    parameters: {
      type: "object",
      properties: {
        fact: { type: "string", description: "the durable fact, in plain words" },
        importance: { type: "integer", description: "1 (color) .. 5 (campaign-defining)" },
        key: { type: "string", description: "optional short key to update an existing fact (e.g. 'villain')" },
      },
      required: ["fact", "importance"],
    },
  },
  run(args, ctx) {
    const fact = String(args.fact ?? "").trim();
    const importance = args.importance;
    const key = String(args.key ?? "").trim() || null;
    if (!fact) throw new ToolError("fact required", "invalid_args");
    if (typeof importance !== "number" || !Number.isInteger(importance) || importance < 1 || importance > 5) {
      throw new ToolError("importance must be an integer 1..5", "invalid_args");
    }

    const state = ctx.state;
    const id = key ?? `fact-${state.memories.length + 1}`;
    const existing = state.memories.find((m) => m.id === id);
    if (existing) {
      const previous = existing.fact;
      existing.fact = fact;
      existing.importance = importance;
      existing.turn = state.turn;
      return { json: { id, updated: true, previous, fact, importance } };
    }
    state.memories.push({ id, fact, importance, turn: state.turn });
    return { json: { id, fact, importance, total: state.memories.length } };
  },
};

/** Memory toolset. */
export function buildMemoryTools(): Map<string, Tool> {
  return new Map([["add_memory", addMemory]]);
}
