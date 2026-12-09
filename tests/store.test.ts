import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetUserConfigCache } from "../src/config.js";
import { newState, recordTurn } from "../src/store/state.js";
import { SqliteStore, } from "../src/store/sqlite-store.js";
import { JsonFileStore } from "../src/store/json-file-store.js";
import { resolveStore } from "../src/store/campaign-store.js";
import { CampaignCorruptError, CampaignNotFoundError, CampaignVersionError } from "../src/store/errors.js";
import { runTurn } from "../src/agent/loop.js";
import { defaultPipeline } from "../src/agent/middleware/index.js";
import { MockLlm } from "../src/agent/llm.js";
import { buildTools } from "../src/tools/entities.js";
import { saveCampaign } from "../src/store/persist.js";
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

  it("load types a missing campaign as CampaignNotFoundError", async () => {
    await expect(new SqliteStore().load("missing")).rejects.toBeInstanceOf(CampaignNotFoundError);
    await expect(new JsonFileStore().load("missing")).rejects.toBeInstanceOf(CampaignNotFoundError);
  });

  it("a corrupt legacy JSON save is a real error, never a fresh start", async () => {
    // the hg87 trap: a corrupt save must abort, not be silently overwritten
    await writeFile(path.join(dir, "broken.json"), "{not valid json");
    await expect(new SqliteStore().load("broken")).rejects.toBeInstanceOf(CampaignCorruptError);
    await expect(new JsonFileStore().load("broken")).rejects.toBeInstanceOf(CampaignCorruptError);
  });

  it("a corrupt database file is a real error", async () => {
    await writeFile(path.join(dir, "broken.db"), "this is not a sqlite file");
    await expect(new SqliteStore().load("broken")).rejects.toBeInstanceOf(CampaignCorruptError);
  });

  it("commitTurn fails loudly when the turn is not in the transcript", async () => {
    const state = playedState();
    await expect(new SqliteStore().commitTurn(state, 99)).rejects.toThrow(/recorder middleware skipped/);
  });

  it("list returns saved campaigns most-recent-first and dedupes legacy json + db", async () => {
    const store = new SqliteStore();
    const older = newState("older");
    const newer = newState("newer");
    await store.save(older);
    await new Promise((r) => setTimeout(r, 150)); // distinct mtimes (coarse under load)
    await store.save(newer);
    // legacy json for an already-migrated campaign: one entry, not two
    await saveCampaign({ ...newer, campaignName: "newer" });
    const names = await store.list();
    expect(names[0]).toBe("newer");
    expect(names).toContain("older");
    expect(names.filter((n) => n === "newer")).toHaveLength(1);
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
    const onDisk = { ...state, version: 99 };
    await writeFile(path.join(dir, "future.json"), JSON.stringify(onDisk));
    await expect(new SqliteStore().load("future")).rejects.toBeInstanceOf(CampaignVersionError);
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

describe("settings from the config file", () => {
  afterEach(() => resetUserConfigCache());

  const fileEnv = (file: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    ({ WARDEN_CONFIG: file, ...extra }) as unknown as NodeJS.ProcessEnv;

  it("saveDir and resolveStore take the file's value when the environment is silent", async () => {
    const file = path.join(dir, "settings.json");
    await writeFile(file, JSON.stringify({ savesDir: "/tmp/cfg-saves", store: "json" }));
    expect(saveDir(fileEnv(file))).toBe("/tmp/cfg-saves");
    expect(resolveStore(fileEnv(file))).toBeInstanceOf(JsonFileStore);
  });

  it("the environment beats the file for the saves dir and the store", async () => {
    const file = path.join(dir, "settings.json");
    await writeFile(file, JSON.stringify({ savesDir: "/tmp/cfg-saves", store: "json" }));
    expect(saveDir(fileEnv(file, { WARDEN_SAVES_DIR: "/tmp/env-saves" }))).toBe("/tmp/env-saves");
    expect(resolveStore(fileEnv(file, { WARDEN_STORE: "sqlite" }))).toBeInstanceOf(SqliteStore);
  });
});
