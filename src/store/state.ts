/**
 * Canonical campaign state. This store is the save file and the single source
 * of truth: the Warden's context is derived from it, never authoritative.
 */

export interface CharacterSheet {
  name: string;
  class: string;
  level: number;
  abilities: { str: number; dex: number; con: number; int: number; wis: number; cha: number };
  hp: { current: number; max: number };
  ac: number;
  proficiencyBonus: number;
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
  character: CharacterSheet | null;
  scene: Scene;
  memories: Memory[];
  diceLog: DiceLogEntry[];
  transcript: Turn[];
  summary: string;
}

export function newState(campaignName: string): CampaignState {
  return {
    version: 1,
    campaignName,
    createdAt: new Date().toISOString(),
    turn: 1,
    act: 1,
    character: null,
    scene: { location: "unset", description: "", timeOfDay: "unset", presentNpcs: [] },
    memories: [],
    diceLog: [],
    transcript: [],
    summary: "",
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
