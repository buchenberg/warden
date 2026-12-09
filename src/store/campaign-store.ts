/**
 * The campaign store (dependency inversion): the REPL, TUI, gateway and the
 * turn-persister middleware depend on this interface, not on SQL, so a test
 * can stand in for the real files. Two implementations: a SQLite database per
 * campaign (the local default), and a shared PostgreSQL database (cloud
 * deployments, chosen by DATABASE_URL). Both carry the memory index used
 * for fact recall.
 */
import type { CampaignState } from "./state.js";
import type { FactHit, MemoryIndex } from "./memory-index.js";
import { SqliteStore } from "./sqlite-store.js";
import { PostgresStore } from "./postgres-store.js";

/**
 * The recall half of the memory index: keyword search over durable facts and
 * the vectors a given embedding model produced for them. Async because the
 * Postgres implementation is; the SQLite one satisfies it trivially.
 */
export interface FactRecall {
  /**
   * Facts matching any of the terms, most relevant first (higher score is
   * better). Callers pass words, not raw input — see MemoryIndex.search.
   */
  search(terms: readonly string[], limit: number): Promise<FactHit[]>;
  /** The vectors a given model produced, as float32 arrays. */
  vectors(model: string): Promise<{ id: string; vector: Float32Array }[]>;
  /** Record a fact's vector for a model. A fact not yet synced is left alone. */
  setVector(id: string, model: string, vector: Float32Array): Promise<void>;
}

/** healthz's answer: what "healthy" means is the store's to define. */
export type StoreProbe = { ok: true; detail: string } | { ok: false; error: string };

export interface CampaignStore {
  /**
   * Load a campaign by name. Throws CampaignNotFoundError only when no save
   * exists; any other throw means the save is present but unreadable, and
   * callers must abort rather than start fresh (which would overwrite it).
   */
  load(name: string): Promise<CampaignState>;
  /** Names of saved campaigns, most recently played first. */
  list(): Promise<string[]>;
  /** Write the full campaign snapshot; returns where it was written. */
  save(state: CampaignState): Promise<string>;
  /**
   * Durably commit the just-finished turn (narration + its rolls) without
   * waiting for an explicit save. Called by the turn-persister middleware
   * every turn with the number the transcript recorder recorded; must be
   * idempotent for the same turn.
   */
  commitTurn(state: CampaignState, turnNumber: number): Promise<void>;
  /** The campaign's memory index — keyword search and fact vectors — for recall. */
  memoryIndex(state: Pick<CampaignState, "campaignName">): FactRecall;
  /** Is the store usable right now? The container's /healthz reports this. */
  probe(): Promise<StoreProbe>;
}

/** The store. A function, so callers never name the SQL and never choose a format. */
export function resolveStore(env: NodeJS.ProcessEnv = process.env): CampaignStore {
  // DATABASE_URL opts into the shared Postgres store; without it, local play
  // keeps the zero-setup SQLite default.
  if (env.DATABASE_URL) return PostgresStore.fromUrl(env.DATABASE_URL);
  return new SqliteStore();
}

/** Re-exported for callers that type their variables against the concrete index. */
export type { MemoryIndex };
