/**
 * Canonical campaign state. This store is the save file and the single source
 * of truth: the Warden's context is derived from it, never authoritative.
 */

import { slugify } from "./lookup.js";
import { CLASS_SAVE_PROFICIENCIES, slotsForLevel, xpForLevel } from "../engine/character.js";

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
  /** Saving-throw proficiencies: canonical ability keys (str, dex, con, int, wis, cha). */
  saves: string[];
  /** Experience points; leveling is driven by the SRD thresholds (engine/levels.ts). */
  xp: number;
  /** Known or prepared spell ids from the SRD pack (a record of knowledge; casting is not gated on it). */
  spells: string[];
  /** Spell slots by slot level ("1".."9") — max capacity and how many are spent. */
  slots: { max: Record<string, number>; used: Record<string, number> };
  /** The one spell being concentrated on, or null (engine/spells.ts enforces one at a time). */
  concentration: { spell: string } | null;
  /** Hit dice: `total` is the character level, `used` are spent until a rest restores them. */
  hitDice: { used: number; total: number };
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
  /** Conditions in force on it: canonical SRD ids (engine/conditions.ts). */
  conditions?: string[] | undefined;
  /**
   * Where this entity stands on the scenario map (location id), when that
   * matters. Unset means wherever the story has them — the map is not a
   * prison, just the authoritative record when movement counts.
   */
  locationId?: string | undefined;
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

/**
 * Fog-of-war log for keyed scenarios: where the party stands and which
 * locations' content has been revealed. Unrevealed locations never enter
 * the Warden's context — the enter_location tool is the only gate.
 */
export interface LocationLog {
  current: string | null; // scenario location id, or null before the first move
  /** Location id -> the turn it was first entered. */
  revealed: Record<string, number>;
  /**
   * The mutation ledger: location id -> note key -> value. What actions did
   * to a place — burned, searched, collapsed — durable and authoritative.
   */
  notes: Record<string, Record<string, string>>;
}

export interface Memory {
  id: string;
  fact: string;
  importance: number; // 1..5
  turn: number;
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
  toolCalls: { name: string; args: string; result: string; by?: "warden" | "bookkeeper" }[];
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
  locations: LocationLog;
  memories: Memory[];
  diceLog: DiceLogEntry[];
  transcript: Turn[];
  summary: string;
  summaryUpTo: number; // last turn number included in the rolling summary
  /** Turn number of the last long rest, or null. The clock is not modeled: the
   * only enforced limit is one long rest per turn (gap 18). */
  lastLongRestTurn: number | null;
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
    locations: { current: null, revealed: {}, notes: {} },
    memories: [],
    diceLog: [],
    transcript: [],
    summary: "",
    summaryUpTo: 0,
    lastLongRestTurn: null,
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
  state.locations ??= { current: null, revealed: {}, notes: {} }; // saves predate fog-of-war maps
  state.locations.revealed ??= {};
  state.locations.notes ??= {};
  for (const e of Object.values(state.entities)) e.locationId ??= undefined; // type-normalize old saves
  state.summaryUpTo ??= 0;
  state.memories ??= [];
  state.scenarioId ??= null;
  state.lastLongRestTurn ??= null;
  if (state.character) {
    state.character.inventory ??= [];
    state.character.gold ??= 0;
    state.character.conditions ??= [];
    state.character.skills ??= []; // saves predate skill proficiencies
    // Saves predate saving throws: fill in the class's SRD proficiencies.
    state.character.saves ??= [...(CLASS_SAVE_PROFICIENCIES[state.character.class ?? ""] ?? [])];
    state.character.xp ??= xpForLevel(state.character.level ?? 1);
    state.character.spells ??= [];
    state.character.slots ??= { max: slotsForLevel(state.character.level ?? 1, state.character.class ?? ""), used: {} };
    state.character.concentration ??= null;
    state.character.hitDice ??= { used: 0, total: state.character.level ?? 1 };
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
