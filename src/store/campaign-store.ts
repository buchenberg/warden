/**
 * The campaign store interface (dependency inversion): the REPL, TUI, and
 * the turn-persister middleware depend on this abstraction, not on any
 * concrete persistence format.
 */
import type { CampaignState } from "./state.js";
import { JsonFileStore } from "./json-file-store.js";
import { SqliteStore } from "./sqlite-store.js";
import { userPref } from "../config.js";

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
}

/**
 * Pick the store from the environment, or the config file. Default: sqlite
 * (transactional, queryable, one .db file per campaign). Set WARDEN_STORE=json
 * or the file's "store": "json" for the original flat JSON documents.
 */
export function resolveStore(env: NodeJS.ProcessEnv = process.env): CampaignStore {
  // userPref owns the precedence (environment, then the config file, with an
  // empty variable counting as unset); the default is the last resort.
  const kind = userPref("store", "WARDEN_STORE", env) ?? "sqlite";
  if (kind === "sqlite") return new SqliteStore();
  if (kind === "json") return new JsonFileStore();
  throw new Error(`unknown WARDEN_STORE '${kind}' — expected 'sqlite' or 'json'`);
}
