import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetUserConfigCache } from "../src/config.js";
import { newState, recordTurn } from "../src/store/state.js";
import { SqliteStore } from "../src/store/sqlite-store.js";
import { PostgresStore } from "../src/store/postgres-store.js";
import { resolveStore } from "../src/store/campaign-store.js";
import { CampaignCorruptError, CampaignNotFoundError, CampaignVersionError } from "../src/store/errors.js";
import { runTurn } from "../src/agent/loop.js";
import { defaultPipeline } from "../src/agent/middleware/index.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { saveDir } from "../src/store/paths.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "warden-store-"));
  process.env.WARDEN_SAVES_DIR = dir;
});

afterEach(() => {
  delete process.env.WARDEN_SAVES_DIR;
});

function playedState(): ReturnType<typeof newState> {
  const state = newState("test-campaign");
  state.diceLog.push({ turn: 1, expression: "1d20+3", reason: "attack", total: 15, rolls: [12] });
  recordTurn(state, "I attack the goblin.", "It dies.", [
    { name: "roll_dice", args: '{"expression":"1d20+3"}', result: '{"total":15}' },
  ]);
  return state;
}

describe("campaign store (one SQLite database per campaign)", () => {
  it("round-trips a campaign through save/load", async () => {
    const store = new SqliteStore();
    const state = playedState();
    const file = await store.save(state);
    expect(file).toBe(path.join(dir, "test-campaign.db"));
    const loaded = await store.load("test-campaign");
    expect(loaded.turn).toBe(2);
    expect(loaded.transcript[0]?.warden).toBe("It dies.");
    expect(loaded.diceLog).toEqual(state.diceLog);
  });

  it("commitTurn writes turn, rolls, and snapshot without a full save", async () => {
    const store = new SqliteStore();
    const state = playedState();
    await store.commitTurn(state, 1);

    // simulate a crash: a fresh store instance (and process) loads the file
    const reloaded = await new SqliteStore().load("test-campaign");
    expect(reloaded.transcript).toHaveLength(1);
    expect(reloaded.transcript[0]?.player).toBe("I attack the goblin.");
    expect(reloaded.diceLog).toHaveLength(1);
    expect(reloaded.turn).toBe(2);

    // projections are queryable and idempotent on repeat commit
    await store.commitTurn(state, 1);
    const reloaded2 = await new SqliteStore().load("test-campaign");
    expect(reloaded2.transcript).toHaveLength(1);
    expect(reloaded2.diceLog).toHaveLength(1);
  });

  it("a missing campaign is typed as not-found, and never creates a file", async () => {
    await expect(new SqliteStore().load("missing")).rejects.toBeInstanceOf(CampaignNotFoundError);
    expect(await new SqliteStore().list()).toEqual([]);
  });

  it("a corrupt database file is a real error, never a fresh start", async () => {
    // the hg87 trap: a corrupt save must abort, not be silently overwritten
    await writeFile(path.join(dir, "broken.db"), "this is not a sqlite file");
    await expect(new SqliteStore().load("broken")).rejects.toBeInstanceOf(CampaignCorruptError);
  });

  it("commitTurn fails loudly when the turn is not in the transcript", async () => {
    const state = playedState();
    await expect(new SqliteStore().commitTurn(state, 99)).rejects.toThrow(/recorder middleware skipped/);
  });

  it("list returns saved campaigns most-recent-first", async () => {
    const store = new SqliteStore();
    await store.save(newState("older"));
    await new Promise((r) => setTimeout(r, 150)); // distinct mtimes (coarse under load)
    await store.save(newState("newer"));
    expect(await store.list()).toEqual(["newer", "older"]);
  });

  it("turns and dice_log projections are queryable SQL", async () => {
    const store = new SqliteStore();
    const state = playedState(); // turn 1 with one roll
    state.diceLog.push({ turn: 2, expression: "1d4", reason: "damage", total: 3, rolls: [3] });
    recordTurn(state, "I strike again.", "It dies for sure.", []);
    await store.save(state);

    const db = new DatabaseSync(path.join(dir, "test-campaign.db"));
    const turns = db.prepare("SELECT number, player FROM turns ORDER BY number").all() as { number: number; player: string }[];
    expect(turns).toEqual([
      { number: 1, player: "I attack the goblin." },
      { number: 2, player: "I strike again." },
    ]);
    const dice = db.prepare("SELECT turn, expression FROM dice_log ORDER BY id").all() as { turn: number; expression: string }[];
    expect(dice).toEqual([
      { turn: 1, expression: "1d20+3" },
      { turn: 2, expression: "1d4" },
    ]);
    // the snapshot stays authoritative: it knows the next turn number
    const snap = JSON.parse(
      (db.prepare("SELECT state_json FROM campaign WHERE id = 1").get() as { state_json: string }).state_json,
    );
    expect(snap.turn).toBe(3);
  });

  it("an unsupported save version is a real error", async () => {
    const state = playedState();
    const file = await new SqliteStore().save(state);
    const db = new DatabaseSync(file);
    const row = db.prepare("SELECT state_json FROM campaign WHERE id = 1").get() as { state_json: string };
    db.prepare("UPDATE campaign SET state_json = ? WHERE id = 1").run(JSON.stringify({ ...JSON.parse(row.state_json), version: 99 }));
    db.close();
    await expect(new SqliteStore().load("test-campaign")).rejects.toBeInstanceOf(CampaignVersionError);
  });

  it("durable facts are a projection with an FTS index and their vectors; each commit keeps them current", async () => {
    const store = new SqliteStore();
    const state = playedState();
    state.memories = [
      { id: "1", fact: "the goblins serve the Red Wraith", importance: 5, turn: 1 },
      { id: "2", fact: "Kael owes Bren a drink", importance: 2, turn: 1 },
    ];
    await store.commitTurn(state, 1);
    const index = store.memoryIndex(state);
    expect((await index.search(["goblins"], 5)).map((h) => h.id)).toEqual(["1"]);
    await index.setVector("1", "m", Float32Array.from([1, 0, 0]));

    // Next turn: one fact edited, one added, one untouched.
    state.memories[1]!.fact = "Kael owes Bren two drinks";
    state.memories.push({ id: "3", fact: "The old tower has no door", importance: 2, turn: 2 });
    recordTurn(state, "I look around.", "The tower looms.", []);
    await store.commitTurn(state, 2);
    expect((await index.search(["two", "drinks"], 5)).map((h) => h.id)).toEqual(["2"]); // reindexed under its new words
    expect((await index.search(["tower"], 5)).map((h) => h.id)).toEqual(["3"]);
    expect((await index.vectors("m")).map((v) => v.id)).toEqual(["1"]); // the untouched fact kept its vector

    // An edited fact loses its vector — a vector describes the old text.
    await index.setVector("2", "m", Float32Array.from([0, 1, 0]));
    state.memories[1]!.fact = "Kael owes Bren nothing";
    await store.commitTurn(state, 2);
    expect((await index.vectors("m")).map((v) => v.id)).toEqual(["1"]);

    // A deleted fact leaves the index too.
    state.memories = state.memories.slice(0, 1);
    await store.commitTurn(state, 2);
    expect((await index.search(["two", "drinks", "tower", "goblins"], 5)).map((h) => h.id)).toEqual(["1"]);
  });

  it("the snapshot carries no vectors — they belong to the index, not the save", async () => {
    const store = new SqliteStore();
    const state = playedState();
    state.memories = [{ id: "1", fact: "the goblins serve the Red Wraith", importance: 5, turn: 1 }];
    await store.save(state);
    await store.memoryIndex(state).setVector("1", "m", Float32Array.from([0.5, 0.5]));
    await store.commitTurn(state, 1);
    const loaded = await new SqliteStore().load("test-campaign");
    expect(JSON.stringify(loaded.memories)).not.toContain("embedding");
    expect(await store.memoryIndex(state).vectors("m")).toHaveLength(1);
  });
});

describe("real-time persistence through the pipeline", () => {
  it("a turn survives process death without /save — the persister commits each turn", async () => {
    const store = new SqliteStore();
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "c1", name: "roll_dice", args: '{"expression":"1d20+3","reason":"attack"}' }] },
      { content: "The goblin falls.", toolCalls: [] },
    ]);
    const state = newState("live-campaign");
    await runTurn(llm, buildTools(), { state }, "I attack!", defaultPipeline(llm, { store }));

    // no save() call anywhere — load must still see the turn
    const after = await new SqliteStore().load("live-campaign");
    expect(after.turn).toBe(2);
    expect(after.transcript[0]?.warden).toBe("The goblin falls.");
    expect(after.diceLog).toHaveLength(1);
  });

  it("a fact added during a turn is searchable in the index after the commit", async () => {
    const store = new SqliteStore();
    const llm = new MockLlm([
      { content: null, toolCalls: [{ id: "c1", name: "add_memory", args: '{"fact":"Magistrate Hale owes Kael ten gold","importance":3}' }] },
      { content: "Noted.", toolCalls: [] },
    ]);
    const state = newState("fact-campaign");
    state.character = playedState().character;
    await runTurn(llm, buildTools(), { state }, "Remember this.", defaultPipeline(llm, { store }));
    const index = store.memoryIndex(state);
    expect((await index.search(["hale"], 5)).map((h) => h.fact)).toEqual(["Magistrate Hale owes Kael ten gold"]);
  });
});

describe("resolveStore", () => {
  it("is the SQLite store by default — zero setup for local play", () => {
    expect(resolveStore()).toBeInstanceOf(SqliteStore);
  });

  it("is the Postgres store when DATABASE_URL opts into it", () => {
    expect(resolveStore({ DATABASE_URL: "postgres://localhost/warden" } as NodeJS.ProcessEnv)).toBeInstanceOf(PostgresStore);
  });
});

describe("settings from the config file", () => {
  afterEach(() => resetUserConfigCache());

  it("the saves dir comes from the file when the environment is silent, and the environment beats the file", async () => {
    const file = path.join(dir, "settings.json");
    await writeFile(file, JSON.stringify({
        warden: { baseUrl: "https://api.test/v1", model: "m", apiKey: "" },
        bookkeeper: { baseUrl: "https://api.test/v1", model: "bk", apiKey: "" },
        embedder: { baseUrl: "http://localhost:1234/v1", model: "e", apiKey: "" },
        savesDir: "/tmp/cfg-saves",
      }));
    expect(saveDir({ WARDEN_CONFIG: file } as NodeJS.ProcessEnv)).toBe("/tmp/cfg-saves");
    expect(saveDir({ WARDEN_CONFIG: file, WARDEN_SAVES_DIR: "/tmp/env-saves" } as NodeJS.ProcessEnv)).toBe("/tmp/env-saves");
  });
});
