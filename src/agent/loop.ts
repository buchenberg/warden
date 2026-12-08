/**
 * The agent loop core: one player turn -> tool calls -> narration. This
 * module owns only the LLM<->tool cycle and the tool-call budget — pure
 * control flow. Everything else (context assembly, logging, persistence,
 * summarization) is a pipeline middleware; see pipeline.ts and
 * middleware/index.ts.
 */
import type { Llm, ChatMessage } from "./llm.js";
import type { Tool, ToolContext } from "../tools/index.js";
import { defaultPipeline } from "./middleware/index.js";
import { runHook, runBeforeRound, runAfterToolCall, type TurnMiddleware, type TurnContext } from "./pipeline.js";

export const MAX_TOOL_ROUNDS = 10;

export interface TurnOutcome {
  narration: string;
  toolCalls: { name: string; args: string; result: string }[];
}

/**
 * Run one player turn through the cycle. Middleware default to the
 * standard pipeline; pass a custom array to extend or replace behavior
 * without touching this loop.
 */
export async function runTurn(
  llm: Llm,
  tools: Map<string, Tool>,
  ctx: ToolContext,
  playerInput: string,
  middlewares: TurnMiddleware[] = defaultPipeline(llm),
): Promise<TurnOutcome> {
  const turn: TurnContext = {
    state: ctx.state,
    input: playerInput,
    messages: [],
    tools,
    toolLog: [],
    narration: "",
    rounds: 0,
    events: ctx.events,
  };

  await runHook(middlewares, "assemble", turn);
  const schema = [...tools.values()].map((t) => t.spec);

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    await runBeforeRound(middlewares, turn, round);
    turn.rounds = round + 1;
    const reply = await llm.chat(turn.messages, schema);
    if (reply.toolCalls.length === 0) {
      turn.narration = reply.content?.trim() ?? "";
      await runHook(middlewares, "finalize", turn);
      return { narration: turn.narration, toolCalls: turn.toolLog };
    }

    turn.messages.push({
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
      const record = { name: call.name, args: call.args, result: JSON.stringify(resultJson) };
      turn.toolLog.push(record);
      await runAfterToolCall(middlewares, turn, record);
      const toolMsg: ChatMessage = { role: "tool", tool_call_id: call.id, content: record.result };
      turn.messages.push(toolMsg);
    }
  }

  // Budget exhausted: force a final narration without tools available.
  await runBeforeRound(middlewares, turn, MAX_TOOL_ROUNDS);
  turn.rounds = MAX_TOOL_ROUNDS + 1;
  const forced = await llm.chat(
    [...turn.messages, { role: "user", content: "(Resolve the scene now and narrate the outcome without further rolls.)" }],
    [],
  );
  turn.narration = forced.content?.trim() ?? "";
  await runHook(middlewares, "finalize", turn);
  return { narration: turn.narration, toolCalls: turn.toolLog };
}
