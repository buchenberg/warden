/**
 * Campaign store for shared deployments: one PostgreSQL database holds every
 * campaign. The authoritative record stays the state snapshot in the
 * `campaigns` row — load reads it and gets exact fidelity. Alongside it sit
 * the same projections the SQLite store keeps: `turns` and `dice_log`
 * (append-only), and the memory index. Recall swaps engines, not behavior:
 * `tsvector` (english snowball ≈ the porter stemmer) ranks keywords instead
 * of FTS5's BM25, and fact vectors live in a pgvector column instead of a
 * BLOB. Every write is a transaction, so a turn's narration, rolls, snapshot
 * and memory rows commit atomically.
 *
 * The pool is created once per store (resolveStore); the schema is ensured
 * lazily on first use — constructing a store never opens a connection, so
 * picking the wrong DATABASE_URL surfaces at first use, not at resolve time.
 */
import pg from "pg";
import { migrate, type CampaignState } from "./state.js";
import type { CampaignStore, FactRecall, StoreProbe } from "./campaign-store.js";
import type { FactHit } from "./memory-index.js";
import { CampaignCorruptError, CampaignNotFoundError, CampaignVersionError } from "./errors.js";
import type { Memory } from "./state.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS campaigns (
  name TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS turns (
  campaign TEXT NOT NULL,
  number INTEGER NOT NULL,
  player TEXT NOT NULL,
  warden TEXT NOT NULL,
  tool_calls_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign, number)
);
CREATE TABLE IF NOT EXISTS dice_log (
  id BIGSERIAL PRIMARY KEY,
  campaign TEXT NOT NULL,
  turn INTEGER NOT NULL,
  expression TEXT NOT NULL,
  reason TEXT NOT NULL,
  total INTEGER NOT NULL,
  rolls_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS memories (
  campaign TEXT NOT NULL,
  id TEXT NOT NULL,
  fact TEXT NOT NULL,
  importance INTEGER NOT NULL,
  turn INTEGER NOT NULL,
  embedding_model TEXT,
  embedding vector,
  PRIMARY KEY (campaign, id)
);
CREATE INDEX IF NOT EXISTS memories_fact_tsv ON memories
  USING gin (to_tsvector('english', fact));
`;

/** pgvector's text form: "[1,2,3]" — full precision, parsed back to float32. */
function toPgVector(vector: Float32Array): string {
  return `[${Array.from(vector, (x) => (Number.isInteger(x) ? x.toString() : String(x))).join(",")}]`;
}

function fromPgVector(text: string): Float32Array {
  const body = text.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!body) return new Float32Array(0);
  return Float32Array.from(body.split(",").map(Number));
}

/** One SQL statement, with or without parameters. */
type Query = (text: string, params?: unknown[]) => Promise<pg.QueryResult>;

/** The recall half of the memory index, over the shared memories table. */
class PostgresRecall implements FactRecall {
  constructor(
    private readonly query: Query,
    private readonly campaign: string,
  ) {}

  /**
   * Words, not raw input, like MemoryIndex.search: the terms are filtered to
   * bare letters and numbers, then joined with | so each matches alone.
   * ts_rank_cd is higher-better, like -bm25.
   */
  async search(terms: readonly string[], limit: number): Promise<FactHit[]> {
    const words = terms.filter((t) => /^[\p{L}\p{N}]+$/u.test(t));
    if (!words.length) return [];
    const tsquery = words.join(" | ");
    const { rows } = await this.query(
      `SELECT id, fact,
              ts_rank_cd(to_tsvector('english', fact), to_tsquery('english', $2)) AS score
       FROM memories
       WHERE campaign = $1 AND to_tsvector('english', fact) @@ to_tsquery('english', $2)
       ORDER BY score DESC, turn LIMIT $3`,
      [this.campaign, tsquery, limit],
    );
    return rows as unknown as FactHit[];
  }

  async vectors(model: string): Promise<{ id: string; vector: Float32Array }[]> {
    const { rows } = await this.query(
      "SELECT id, embedding::text AS embedding FROM memories WHERE campaign = $1 AND embedding_model = $2 AND embedding IS NOT NULL",
      [this.campaign, model],
    );
    return (rows as { id: string; embedding: string }[]).map(({ id, embedding }) => ({
      id,
      vector: fromPgVector(embedding),
    }));
  }

  async setVector(id: string, model: string, vector: Float32Array): Promise<void> {
    await this.query(
      "UPDATE memories SET embedding_model = $3, embedding = $4::vector WHERE campaign = $1 AND id = $2",
      [this.campaign, id, model, toPgVector(vector)],
    );
  }
}

export class PostgresStore implements CampaignStore {
  private ready: Promise<void> | null = null;

  constructor(private readonly pool: pg.Pool) {}

  static fromUrl(url: string): PostgresStore {
    return new PostgresStore(new pg.Pool({ connectionString: url, max: 10 }));
  }

  /** Schema init, once per store, on first use. */
  private ensure(): Promise<void> {
    this.ready ??= (async () => {
      // pgvector must be available before the memories table can use `vector`.
      await this.query("CREATE EXTENSION IF NOT EXISTS vector");
      await this.query(SCHEMA);
    })();
    return this.ready;
  }

  /** Run one statement (or statements, parameters ignored for DDL). */
  private query(text: string, params?: unknown[]): Promise<pg.QueryResult> {
    return this.pool.query(text, params as never[]);
  }

  /** Run fn inside a transaction on a checked-out client. */
  private async withTransaction<T>(fn: (query: Query) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const query: Query = (text, params) => client.query(text, params as never[]);
    try {
      await client.query("BEGIN");
      try {
        const result = await fn(query);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    } finally {
      client.release();
    }
  }

  private async upsertSnapshot(query: Query, state: CampaignState): Promise<void> {
    await query(
      `INSERT INTO campaigns (name, state_json, updated_at) VALUES ($1, $2, now())
       ON CONFLICT(name) DO UPDATE SET state_json = excluded.state_json, updated_at = now()`,
      [state.campaignName, JSON.stringify(state)],
    );
  }

  /** Facts may change during a turn: upsert every fact, drop rows that no longer exist. */
  private async syncMemories(query: Query, state: CampaignState): Promise<void> {
    const upsert = async (m: Memory) =>
      query(
        `INSERT INTO memories (campaign, id, fact, importance, turn) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT(campaign, id) DO UPDATE SET
           fact = excluded.fact, importance = excluded.importance, turn = excluded.turn,
           embedding_model = CASE WHEN memories.fact = excluded.fact THEN memories.embedding_model END,
           embedding = CASE WHEN memories.fact = excluded.fact THEN memories.embedding END`,
        [state.campaignName, m.id, m.fact, m.importance, m.turn],
      );
    for (const m of state.memories) await upsert(m);
    // The live set, as a parameter array for = ANY($n).
    const ids = state.memories.map((m) => m.id);
    if (ids.length) {
      await query("DELETE FROM memories WHERE campaign = $1 AND NOT (id = ANY($2))", [
        state.campaignName,
        ids,
      ]);
    } else {
      await query("DELETE FROM memories WHERE campaign = $1", [state.campaignName]);
    }
  }

  async load(name: string): Promise<CampaignState> {
    await this.ensure();
    const { rows } = await this.query("SELECT state_json FROM campaigns WHERE name = $1", [name]);
    if (!rows.length) throw new CampaignNotFoundError(name);
    const rawText = (rows[0] as { state_json: string }).state_json;
    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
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

  async list(): Promise<string[]> {
    await this.ensure();
    const { rows } = await this.query("SELECT name FROM campaigns ORDER BY updated_at DESC");
    return (rows as { name: string }[]).map((r) => r.name);
  }

  async save(state: CampaignState): Promise<string> {
    await this.ensure();
    await this.withTransaction(async (query) => {
      await this.upsertSnapshot(query, state);
      // Full saves rebuild the projections from the snapshot.
      await query("DELETE FROM turns WHERE campaign = $1", [state.campaignName]);
      await query("DELETE FROM dice_log WHERE campaign = $1", [state.campaignName]);
      for (const t of state.transcript) {
        await query(
          "INSERT INTO turns (campaign, number, player, warden, tool_calls_json) VALUES ($1, $2, $3, $4, $5)",
          [state.campaignName, t.number, t.player, t.warden, JSON.stringify(t.toolCalls)],
        );
      }
      for (const d of state.diceLog) {
        await query(
          "INSERT INTO dice_log (campaign, turn, expression, reason, total, rolls_json) VALUES ($1, $2, $3, $4, $5, $6)",
          [state.campaignName, d.turn, d.expression, d.reason, d.total, JSON.stringify(d.rolls)],
        );
      }
      await this.syncMemories(query, state);
    });
    return `postgres:${state.campaignName}`;
  }

  async commitTurn(state: CampaignState, turnNumber: number): Promise<void> {
    const turn = state.transcript.find((t) => t.number === turnNumber);
    if (!turn) {
      // The recorder middleware owns turn bookkeeping; a missing transcript
      // entry means it never ran — fail loudly instead of skipping the commit.
      throw new Error(`commitTurn: turn ${turnNumber} is not in the transcript — was the recorder middleware skipped?`);
    }
    await this.ensure();
    await this.withTransaction(async (query) => {
      await this.upsertSnapshot(query, state);
      await query(
        `INSERT INTO turns (campaign, number, player, warden, tool_calls_json)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT(campaign, number) DO UPDATE SET
           player = excluded.player, warden = excluded.warden,
           tool_calls_json = excluded.tool_calls_json`,
        [state.campaignName, turn.number, turn.player, turn.warden, JSON.stringify(turn.toolCalls)],
      );
      // Rolls for the turn: replace-slice keeps repeat commits idempotent.
      await query("DELETE FROM dice_log WHERE campaign = $1 AND turn = $2", [
        state.campaignName,
        turnNumber,
      ]);
      for (const d of state.diceLog.filter((e) => e.turn === turnNumber)) {
        await query(
          "INSERT INTO dice_log (campaign, turn, expression, reason, total, rolls_json) VALUES ($1, $2, $3, $4, $5, $6)",
          [state.campaignName, d.turn, d.expression, d.reason, d.total, JSON.stringify(d.rolls)],
        );
      }
      // Facts may have been added or edited during the turn.
      await this.syncMemories(query, state);
    });
  }

  memoryIndex(state: Pick<CampaignState, "campaignName">): FactRecall {
    return new PostgresRecall(async (text, params) => {
      await this.ensure();
      return this.query(text, params);
    }, state.campaignName);
  }

  async probe(): Promise<StoreProbe> {
    try {
      // ensure() and not just SELECT 1: health must include the schema and
      // pgvector, or first use would fail on an app the probe called healthy.
      await Promise.race([
        this.ensure().then(() => this.query("SELECT 1")),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("postgres probe timed out")), 2000),
        ),
      ]);
      return { ok: true, detail: "postgres" };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
