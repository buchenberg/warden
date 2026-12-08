/**
 * The agent loop: one player turn -> tool calls -> narration. Enforces a
 * per-turn tool-call budget so a confused model can't loop forever.
 */
import type { Llm, ChatMessage } from "./llm.js";
import { assembleMessages } from "./llm.js";
import type { Tool } from "../tools/index.js";
import type { ToolContext } from "../tools/index.js";
import { recordTurn, type CampaignState } from "../store/state.js";

export const MAX_TOOL_ROUNDS = 10;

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
  const messages = assembleMessages(
    state.transcript.map((t) => ({ player: t.player, warden: t.warden })),
    state.summary,
    playerInput,
  );

  const toolLog: { name: string; args: string; result: string }[] = [];
  const schema = [...tools.values()].map((t) => t.spec);

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const reply = await llm.chat(messages, schema);
    if (reply.toolCalls.length === 0) {
      const narration = reply.content?.trim() ?? "";
      recordTurn(state, playerInput, narration, toolLog);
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
  return { narration, toolCalls: toolLog };
}
