/**
 * Context assembly: builds the Warden's message list for the turn — persona
 * prompt, authoritative state excerpt, scenario block, rolling summary,
 * relevant durable facts, and the pruned recent transcript. This is the
 * loop's `assemble` middleware; swapping it changes everything the model
 * sees without touching the cycle.
 */
import type { TurnMiddleware } from "../pipeline.js";
import { assembleMessages, type ChatMessage } from "../llm.js";
import { retrieveMemories } from "../memory.js";
import { loadScenario, scenarioBlock } from "../../content/scenario.js";
import type { CampaignState } from "../../store/state.js";

/**
 * Compact, authoritative excerpt of the game state for the Warden's context.
 * This is the Warden's screen: HP, conditions, and the encounter turn order
 * it must respect in narration.
 */
export function stateExcerpt(state: CampaignState): string {
  const lines: string[] = [];
  const c = state.character;
  if (c) {
    const bits = [
      `${c.name} (${c.class} ${c.level})`,
      `HP ${c.hp.current}/${c.hp.max}`,
      `AC ${c.ac}`,
      `${c.gold} gp`,
    ];
    if (c.inventory.length) bits.push(c.inventory.map((i) => `${i.qty}× ${i.name}`).join(", "));
    if (c.conditions.length) bits.push(`conditions: ${c.conditions.join(", ")}`);
    if (c.hp.current === 0) {
      bits.push("UNCONSCIOUS AND DYING: cannot act or move; roll death_save at the start of each of their turns");
    }
    lines.push(`- ${bits.join(" | ")}`);
  }
  const combatants = Object.values(state.entities).filter((e) => e.hp);
  for (const e of combatants) {
    const bits = [`${e.name}`, `HP ${e.hp!.current}/${e.hp!.max}`];
    if (e.ac) bits.push(`AC ${e.ac}`);
    if (e.statblock) bits.push(e.statblock);
    if (e.hp!.current === 0) bits.push("down");
    lines.push(`- ${bits.join(" | ")}`);
  }
  const enc = state.encounter;
  if (enc) {
    const order = enc.order.map((o) => o.name).join(" → ");
    const active = enc.order[enc.activeIndex]?.name;
    lines.push(`- Encounter: round ${enc.order.length ? enc.round : 1}, order ${order}; it is ${active}'s turn`);
    let activeHp0 = false;
    if (active) {
      if (state.character && active === state.character.name) {
        activeHp0 = state.character.hp.current === 0;
      } else {
        const e = state.entities[
          active.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
        ];
        activeHp0 = e?.hp?.current === 0;
      }
    }
    if (active && activeHp0) {
      lines.push(`- ${active} is at 0 HP: roll death_save for them NOW, before anything else`);
    }
    for (const [name, tally] of Object.entries(enc.deathSaves)) {
      lines.push(`- Death saves — ${name}: ${tally.successes} success(es), ${tally.failures} failure(s)`);
    }
  }
  if (state.scene.location !== "unset") lines.push(`- Location: ${state.scene.location}`);
  return lines.join("\n");
}

/** The scenario block for the current act, or empty when running freeform. */
async function currentScenarioBlock(state: CampaignState): Promise<string> {
  if (!state.scenarioId) return "";
  try {
    return scenarioBlock(await loadScenario(state.scenarioId), state.act);
  } catch {
    return ""; // scenario file missing — run freeform
  }
}

export function contextAssembly(): TurnMiddleware {
  return {
    name: "context-assembly",
    async assemble(ctx) {
      const scenarioText = await currentScenarioBlock(ctx.state);
      const messages: ChatMessage[] = assembleMessages(
        ctx.state.transcript.map((t) => ({ player: t.player, warden: t.warden })),
        ctx.state.summary,
        stateExcerpt(ctx.state),
        scenarioText,
        retrieveMemories(ctx.state, ctx.input),
        ctx.input,
      );
      ctx.messages = messages;
    },
  };
}
