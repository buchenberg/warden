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
  {
    tool: "enter_location",
    loadsWhen: "only when a scenario is attached to the campaign",
    hidden: (state) => !state.scenarioId,
  },
  {
    tool: "update_location",
    loadsWhen: "only when a scenario is attached to the campaign",
    hidden: (state) => !state.scenarioId,
  },
  {
    tool: "move_entity",
    loadsWhen: "only when a scenario is attached to the campaign",
    hidden: (state) => !state.scenarioId,
  },
  // The mechanics added with saving throws, conditions, spells, rests and XP
  // all read or write the character sheet, so they cost no context until one
  // exists — the same rule set_character itself follows.
  ...["saving_throw", "cast_spell", "set_condition", "clear_condition", "rest", "award_xp"].map(
    (tool): ExposureRule => ({
      tool,
      loadsWhen: "once the character sheet exists (it reads or writes that sheet)",
      hidden: (state) => state.character === null,
    }),
  ),
];

/**
 * Split-mode tool ownership. When a bookkeeper model is configured, the
 * ledger tool is hidden from the Warden (the bookkeeper emits it after the
 * turn), and register_entity — the one ledger-adjacent tool combat needs
 * mid-turn — takes update_entity's place in the Warden's hands.
 * add_memory stays with the Warden in both modes: durable facts are a
 * narrative judgment (durable vs transient, importance 1–5), not
 * extraction — a flash model reading one turn cold misfiles them, and a
 * bad fact pollutes every future context, unreconciled.
 */
export const BOOKKEEPER_TOOLS = ["update_entity"] as const;

/**
 * Why `name` is not loaded in this state, or null when it is loaded (or does not exist).
 * In split mode the ledger tools are the bookkeeper's alone; in unified mode
 * register_entity is redundant (update_entity covers it).
 */
export function unavailableReason(
  state: CampaignState,
  name: string,
  splitBookkeeping = false,
): string | null {
  if (splitBookkeeping && (BOOKKEEPER_TOOLS as readonly string[]).includes(name)) {
    return "in split mode the bookkeeper applies it after the turn — narrate the change plainly instead";
  }
  if (!splitBookkeeping && name === "register_entity") {
    return "it loads only when a bookkeeper model is configured; update_entity covers it otherwise";
  }
  const rule = EXPOSURE_RULES.find((r) => r.tool === name);
  return rule && rule.hidden(state) ? `it loads ${rule.loadsWhen}` : null;
}

/** The tools the model may see and call in this state, in catalog order. */
export function visibleTools(
  tools: Map<string, Tool>,
  state: CampaignState,
  opts: { splitBookkeeping?: boolean | undefined } = {},
): Map<string, Tool> {
  const split = opts.splitBookkeeping ?? false;
  return new Map([...tools].filter(([name]) => unavailableReason(state, name, split) === null));
}
