/**
 * Campaign store: one SQLite database per campaign under saves/. The
 * authoritative record is the state snapshot in the `campaign` row — load
 * reads it and gets exact fidelity. Alongside it sit projections that make
 * the campaign queryable with SQL: `turns` and `dice_log` (append-only), and
 * `memories` + `memories_fts`, the memory index that fact recall uses for
 * keyword search and for fact vectors. Every write is a transaction, so a
 * turn's narration, rolls, snapshot and memory rows commit atomically.
 */
import { existsSync, mkdirSync } from "node:fs";
import { access, constants as fsConstants, mkdir, readdir, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { migrate, type CampaignState } from "./state.js";
import type { CampaignStore, FactRecall } from "./campaign-store.js";
import { CampaignCorruptError, CampaignNotFoundError, CampaignVersionError } from "./errors.js";
import { MEMORY_SCHEMA, MemoryIndex } from "./memory-index.js";
import { saveDir } from "./paths.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS campaign (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL,
  turn INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS turns (
  number INTEGER PRIMARY KEY,
  player TEXT NOT NULL,
  warden TEXT NOT NULL,
  tool_calls_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS dice_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn INTEGER NOT NULL,
  expression TEXT NOT NULL,
  reason TEXT NOT NULL,
  total INTEGER NOT NULL,
  rolls_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
${MEMORY_SCHEMA}`;

/** Run fn inside a transaction; rolls back if it throws. */
function withTransaction(db: DatabaseSync, fn: () => void): void {
  db.exec("BEGIN");
  try {
    fn();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function upsertSnapshot(db: DatabaseSync, state: CampaignState): void {
  db.prepare(
    `INSERT INTO campaign (id, name, turn, state_json, updated_at)
     VALUES (1, ?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name, turn = excluded.turn,
       state_json = excluded.state_json, updated_at = excluded.updated_at`,
  ).run(state.campaignName, state.turn, JSON.stringify(state));
}

export class SqliteStore implements CampaignStore {
  private db: DatabaseSync | null = null;
  private dbPath = "";

  private fileFor(name: string): string {
    return path.join(saveDir(), `${name}.db`);
  }

  /** Open (and schema-init) the campaign's database lazily, creating the saves dir if this is the first campaign. */
  private open(name: string): DatabaseSync {
    if (this.db && this.dbPath === this.fileFor(name)) return this.db;
    this.dbPath = this.fileFor(name);
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(SCHEMA);
    return this.db;
  }

  /** Saved campaigns, most recently modified first. */
  async list(): Promise<string[]> {
    try {
      const entries = await Promise.all(
        (await readdir(saveDir()))
          .filter((f) => f.endsWith(".db"))
          .map(async (f) => ({ name: f.slice(0, -".db".length), mtime: (await stat(path.join(saveDir(), f))).mtimeMs })),
      );
      return entries.sort((a, b) => b.mtime - a.mtime).map((e) => e.name);
    } catch {
      return []; // no saves dir yet
    }
  }

  async load(name: string): Promise<CampaignState> {
    if (!existsSync(this.fileFor(name))) throw new CampaignNotFoundError(name);
    let db: DatabaseSync;
    try {
      db = this.open(name);
    } catch (err) {
      throw new CampaignCorruptError(name, (err as Error).message);
    }
    const row = db
      .prepare("SELECT state_json FROM campaign WHERE id = 1")
      .get() as { state_json: string } | undefined;
    if (!row) throw new CampaignCorruptError(name, "database has no state snapshot");
    let raw: unknown;
    try {
      raw = JSON.parse(row.state_json);
    } catch (err) {
      throw new CampaignCorruptError(name, `snapshot is invalid JSON (${(err as Error).message})`);
    }
    if (typeof raw !== "object" || raw === null) {
      throw new CampaignCorruptError(name, "snapshot is not a campaign document");
    }
    const state = raw as CampaignState;
    if (state.version !== 1) throw new CampaignVersionError(name, state.version);
    return migrate(state);
  }

  async save(state: CampaignState): Promise<string> {
    const db = this.open(state.campaignName);
    withTransaction(db, () => {
      upsertSnapshot(db, state);
      // Full saves rebuild the projections from the snapshot.
      db.exec("DELETE FROM turns");
      db.exec("DELETE FROM dice_log");
      const insertTurn = db.prepare(
        "INSERT INTO turns (number, player, warden, tool_calls_json) VALUES (?, ?, ?, ?)",
      );
      for (const t of state.transcript) {
        insertTurn.run(t.number, t.player, t.warden, JSON.stringify(t.toolCalls));
      }
      const insertDice = db.prepare(
        "INSERT INTO dice_log (turn, expression, reason, total, rolls_json) VALUES (?, ?, ?, ?, ?)",
      );
      for (const d of state.diceLog) {
        insertDice.run(d.turn, d.expression, d.reason, d.total, JSON.stringify(d.rolls));
      }
      new MemoryIndex(db).sync(state.memories);
    });
    return this.dbPath;
  }

  async commitTurn(state: CampaignState, turnNumber: number): Promise<void> {
    const turn = state.transcript.find((t) => t.number === turnNumber);
    if (!turn) {
      // The recorder middleware owns turn bookkeeping; a missing transcript
      // entry means it never ran — fail loudly instead of skipping the commit.
      throw new Error(`commitTurn: turn ${turnNumber} is not in the transcript — was the recorder middleware skipped?`);
    }
    const db = this.open(state.campaignName);
    withTransaction(db, () => {
      upsertSnapshot(db, state);
      db.prepare(
        `INSERT INTO turns (number, player, warden, tool_calls_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(number) DO UPDATE SET
           player = excluded.player, warden = excluded.warden,
           tool_calls_json = excluded.tool_calls_json`,
      ).run(turn.number, turn.player, turn.warden, JSON.stringify(turn.toolCalls));
      // Rolls for the turn: replace-slice keeps repeat commits idempotent.
      db.prepare("DELETE FROM dice_log WHERE turn = ?").run(turnNumber);
      const insertDice = db.prepare(
        "INSERT INTO dice_log (turn, expression, reason, total, rolls_json) VALUES (?, ?, ?, ?, ?)",
      );
      for (const d of state.diceLog.filter((e) => e.turn === turnNumber)) {
        insertDice.run(d.turn, d.expression, d.reason, d.total, JSON.stringify(d.rolls));
      }
      // Facts may have been added or edited during the turn.
      new MemoryIndex(db).sync(state.memories);
    });
  }

  memoryIndex(state: Pick<CampaignState, "campaignName">): FactRecall {
    return new MemoryIndex(this.open(state.campaignName));
  }

  /**
   * The saves dir must exist and be writable — the healthz the container
   * probes reports this.
   */
  async probe(): Promise<{ ok: true; detail: string } | { ok: false; error: string }> {
    const dir = saveDir();
    try {
      if (!existsSync(dir)) await mkdir(dir, { recursive: true });
      await access(dir, fsConstants.W_OK);
      return { ok: true, detail: dir };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
