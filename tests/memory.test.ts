import { describe, expect, it, vi } from "vitest";
import { runTurn } from "../src/agent/loop.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { newState, migrate } from "../src/store/state.js";
import { retrieveMemories, SUMMARY_THRESHOLD } from "../src/agent/memory.js";
import { KEEP_RECENT_TURNS } from "../src/agent/llm.js";
import { SqliteStore } from "../src/store/sqlite-store.js";
import { MEMORY_SCHEMA, MemoryIndex } from "../src/store/memory-index.js";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

describe("memory tools and retrieval", () => {
  it("records durable facts and updates by key", async () => {
    const state = newState("test");
    const llm = new MockLlm([
      {
        content: null,
        toolCalls: [{ id: "m1", name: "add_memory", args: '{"fact":"Captain Ost owes Kael a favor","importance":4}' }],
      },
      { content: "Noted.", toolCalls: [] },
      {
        content: null,
        toolCalls: [{ id: "m2", name: "add_memory", args: '{"key":"villain","fact":"the Red Wraith leads the smugglers","importance":5}' }],
      },
      { content: "Noted.", toolCalls: [] },
      {
        content: null,
        toolCalls: [{ id: "m3", name: "add_memory", args: '{"key":"villain","fact":"the Red Wraith is Lady Vess in disguise","importance":5}' }],
      },
      { content: "Noted.", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "ost");
    await runTurn(llm, buildTools(), { state }, "the villain");
    await runTurn(llm, buildTools(), { state }, "the villain again");
    expect(state.memories).toHaveLength(2);
    expect(state.memories.find((m) => m.id === "villain")?.fact).toBe(
      "the Red Wraith is Lady Vess in disguise",
    );
  });

  it("rejects invalid memory calls", async () => {
    const state = newState("test");
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "m1", name: "add_memory", args: '{"fact":"","importance":4}' }] },
      { content: "ok", toolCalls: [] },
      { content: null, toolCalls: [{ id: "m2", name: "add_memory", args: '{"fact":"x","importance":9}' }] },
      { content: "ok", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "go");
    await runTurn(llm, buildTools(), { state }, "go again");
    expect(state.memories).toHaveLength(0);
    expect(JSON.parse(state.transcript[0]?.toolCalls[0]?.result ?? "{}").error).toBeTruthy();
    expect(JSON.parse(state.transcript[1]?.toolCalls[0]?.result ?? "{}").error).toBeTruthy();
  });

  it("retrieves relevant and important facts into context", async () => {
    const state = newState("test");
    state.memories = [
      { id: "1", fact: "the tavern keeper is secretly a wererat", importance: 2, turn: 1 },
      { id: "2", fact: "Captain Ost owes Kael a favor", importance: 4, turn: 2 },
      { id: "3", fact: "the mine was sealed by the old duke", importance: 1, turn: 3 },
    ];
    const facts = await retrieveMemories(state, "I go find Ost at the tavern");
    expect(facts).toContain("Captain Ost owes Kael a favor"); // relevant + important
    expect(facts).not.toContain("the mine was sealed by the old duke"); // irrelevant, low importance
  });

  it("keyword recall alone needs two shared words, so a one-word question finds nothing", async () => {
    const state = newState("test");
    state.memories = [{ id: "1", fact: "Bren is the stablehand at Hollow Bridge", importance: 2, turn: 1 }];
    expect(await retrieveMemories(state, "who is the stablehand?")).toEqual([]);
  });
});

/** An embedder whose "meaning" is a lookup table, so the semantic route can be tested without a model. */
function fakeEmbedder(table: Record<string, number[]>) {
  const calls: string[][] = [];
  return {
    model: "fake",
    calls,
    embed: async (texts: string[]) => {
      calls.push(texts);
      return texts.map((t) => table[t] ?? [0, 0, 1]); // unrelated by construction
    },
  };
}

/** A real memory index over an in-memory database — the schema the campaign store creates. */
function memoryIndex(): MemoryIndex {
  const db = new DatabaseSync(":memory:");
  db.exec(MEMORY_SCHEMA);
  return new MemoryIndex(db);
}

/** A campaign holding the given facts, synced into the given index. */
function withFacts(index: MemoryIndex, memories: { fact: string; importance: number }[]) {
  const state = newState("test");
  state.memories = memories.map((m, i) => ({ id: String(i + 1), fact: m.fact, importance: m.importance, turn: i + 1 }));
  index.sync(state.memories);
  return state;
}

describe("semantic fact recall", () => {
  const HALE = "Magistrate Hale owes Kael ten gold";
  const RAT = "The tavern keeper is secretly a wererat";
  const MINE = "The mine was sealed by the old duke";
  const CLOSE = [0.70710678, 0.70710678, 0];

  it("recalls a fact by meaning when no word is shared, and keeps its vector in the index", async () => {
    const index = memoryIndex();
    const state = withFacts(index, [
      { fact: HALE, importance: 2 },
      { fact: RAT, importance: 2 },
      { fact: MINE, importance: 1 },
    ]);
    const embedder = fakeEmbedder({ [HALE]: CLOSE, "who owes me money?": CLOSE });
    expect(await retrieveMemories(state, "who owes me money?", { embedder, index })).toEqual([HALE]);
    expect((await index.vectors("fake")).map((v) => v.id)).toEqual(["1", "2", "3"]);
    expect(Array.from((await index.vectors("fake"))[0]!.vector).map((x: number) => +x.toFixed(4))).toEqual([0.7071, 0.7071, 0]);
    // One call for the query, one batch for the facts without a vector...
    expect(embedder.calls.map((c) => c.length)).toEqual([1, 3]);
    await retrieveMemories(state, "who owes me money?", { embedder, index });
    // ...and only the query afterwards: the vectors are already in the index.
    expect(embedder.calls.map((c) => c.length)).toEqual([1, 3, 1]);
  });

  it("still recalls by meaning without an index — embedding the facts each time, storing nothing", async () => {
    const state = withFacts(memoryIndex(), [{ fact: HALE, importance: 2 }]);
    const embedder = fakeEmbedder({ [HALE]: CLOSE, "who owes me money?": CLOSE });
    expect(await retrieveMemories(state, "who owes me money?", { embedder })).toEqual([HALE]);
    expect(await retrieveMemories(state, "who owes me money?", { embedder })).toEqual([HALE]);
    expect(embedder.calls.map((c) => c.length)).toEqual([1, 1, 1, 1]);
  });

  it("takes only the closest few, and only when they are close enough", async () => {
    const index = memoryIndex();
    const state = withFacts(index, ["a", "b", "c", "d", "e"].map((f) => ({ fact: `fact ${f}`, importance: 1 })));
    // The query points along x: "a" and "b" are close, "c" barely related, "d"/"e" are not.
    const embedder = fakeEmbedder({
      "what happened?": [1, 0, 0],
      "fact a": [0.9, 0.43588989, 0],
      "fact b": [0.8, 0.6, 0],
      "fact c": [0.15, 0.98868599, 0],
      "fact d": [0, 0, 1],
      "fact e": [0.05, 0.99874922, 0],
    });
    expect(await retrieveMemories(state, "what happened?", { embedder, index })).toEqual(["fact a", "fact b"]);
  });

  it("falls back to keyword recall when the endpoint fails — the turn never breaks", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { model: "broken", embed: async () => { throw new Error("No models loaded"); } };
    const facts = [
      { fact: HALE, importance: 2 },
      { fact: "Captain Ost owes Kael a favor", importance: 4 },
    ];
    // With an index, FTS takes over: both facts share "owes", returned in turn order.
    const index = memoryIndex();
    expect(await retrieveMemories(withFacts(index, facts), "who owes me money?", { embedder: broken, index })).toEqual([
      HALE,
      "Captain Ost owes Kael a favor",
    ]);
    // Without one, the plain rule: two shared words, or importance.
    expect(await retrieveMemories(withFacts(memoryIndex(), facts), "who owes me money?", { embedder: broken })).toEqual([
      "Captain Ost owes Kael a favor",
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toContain("No models loaded");
    error.mockRestore();
  });

  it("re-embeds a fact whose stored vector came from another model", async () => {
    const index = memoryIndex();
    const state = withFacts(index, [
      { fact: HALE, importance: 2 },
      { fact: RAT, importance: 2 },
    ]);
    await index.setVector("1", "some other model", Float32Array.from([1, 0, 0]));
    await index.setVector("2", "some other model", Float32Array.from([0, 1, 0]));
    const embedder = fakeEmbedder({ [HALE]: [1, 0, 0], [RAT]: [1, 0, 0], "who owes me money?": [1, 0, 0] });
    await retrieveMemories(state, "who owes me money?", { embedder, index });
    expect((await index.vectors("fake")).map((v) => v.id)).toEqual(["1", "2"]);
    expect(await index.vectors("some other model")).toEqual([]);
  });
});

describe("FTS5 keyword recall — the fallback when meaning is unavailable", () => {
  const HALE = "Magistrate Hale owes Kael ten gold";
  const PROMISE = "Kael promised Bren to say nothing to the guard";
  const BREN = "Bren is the stablehand at Hollow Bridge";
  const TAVERN = "The tavern keeper is secretly a wererat";

  it("one shared word is enough — and the stemmer matches 'promised' to 'promise'", async () => {
    const index = memoryIndex();
    const state = withFacts(index, [
      { fact: HALE, importance: 2 },
      { fact: PROMISE, importance: 2 },
      { fact: "The mine was sealed by the old duke", importance: 2 },
    ]);
    expect(await retrieveMemories(state, "what did I promise?", { index })).toEqual([PROMISE]);
    expect(await retrieveMemories(state, "who owes me money?", { index })).toEqual([HALE]);
  });

  it("a question's punctuation is just words to FTS5, never query syntax", async () => {
    const index = memoryIndex();
    const state = withFacts(index, [
      { fact: BREN, importance: 2 },
      { fact: TAVERN, importance: 2 },
    ]);
    expect(await retrieveMemories(state, '"NEAR" (goblin) OR bren*', { index })).toEqual([BREN]);
    expect(await retrieveMemories(state, "who is the stablehand?", { index })).toEqual([BREN]);
    expect(await retrieveMemories(state, "what is it?", { index })).toEqual([]);
  });

  it("ranks by relevance when the list is capped", async () => {
    const index = memoryIndex();
    const state = withFacts(index, [
      { fact: "The old mill stands by the river", importance: 2 },
      { fact: "The courier Sela went to the mill", importance: 2 },
    ]);
    // Two matching words beat one, even for the later fact — turn order only orders the result.
    expect(await retrieveMemories(state, "courier mill", { index, limit: 1 })).toEqual(["The courier Sela went to the mill"]);
  });

  it("stays current with the campaign: an edited fact is found by its new words, a deleted one is gone", async () => {
    const index = memoryIndex();
    const state = withFacts(index, [
      { fact: HALE, importance: 2 },
      { fact: PROMISE, importance: 2 },
    ]);
    state.memories[1]!.fact = "Kael owes Bren a drink";
    index.sync(state.memories);
    expect(await retrieveMemories(state, "anything about a drink?", { index })).toEqual(["Kael owes Bren a drink"]);
    state.memories = state.memories.slice(0, 1);
    index.sync(state.memories);
    expect(await retrieveMemories(state, "anything about a drink?", { index })).toEqual([]);
  });
});

describe("rolling summary", () => {
  it("regenerates the summary once enough turns age out of the window", async () => {
    const state = newState("test");
    // (KEEP_RECENT_TURNS + SUMMARY_THRESHOLD) plain turns, then one summary reply.
    const total = KEEP_RECENT_TURNS + SUMMARY_THRESHOLD + 1;
    const llm = new MockLlm([
      ...Array.from({ length: KEEP_RECENT_TURNS + SUMMARY_THRESHOLD }, (_, i) => ({
        content: `reply ${i}`,
        toolCalls: [],
      })),
      { content: "THE SUMMARY", toolCalls: [] }, // summary call
      { content: "reply extra", toolCalls: [] }, // next turn's reply
    ]);
    for (let i = 0; i < KEEP_RECENT_TURNS + SUMMARY_THRESHOLD; i++) {
      await runTurn(llm, buildTools(), { state }, `move ${i}`);
    }
    // Threshold reached exactly: the summary call fired.
    expect(state.summary).toBe("THE SUMMARY");
    expect(state.summaryUpTo).toBe(SUMMARY_THRESHOLD);
    expect(total).toBeGreaterThan(0); // sanity
  });

  it("does not summarize while the window is full of recent turns", async () => {
    const state = newState("test");
    const llm = new MockLlm([
      { content: "r", toolCalls: [] },
      { content: "r", toolCalls: [] },
    ]);
    await runTurn(llm, buildTools(), { state }, "one");
    await runTurn(llm, buildTools(), { state }, "two");
    expect(state.summary).toBe("");
  });
});

describe("mid-combat reload", () => {
  it("round-trips encounter, death saves, memories, and summary through save/load", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "warden-m4-"));
    process.env.WARDEN_SAVES_DIR = dir;
    try {
      const state = newState("reload-test");
      state.character = {
        name: "Kael", class: "fighter", level: 1,
        abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
        hp: { current: 0, max: 11 }, ac: 11, proficiencyBonus: 2,
        inventory: [], gold: 0, conditions: ["unconscious", "dying"], skills: [],
        saves: ["str", "con"], xp: 0, spells: [], slots: { max: {}, used: {} },
        concentration: null, hitDice: { used: 0, total: 1 },
      };
      state.encounter = {
        round: 2,
        order: [
          { id: "goblin-1", name: "Goblin One", initiative: 15, isPlayer: false },
          { id: "Kael", name: "Kael", initiative: 12, isPlayer: true },
        ],
        activeIndex: 1,
        deathSaves: { Kael: { successes: 1, failures: 0 } },
      };
      state.memories = [{ id: "1", fact: "the goblins serve the Red Wraith", importance: 5, turn: 3 }];
      state.summary = "Kael delved into the mine and was ambushed.";
      state.summaryUpTo = 3;
      const store = new SqliteStore();
      await store.save(state);
      const loaded = await store.load("reload-test");
      expect(loaded.encounter?.round).toBe(2);
      expect(loaded.encounter?.deathSaves.Kael).toEqual({ successes: 1, failures: 0 });
      expect(loaded.character?.hp.current).toBe(0);
      expect(loaded.character?.conditions).toEqual(["unconscious", "dying"]);
      expect(loaded.memories[0]?.fact).toBe("the goblins serve the Red Wraith");
      expect(loaded.summary).toBe("Kael delved into the mine and was ambushed.");
      expect(loaded.summaryUpTo).toBe(3);
    } finally {
      delete process.env.WARDEN_SAVES_DIR;
    }
  });

  it("migrates saves missing summaryUpTo", () => {
    const state = migrate(newState("old"));
    expect(state.summaryUpTo).toBe(0);
  });
});

describe("fact auto-ids never collide", () => {
  it("allocates past the highest fact-N, not count+1", async () => {
    const state = newState("ids");
    state.memories = [
      { id: "fact-1", fact: "first", importance: 3, turn: 1 },
      { id: "fact-3", fact: "third (fact-2 was removed)", importance: 3, turn: 2 },
    ];
    // count+1 would produce fact-3 and silently overwrite the existing fact
    const result = await buildTools().get("add_memory")!.run(
      { fact: "fourth", importance: 2 },
      { state },
    );
    expect(result.json).toMatchObject({ id: "fact-4" });
    expect(state.memories.find((m) => m.id === "fact-3")?.fact).toBe("third (fact-2 was removed)");
    expect(state.memories).toHaveLength(3);
  });
});
