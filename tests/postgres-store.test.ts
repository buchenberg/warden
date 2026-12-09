/**
 * The Postgres store, tested against a real server: set WARDEN_TEST_DATABASE_URL
 * (the scripts/dev target is `docker run pgvector/pgvector` on :5433). The
 * whole suite skips when no server is reachable — SQLite stays the zero-setup
 * default, and Postgres is the cloud path, so a developer without Docker
 * loses nothing by skipping.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newState, recordTurn } from "../src/store/state.js";
import { PostgresStore } from "../src/store/postgres-store.js";
import { CampaignNotFoundError } from "../src/store/errors.js";

const URL = process.env.WARDEN_TEST_DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5433/warden_test";

/** Reachable now? Skips the file (not fails it) when no test server is up. */
const available = await (async (): Promise<boolean> => {
  const probe = new pg.Pool({ connectionString: URL, max: 1 });
  try {
    await Promise.race([
      probe.query("SELECT 1"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000)),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    await probe.end().catch(() => {});
  }
})();

const pool = available ? new pg.Pool({ connectionString: URL, max: 2 }) : null;
const store = new PostgresStore(pool as unknown as pg.Pool);

afterAll(async () => {
  await pool?.end().catch(() => {});
});

describe.skipIf(!available)("campaign store (shared PostgreSQL database)", () => {
  beforeAll(async () => {
    // Clean slate: every table the store owns.
    await pool!.query("DROP TABLE IF EXISTS memories, dice_log, turns, campaigns CASCADE");
  });

function freshState(name: string): ReturnType<typeof newState> {
  const state = newState(name);
  state.diceLog.push({ turn: 1, expression: "1d20+3", reason: "attack", total: 15, rolls: [12] });
  recordTurn(state, "I attack the goblin.", "It dies.", [
    { name: "roll_dice", args: '{"expression":"1d20+3"}', result: '{"total":15}' },
  ]);
  state.memories = [
    { id: "1", fact: "the goblins serve the Red Wraith", importance: 5, turn: 1 },
    { id: "2", fact: "Kael owes Bren a drink", importance: 2, turn: 1 },
  ];
  return state;
}

const SUFFIX = String(Date.now()); // each run gets its own campaigns
  it("probe is healthy once the schema exists", async () => {
    await store.probe();
    const probe = await store.probe();
    expect(probe).toEqual({ ok: true, detail: "postgres" });
  });

  it("round-trips a campaign through save/load", async () => {
    const state = freshState(`pg-roundtrip-${SUFFIX}`);
    await store.save(state);
    const loaded = await store.load(state.campaignName);
    expect(loaded).toEqual(state);
  });

  it("load of a missing campaign is CampaignNotFoundError", async () => {
    await expect(store.load(`pg-missing-${SUFFIX}`)).rejects.toBeInstanceOf(CampaignNotFoundError);
  });

  it("list is most recently played first", async () => {
    const a = freshState(`pg-list-a-${SUFFIX}`);
    const b = freshState(`pg-list-b-${SUFFIX}`);
    await store.save(a);
    await new Promise((r) => setTimeout(r, 1100)); // updated_at is timestamptz
    await store.save(b);
    const names = await store.list();
    expect(names.indexOf(`pg-list-b-${SUFFIX}`)).toBeLessThan(names.indexOf(`pg-list-a-${SUFFIX}`));
  });

  it("commitTurn persists a turn without save, and is idempotent for the same turn", async () => {
    const state = freshState(`pg-commit-${SUFFIX}`);
    await store.commitTurn(state, 1);
    const loaded = await store.load(state.campaignName);
    expect(loaded.transcript).toHaveLength(1);
    expect(loaded.diceLog).toHaveLength(1);

    // Re-committing the same turn must not duplicate it.
    await store.commitTurn(state, 1);
    const again = await store.load(state.campaignName);
    expect(again.transcript).toHaveLength(1);
    expect(again.diceLog).toHaveLength(1);

    // And the dice slice: only rolls for that turn are replaced.
    state.diceLog.push({ turn: 2, expression: "1d6", reason: "damage", total: 4, rolls: [4] });
    recordTurn(state, "I hit it again.", "It squeals.", []);
    await store.commitTurn(state, 2);
    const grown = await store.load(state.campaignName);
    expect(grown.transcript).toHaveLength(2);
    expect(grown.diceLog).toHaveLength(2);
  });

  it("fact recall: keyword search, vectors per model, and sync on commit", async () => {
    const state = freshState(`pg-recall-${SUFFIX}`);
    await store.commitTurn(state, 1);
    const index = store.memoryIndex(state);

    // Keyword search: stemmed ("goblins" matches "goblins").
    expect((await index.search(["goblins"], 5)).map((h) => h.id)).toEqual(["1"]);
    expect((await index.search(["drinks"], 5)).map((h) => h.id)).toEqual(["2"]);
    // No words, no hits — and no crash.
    expect(await index.search(["?!"], 5)).toEqual([]);

    // Vectors: stored per model, retrieved as float32.
    await index.setVector("1", "m", Float32Array.from([0.5, 0.25, 0.125]));
    const vectors = await index.vectors("m");
    expect(vectors.map((v) => v.id)).toEqual(["1"]);
    expect(Array.from(vectors[0]!.vector)).toEqual([0.5, 0.25, 0.125]);
    expect(await index.vectors("other-model")).toEqual([]);

    // An edited fact loses its vector until re-embedded; an untouched one keeps it.
    state.memories[1]!.fact = "Kael owes Bren two drinks";
    await store.commitTurn(state, 1);
    expect((await store.memoryIndex(state).vectors("m")).map((v) => v.id)).toEqual(["1"]);
    expect((await index.search(["two", "drinks"], 5)).map((h) => h.id)).toEqual(["2"]);

    // A deleted fact leaves the index.
    state.memories = state.memories.slice(0, 1);
    await store.commitTurn(state, 1);
    expect((await index.search(["drinks"], 5))).toEqual([]);
  });
});
