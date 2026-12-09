/**
 * The memory index: the campaign's durable facts made searchable, inside the
 * campaign's own database. Two structures over one table — `memories` holds
 * each fact with its vector as a BLOB, and `memories_fts` is an FTS5 index
 * over the fact text, kept current by triggers.
 *
 * The snapshot in the `campaign` row stays authoritative; this is a
 * projection, rebuilt from `state.memories` on every commit, so it can never
 * disagree with the save for longer than a turn. Fact recall uses it two ways:
 * vectors for meaning, FTS for the words a player actually typed.
 */
import { DatabaseSync } from "node:sqlite";
import type { FactRecall } from "./campaign-store.js";
import type { Memory } from "./state.js";

/**
 * FTS5 with the porter stemmer over unicode tokens: "promised" matches
 * "promise", "tracks" matches "tracked". The index is external-content — it
 * borrows the fact text from `memories` rather than storing a second copy —
 * and the triggers keep it in step with inserts, edits and deletes.
 */
export const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  fact TEXT NOT NULL,
  importance INTEGER NOT NULL,
  turn INTEGER NOT NULL,
  embedding_model TEXT,
  embedding BLOB
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  fact, content='memories', content_rowid='rowid', tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF fact ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, fact) VALUES ('delete', old.rowid, old.fact);
  INSERT INTO memories_fts(rowid, fact) VALUES (new.rowid, new.fact);
END;
`;

/** One keyword hit: the fact, and its BM25 relevance (higher is better). */
export interface FactHit {
  id: string;
  fact: string;
  score: number;
}

export class MemoryIndex implements FactRecall {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Make the table match the campaign's facts: upsert every fact, drop rows
   * for facts that no longer exist. A vector belongs to a fact's text, so an
   * edited fact loses its vector until it is embedded again; an untouched one
   * keeps it.
   */
  sync(memories: readonly Memory[]): void {
    const upsert = this.db.prepare(
      `INSERT INTO memories (id, fact, importance, turn) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         fact = excluded.fact, importance = excluded.importance, turn = excluded.turn,
         embedding_model = CASE WHEN memories.fact = excluded.fact THEN memories.embedding_model END,
         embedding = CASE WHEN memories.fact = excluded.fact THEN memories.embedding END`,
    );
    for (const m of memories) upsert.run(m.id, m.fact, m.importance, m.turn);
    const live = new Set(memories.map((m) => m.id));
    const rows = this.db.prepare("SELECT id FROM memories").all() as { id: string }[];
    const remove = this.db.prepare("DELETE FROM memories WHERE id = ?");
    for (const { id } of rows) if (!live.has(id)) remove.run(id);
  }

  /**
   * Facts matching any of the terms, most relevant first (BM25). Callers pass
   * words, not raw input: FTS5's MATCH syntax gives meaning to quotes,
   * parentheses and operators, and a player's punctuation must never become a
   * query. An empty term list matches nothing.
   */
  async search(terms: readonly string[], limit: number): Promise<FactHit[]> {
    const words = terms.filter((t) => /^[\p{L}\p{N}]+$/u.test(t));
    if (!words.length) return [];
    const match = words.map((t) => `"${t}"`).join(" OR ");
    return this.db
      .prepare(
        `SELECT m.id, m.fact, -bm25(memories_fts) AS score
         FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE memories_fts MATCH ? ORDER BY score DESC, m.turn LIMIT ?`,
      )
      .all(match, limit) as unknown as FactHit[];
  }

  /** The vectors a given model produced, as float32 views over the stored BLOBs. */
  async vectors(model: string): Promise<{ id: string; vector: Float32Array }[]> {
    const rows = this.db
      .prepare("SELECT id, embedding FROM memories WHERE embedding_model = ? AND embedding IS NOT NULL")
      .all(model) as { id: string; embedding: Uint8Array }[];
    return rows.map(({ id, embedding }) => ({ id, vector: new Float32Array(Uint8Array.from(embedding).buffer) }));
  }

  /** Record a fact's vector for a model. A fact not yet synced into the table is left alone. */
  async setVector(id: string, model: string, vector: Float32Array): Promise<void> {
    this.db
      .prepare("UPDATE memories SET embedding_model = ?, embedding = ? WHERE id = ?")
      .run(model, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength), id);
  }
}
