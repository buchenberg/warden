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
  name: string; // character name or entity id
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

/** Record a completed turn into the transcript. */
export function recordTurn(
  state: CampaignState,
  player: string,
  warden: string,
  toolCalls: Turn["toolCalls"],
): void {
  state.transcript.push({ number: state.turn, player, warden, toolCalls });
  state.turn++;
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
  return state;
}
