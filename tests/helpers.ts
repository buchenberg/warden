/** Test helpers: direct state manipulation without going through tools. */
import type { CampaignState } from "../src/store/state.js";
import { createSheet } from "../src/engine/character.js";
import type { Entity } from "../src/store/state.js";

export function setCharacterDirect(
  state: CampaignState,
  opts: { name: string; class: string; abilities?: Record<string, number> },
): void {
  state.character = createSheet({
    name: opts.name,
    class: opts.class,
    abilities: opts.abilities ?? { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 },
  });
}

export function registerEntityDirect(state: CampaignState, entity: Entity): void {
  state.entities[entity.id] = entity;
}
