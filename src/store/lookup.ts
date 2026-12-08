/**
 * Canonical name lookup: the one implementation of "turn what the Warden
 * said into a tracked being". Names and slugs resolve identically in every
 * tool and in the agent layer — identity rules can no longer desync.
 */
import type { CampaignState, CharacterSheet, Entity } from "./state.js";

/** The canonical slug: the id format for entities and combat references. */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Resolve a name to the player character or a tracked entity:
 * exact character name, then entity by slug id, then exact entity name.
 * A miss returns {}; callers map it to their own error contract.
 */
export function findEntity(state: CampaignState, name: string): { sheet?: CharacterSheet; entity?: Entity } {
  const q = name.trim().toLowerCase();
  if (state.character && state.character.name.toLowerCase() === q) return { sheet: state.character };
  const id = slugify(name);
  const entity = state.entities[id];
  if (entity) return { entity };
  for (const e of Object.values(state.entities)) {
    if (e.name.toLowerCase() === q) return { entity: e };
  }
  return {};
}
