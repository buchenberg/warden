/**
 * The campaign store (dependency inversion): the REPL, TUI, gateway and the
 * turn-persister middleware depend on this interface, not on SQL, so a test
 * can stand in for the real files. One implementation: a SQLite database per
 * campaign, which also carries the memory index used for fact recall.
 */
import type { CampaignState } from "./state.js";
import type { MemoryIndex } from "./memory-index.js";
import { SqliteStore } from "./sqlite-store.js";

export interface CampaignStore {
  /**
   * Load a campaign by name. Throws CampaignNotFoundError only when no save
   * exists; any other throw means the save is present but unreadable, and
   * callers must abort rather than start fresh (which would overwrite it).
   */
  load(name: string): Promise<CampaignState>;
  /** Names of saved campaigns, most recently played first. */
  list(): Promise<string[]>;
  /** Write the full campaign snapshot; returns the file written. */
  save(state: CampaignState): Promise<string>;
  /**
   * Durably commit the just-finished turn (narration + its rolls) without
   * waiting for an explicit save. Called by the turn-persister middleware
   * every turn with the number the transcript recorder recorded; must be
   * idempotent for the same turn.
   */
  commitTurn(state: CampaignState, turnNumber: number): Promise<void>;
  /** The campaign's memory index — FTS5 keyword search and fact vectors — for recall. */
  memoryIndex(state: Pick<CampaignState, "campaignName">): MemoryIndex;
}

/** The store. A function, so callers never name the SQL and never choose a format. */
export function resolveStore(): CampaignStore {
  return new SqliteStore();
}
