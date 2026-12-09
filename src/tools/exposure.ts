/**
 * Lazy tool loading: the catalog the model sees is rebuilt every round from
 * the phase of play, so a tool costs no context until it can be used, and
 * appears the moment it can (begin_combat makes the encounter tools usable
 * on the next round of the same turn). An unloaded tool cannot be called
 * either — the loop refuses it with the reason — which also keeps a
 * confused model from replacing an existing character sheet.
 */
import type { Tool } from "./index.js";
import type { CampaignState } from "../store/state.js";

export interface ExposureRule {
  tool: string;
  /** How the tool explains its absence: "it loads <loadsWhen>". */
  loadsWhen: string;
  hidden: (state: CampaignState) => boolean;
}

/** Tools that load by phase. Anything not listed is always loaded. */
export const EXPOSURE_RULES: readonly ExposureRule[] = [
  {
    tool: "set_character",
    loadsWhen: "only while no character exists (it creates or replaces the sheet)",
    hidden: (state) => state.character !== null,
  },
  {
    tool: "death_save",
    loadsWhen: "only during an active encounter",
    hidden: (state) => state.encounter === null,
  },
  {
    tool: "next_combatant",
    loadsWhen: "only during an active encounter",
    hidden: (state) => state.encounter === null,
  },
  {
    tool: "end_combat",
    loadsWhen: "only during an active encounter",
    hidden: (state) => state.encounter === null,
  },
  {
    tool: "advance_act",
    loadsWhen: "only when a scenario is attached to the campaign",
    hidden: (state) => !state.scenarioId,
  },
];

/** Why `name` is not loaded in this state, or null when it is loaded (or does not exist). */
export function unavailableReason(state: CampaignState, name: string): string | null {
  const rule = EXPOSURE_RULES.find((r) => r.tool === name);
  return rule && rule.hidden(state) ? `it loads ${rule.loadsWhen}` : null;
}

/** The tools the model may see and call in this state, in catalog order. */
export function visibleTools(tools: Map<string, Tool>, state: CampaignState): Map<string, Tool> {
  return new Map([...tools].filter(([name]) => unavailableReason(state, name) === null));
}
