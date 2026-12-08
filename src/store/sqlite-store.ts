/**
 * SQLite campaign store: one .db file per campaign under saves/ (still a
 * single portable file). The authoritative record is the state snapshot in
 * the `campaign` row — load reads it and gets exact fidelity; `turns` and
 * `dice_log` are append projections that make the transcript queryable with
 * SQL. Every write is a transaction, so a turn's narration, rolls, and
 * snapshot commit atomically.
 *
 * Falls back to the legacy JSON save on first load and migrates it, so
 * existing campaigns pick this store up transparently.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { CampaignState } from "./state.js";
import { migrate } from "./state.js";
import type { CampaignStore } from "./campaign-store.js";
import { CampaignCorruptError, CampaignVersionError } from "./errors.js";

const SAVE_DIR = "saves";

function saveDir(): string {
  return process.env.WARDEN_SAVES_DIR ?? path.join(process.cwd(), SAVE_DIR);
}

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
`;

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

  /** Open (and schema-init) the campaign's database lazily. */
  private open(name: string): DatabaseSync {
    if (this.db && this.dbPath === this.fileFor(name)) return this.db;
    this.dbPath = this.fileFor(name);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(SCHEMA);
    return this.db;
  }

  /** Saved campaigns (.db plus migratable legacy .json), most recently modified first. */
  async list(): Promise<string[]> {
    try {
      const entries = await Promise.all(
        (await readdir(saveDir()))
          .filter((f) => f.endsWith(".db") || f.endsWith(".json"))
          .map(async (f) => ({ name: f.replace(/\.(db|json)$/, ""), file: f, mtime: (await stat(path.join(saveDir(), f))).mtimeMs })),
      );
      const seen = new Map<string, { mtime: number }>();
      for (const e of entries) {
        const prev = seen.get(e.name);
        if (!prev || e.mtime > prev.mtime) seen.set(e.name, { mtime: e.mtime });
      }
      return [...seen.entries()]
        .sort((a, b) => b[1].mtime - a[1].mtime)
        .map(([name]) => name);
    } catch {
      return []; // no saves dir yet
    }
  }

  async load(name: string): Promise<CampaignState> {
    const file = this.fileFor(name);
    if (!existsSync(file)) {
      // First run since the sqlite store shipped: migrate the legacy JSON
      // save if one exists, otherwise report "no save" (typed) to the caller.
      const { loadCampaign } = await import("./persist.js");
      const state = await loadCampaign(name); // typed: not-found vs corrupt
      await this.save(state);
      return state;
    }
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
    await mkdir(saveDir(), { recursive: true });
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
    await mkdir(saveDir(), { recursive: true });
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
    });
  }
}
