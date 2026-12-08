/**
 * Canonical campaign state. This store is the save file and the single source
 * of truth: the Warden's context is derived from it, never authoritative.
 */

export interface Item {
  name: string;
  qty: number;
  description?: string;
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
}

/** A tracked non-player entity: NPC, creature, object, or place. */
export interface Entity {
  id: string; // slug key
  name: string;
  kind: "npc" | "creature" | "object" | "place";
  description: string;
  hp?: { current: number; max: number };
  ac?: number;
  statblock?: string; // SRD monster id, e.g. "goblin"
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

/** Fill in fields missing from older save files. */
export function migrate(state: CampaignState): CampaignState {
  state.entities ??= {};
  state.encounter ??= null;
  state.summaryUpTo ??= 0;
  state.memories ??= [];
  state.scenarioId ??= null;
  if (state.character) {
    state.character.inventory ??= [];
    state.character.gold ??= 0;
    state.character.conditions ??= [];
  }
  // Pre-id combatants (encounter.order stored display names only): the
  // player's identity is the character name; an entity's is its slug id.
  if (state.encounter) {
    for (const c of state.encounter.order) {
      if (!c.id) {
        c.id = c.isPlayer
          ? (state.character?.name ?? c.name)
          : c.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      }
    }
  }
  return state;
}
