/**
 * Context assembly: builds the Warden's message list for the turn — persona
 * prompt, scenario block, rolling summary, the transcript the summary does
 * not cover yet, and — last, where they break no cached prefix — the
 * durable facts this input recalls and the authoritative state excerpt.
 * This is the loop's `assemble` middleware; swapping it changes everything
 * the model sees without touching the cycle.
 */
import type { TurnMiddleware } from "../pipeline.js";
import { assembleMessages, MAX_UNSUMMARIZED_TURNS, type ChatMessage } from "../llm.js";
import { retrieveMemories, unsummarizedTurns } from "../memory.js";
import { SYSTEM_PROMPT, SYSTEM_PROMPT_SPLIT } from "../prompt.js";
import { loadScenario, scenarioBlock, mapBlock } from "../../content/scenario.js";
import { characterStatusParts } from "../../cli/status.js";
import { slotSummary } from "../../engine/spells.js";
import type { CampaignState } from "../../store/state.js";
import type { Embedder } from "../embeddings.js";
import type { FactRecall } from "../../store/campaign-store.js";
import { findEntity } from "../../store/lookup.js";

/**
 * Compact, authoritative excerpt of the game state for the Warden's context.
 * This is the Warden's screen: HP, conditions, and the encounter turn order
 * it must respect in narration.
 */
export function stateExcerpt(state: CampaignState): string {
  const lines: string[] = [];
  const c = state.character;
  if (c) {
    const bits = characterStatusParts(c);
    if (c.conditions.length) bits.push(`conditions: ${c.conditions.join(", ")}`);
    const slots = slotSummary(c.slots);
    if (slots) bits.push(`slots: ${slots}`);
    if (c.concentration) bits.push(`concentrating: ${c.concentration.spell}`);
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
    if (e.conditions?.length) bits.push(e.conditions.join(", "));
    if (e.hp!.current === 0) bits.push("down");
    lines.push(`- ${bits.join(" | ")}`);
  }
  const enc = state.encounter;
  if (enc) {
    const order = enc.order.map((o) => o.name).join(" → ");
    const active = enc.order[enc.activeIndex]?.name;
    lines.push(`- Encounter: round ${enc.order.length ? enc.round : 1}, order ${order}; it is ${active}'s turn`);
    const activeHp0 = active
      ? (findEntity(state, active).sheet ?? findEntity(state, active).entity)?.hp?.current === 0
      : false;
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

/** The scenario block for the current act plus the fog-of-war map, or empty
 * when running freeform. Unrevealed locations never appear. */
async function currentScenarioBlock(state: CampaignState): Promise<string> {
  if (!state.scenarioId) return "";
  try {
    const scenario = await loadScenario(state.scenarioId);
    const map = mapBlock(scenario, state.locations, Object.values(state.entities));
    return [scenarioBlock(scenario, state.act), map].filter(Boolean).join("\n");
  } catch {
    return ""; // scenario file missing — run freeform
  }
}

/**
 * @param opts.embedder semantic fact recall when an embedding model is
 * configured; null keeps recall lexical.
 * @param opts.indexFor the campaign's memory index (keyword search, fact
 * vectors) from
 * the store; without one the plain word-overlap rule stands in.
 */
export function contextAssembly(
  opts: { embedder?: Embedder | null; indexFor?: ((state: CampaignState) => FactRecall | null) | null } = {},
): TurnMiddleware {
  const embedder = opts.embedder ?? null;
  return {
    name: "context-assembly",
    async assemble(ctx) {
      const scenarioText = await currentScenarioBlock(ctx.state);
      const index = opts.indexFor?.(ctx.state) ?? null;
      const memories = await retrieveMemories(ctx.state, ctx.input, { embedder, index });
      const messages: ChatMessage[] = assembleMessages(
        unsummarizedTurns(ctx.state).map((t) => ({ player: t.player, warden: t.warden })),
        ctx.state.summary,
        stateExcerpt(ctx.state),
        scenarioText,
        memories,
        ctx.input,
        MAX_UNSUMMARIZED_TURNS,
        ctx.splitBookkeeping ? SYSTEM_PROMPT_SPLIT : SYSTEM_PROMPT,
      );
      ctx.messages = messages;
    },
  };
}
