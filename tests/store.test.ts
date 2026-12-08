import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { newState, recordTurn } from "../src/store/state.js";
import { SqliteStore, } from "../src/store/sqlite-store.js";
import { JsonFileStore } from "../src/store/json-file-store.js";
import { resolveStore } from "../src/store/campaign-store.js";
import { runTurn } from "../src/agent/loop.js";
import { defaultPipeline } from "../src/agent/middleware/index.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { saveCampaign } from "../src/store/persist.js";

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

describe("sqlite campaign store", () => {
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
    await store.commitTurn(state);

    // simulate a crash: a fresh store instance (and process) loads the file
    const reloaded = await new SqliteStore().load("test-campaign");
    expect(reloaded.transcript).toHaveLength(1);
    expect(reloaded.transcript[0]?.player).toBe("I attack the goblin.");
    expect(reloaded.diceLog).toHaveLength(1);
    expect(reloaded.turn).toBe(2);

    // projections are queryable and idempotent on repeat commit
    await store.commitTurn(state);
    const reloaded2 = await new SqliteStore().load("test-campaign");
    expect(reloaded2.transcript).toHaveLength(1);
    expect(reloaded2.diceLog).toHaveLength(1);
  });

  it("migrates a legacy JSON campaign on first load", async () => {
    const state = playedState();
    await saveCampaign(state); // legacy .json on disk, no .db yet
    const loaded = await new SqliteStore().load("test-campaign");
    expect(loaded.transcript).toHaveLength(1);
    expect(existsSync(path.join(dir, "test-campaign.db"))).toBe(true);
  });

  it("load throws when neither db nor legacy json exists", async () => {
    await expect(new SqliteStore().load("missing")).rejects.toThrow();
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
});

describe("resolveStore", () => {
  it("defaults to sqlite and honors WARDEN_STORE", () => {
    expect(resolveStore({} as NodeJS.ProcessEnv)).toBeInstanceOf(SqliteStore);
    expect(resolveStore({ WARDEN_STORE: "json" } as NodeJS.ProcessEnv)).toBeInstanceOf(JsonFileStore);
    expect(() => resolveStore({ WARDEN_STORE: "nope" } as NodeJS.ProcessEnv)).toThrow(/WARDEN_STORE/);
  });
});
