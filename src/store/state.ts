/**
 * Canonical campaign state. This store is the save file and the single source
 * of truth: the Warden's context is derived from it, never authoritative.
 */

import { slugify } from "./lookup.js";

export interface Item {
  name: string;
  qty: number;
  description?: string | undefined;
}

export interface CharacterSheet {
  name: string;
  class: string;
  level: number;
  abilities: { str: number; dex: number; con: number; int: number; wis: number; cha: number };
  hp: { current: number; max: number };
  ac: number;
  proficiencyBonus: number;
  inventory: Item[];
  gold: number;
  conditions: string[];
  /** Skill proficiencies, canonical lowercase names (see engine/skills.ts). */
  skills: string[];
}

/** A tracked non-player entity: NPC, creature, object, or place. */
export interface Entity {
  id: string; // slug key
  name: string;
  kind: "npc" | "creature" | "object" | "place";
  description: string;
  hp?: { current: number; max: number } | undefined;
  ac?: number | undefined;
  statblock?: string | undefined; // SRD monster id, e.g. "goblin"
  notes: Record<string, string>;
}

export interface Combatant {
  /** Stable identity: the character's name (player) or the entity's id. */
  id: string;
  name: string; // display name
  initiative: number;
  isPlayer: boolean;
}

export interface Encounter {
  round: number;
  order: Combatant[]; // sorted by initiative, descending
  activeIndex: number;
  deathSaves: Record<string, { successes: number; failures: number }>;
}

export interface Scene {
  location: string;
  description: string;
  timeOfDay: string;
  presentNpcs: string[];
}

export interface Memory {
  id: string;
  fact: string;
  importance: number; // 1..5
  turn: number;
  /** The fact's embedding, for semantic recall; rounded, and filled in on first recall once an embedding model is configured. */
  embedding?: number[] | undefined;
  /** Which model produced `embedding`; vectors from different models are never compared. */
  embeddingModel?: string | undefined;
}

export interface DiceLogEntry {
  turn: number;
  expression: string;
  reason: string;
  total: number;
  rolls: number[];
}

export interface Turn {
  number: number;
  player: string;
  warden: string;
  toolCalls: { name: string; args: string; result: string }[];
}

export interface CampaignState {
  version: 1;
  campaignName: string;
  createdAt: string;
  turn: number; // next turn number
  act: number;
  scenarioId: string | null; // content/scenarios/<id> when a script is attached
  character: CharacterSheet | null;
  entities: Record<string, Entity>;
  encounter: Encounter | null;
  scene: Scene;
  memories: Memory[];
  diceLog: DiceLogEntry[];
  transcript: Turn[];
  summary: string;
  summaryUpTo: number; // last turn number included in the rolling summary
}

export function newState(campaignName: string): CampaignState {
  return {
    version: 1,
    campaignName,
    createdAt: new Date().toISOString(),
    turn: 1,
    act: 1,
    scenarioId: null,
    character: null,
    entities: {},
    encounter: null,
    scene: { location: "unset", description: "", timeOfDay: "unset", presentNpcs: [] },
    memories: [],
    diceLog: [],
    transcript: [],
    summary: "",
    summaryUpTo: 0,
  };
}

/**
 * Record a completed turn into the transcript. Returns the number of the
 * turn that was recorded — the single authoritative value downstream
 * middleware (persister, events) must carry, never re-derive.
 */
export function recordTurn(
  state: CampaignState,
  player: string,
  warden: string,
  toolCalls: Turn["toolCalls"],
): number {
  const number = state.turn;
  state.transcript.push({ number, player, warden, toolCalls });
  state.turn++;
  return number;
}

/**
 * A save document as an older warden may have written it: sections may be
 * absent and nested shapes may predate newer fields — exactly what migrate()
 * fills in. Current CampaignState shapes are assignable to it, so normal
 * saves pass through unchanged.
 */
export interface LegacySave extends Partial<Omit<CampaignState, "character" | "encounter">> {
  character?: Partial<CharacterSheet> | null;
  encounter?: LegacyEncounter | null;
}

/** Pre-id encounters stored display names only; migrate assigns ids. */
export interface LegacyEncounter extends Omit<Encounter, "order" | "deathSaves"> {
  order: (Omit<Combatant, "id"> & { id?: string | undefined })[];
  deathSaves?: Record<string, { successes: number; failures: number }> | undefined;
}

/** Fill in fields missing from older save files. */
export function migrate(state: LegacySave): CampaignState {
  state.entities ??= {};
  state.encounter ??= null;
  state.summaryUpTo ??= 0;
  state.memories ??= [];
  state.scenarioId ??= null;
  if (state.character) {
    state.character.inventory ??= [];
    state.character.gold ??= 0;
    state.character.conditions ??= [];
    state.character.skills ??= []; // saves predate skill proficiencies
  }
  // Pre-id combatants (encounter.order stored display names only): the
  // player's identity is the character name; an entity's is its slug id.
  if (state.encounter) {
    state.encounter.deathSaves ??= {};
    for (const c of state.encounter.order) {
      c.id ??= c.isPlayer ? (state.character?.name ?? c.name) : slugify(c.name);
    }
  }
  // Every field has been defaulted above; the one cast is the function's
  // contract with its callers.
  return state as unknown as CampaignState;
}
