/**
 * Status formatting: the one renderer of "how a character is doing" shared
 * by the REPL, the TUI, and the Warden's context excerpt. Surfaces choose
 * layout; these functions own the fields and their order.
 */
import type { CampaignState, CharacterSheet } from "../store/state.js";

/** Character vitals: name/class/level, HP, AC, gold, inventory, conditions. */
export function characterStatusParts(c: CharacterSheet): string[] {
  const parts = [
    `${c.name} (${c.class} ${c.level})`,
    `HP ${c.hp.current}/${c.hp.max}`,
    `AC ${c.ac}`,
    `${c.gold} gp`,
  ];
  if (c.inventory.length) parts.push(c.inventory.map((i) => `${i.qty}× ${i.name}`).join(", "));
  if (c.conditions.length) parts.push(c.conditions.join(", "));
  if (c.skills.length) parts.push(`proficient: ${c.skills.join(", ")}`);
  return parts;
}

/** One-line session status: character vitals plus encounter/scenario pace. */
export function statusLine(state: CampaignState): string | null {
  const c = state.character;
  if (!c) return null;
  const parts = characterStatusParts(c);
  if (state.encounter) parts.push(`round ${state.encounter.round}`);
  if (state.scenarioId) parts.push(`act ${state.act}`);
  return parts.join("  |  ");
}
