/**
 * The agent loop: one player turn -> tool calls -> narration. Enforces a
 * per-turn tool-call budget so a confused model can't loop forever.
 */
import type { Llm, ChatMessage } from "./llm.js";
import { assembleMessages } from "./llm.js";
import type { Tool } from "../tools/index.js";
import type { ToolContext } from "../tools/index.js";
import { recordTurn, type CampaignState } from "../store/state.js";
import { maybeSummarize, retrieveMemories } from "./memory.js";
import { loadScenario, scenarioBlock } from "../content/scenario.js";

export const MAX_TOOL_ROUNDS = 10;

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

export interface TurnOutcome {
  narration: string;
  toolCalls: { name: string; args: string; result: string }[];
}

export async function runTurn(
  llm: Llm,
  tools: Map<string, Tool>,
  ctx: ToolContext,
  playerInput: string,
): Promise<TurnOutcome> {
  const state = ctx.state;
  let scenarioText = "";
  if (state.scenarioId) {
    try {
      scenarioText = scenarioBlock(await loadScenario(state.scenarioId), state.act);
    } catch {
      scenarioText = ""; // scenario file missing — run freeform
    }
  }
  const messages = assembleMessages(
    state.transcript.map((t) => ({ player: t.player, warden: t.warden })),
    state.summary,
    stateExcerpt(state),
    scenarioText,
    retrieveMemories(state, playerInput),
    playerInput,
  );

  const toolLog: { name: string; args: string; result: string }[] = [];
  const schema = [...tools.values()].map((t) => t.spec);

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const reply = await llm.chat(messages, schema);
    if (reply.toolCalls.length === 0) {
      const narration = reply.content?.trim() ?? "";
      recordTurn(state, playerInput, narration, toolLog);
      await maybeSummarize(llm, state);
      return { narration, toolCalls: toolLog };
    }

    messages.push({
      role: "assistant",
      content: reply.content,
      tool_calls: reply.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function" as const,
        function: { name: tc.name, arguments: tc.args },
      })),
    });
    for (const call of reply.toolCalls) {
      const tool = tools.get(call.name);
      let resultJson: unknown;
      if (!tool) {
        resultJson = { error: `unknown tool: ${call.name}` };
      } else {
        try {
          resultJson = (await tool.run(JSON.parse(call.args || "{}"), ctx)).json;
        } catch (err) {
          resultJson = { error: `tool ${call.name} failed: ${(err as Error).message}` };
        }
      }
      const resultStr = JSON.stringify(resultJson);
      toolLog.push({ name: call.name, args: call.args, result: resultStr });
      const toolMsg: ChatMessage = { role: "tool", tool_call_id: call.id, content: resultStr };
      messages.push(toolMsg);
    }
  }

  // Budget exhausted: force a final narration without tools available.
  const forced = await llm.chat(
    [...messages, { role: "user", content: "(Resolve the scene now and narrate the outcome without further rolls.)" }],
    [],
  );
  const narration = forced.content?.trim() ?? "";
  recordTurn(state, playerInput, narration, toolLog);
  await maybeSummarize(llm, state);
  return { narration, toolCalls: toolLog };
}
