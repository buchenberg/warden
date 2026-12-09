/**
 * The agent loop core: one player turn -> tool calls -> narration. This
 * module owns only the LLM<->tool cycle and the tool-call budget — pure
 * control flow. Everything else (context assembly, logging, persistence,
 * summarization) is a pipeline middleware; see pipeline.ts and
 * middleware/index.ts.
 */
import type { Llm, ChatMessage } from "./llm.js";
import type { Tool, ToolContext } from "../tools/index.js";
import { dispatchTool } from "../tools/index.js";
import { unavailableReason, visibleTools } from "../tools/exposure.js";
import { defaultPipeline } from "./middleware/index.js";
import { runHook, runBeforeRound, runAfterToolCall, type TurnMiddleware, type TurnContext } from "./pipeline.js";

export const MAX_TOOL_ROUNDS = 10;

/**
 * The forced final round, once the tool budget is spent. It asks for an
 * honest pause, not an outcome: anything that still needed a tool call
 * stays unresolved, because narrating it here would mean inventing it.
 */
export const FORCED_NARRATION_PROMPT =
  "(Your tool budget for this turn is used up, so no more tool calls are possible. " +
  "Do not resolve or decide anything that would have needed one: leave any unresolved roll, " +
  "attack, or check open. Narrate the scene exactly as it stands from the tool results so far, " +
  "then hand the turn back to the player.)";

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
    splitBookkeeping: ctx.splitBookkeeping,
    events: ctx.events,
  };

  await runHook(middlewares, "assemble", turn);

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    await runBeforeRound(middlewares, turn, round);
    turn.rounds = round + 1;
    // Lazy loading: the schema is rebuilt every round from the phase of
    // play, so a tool that an earlier call made usable (begin_combat, say)
    // is there for the very next round of this turn. In split mode the
    // ledger tools are hidden from the Warden (the bookkeeper owns them).
    const visible = visibleTools(turn.tools, turn.state, { splitBookkeeping: turn.splitBookkeeping });
    const schema = [...visible.values()].map((t) => t.spec);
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
      // One place where tool failures become model-visible results: the
      // dispatcher owns the error contract (args-parse vs tool failure).
      // A tool that exists but is not loaded this round is refused with the
      // reason, judged against the live state; anything loaded dispatches
      // against the full catalog, so a call made usable earlier in this same
      // reply still runs.
      const why = unavailableReason(turn.state, call.name, turn.splitBookkeeping);
      const dispatched =
        why === null
          ? await dispatchTool(tools, call, ctx, visibleTools(turn.tools, turn.state, { splitBookkeeping: turn.splitBookkeeping }))
          : { ok: false, json: { error: `${call.name} is not available now: ${why}`, code: "unavailable" } };
      const record = { name: call.name, args: call.args, result: JSON.stringify(dispatched.json) };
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
    [...turn.messages, { role: "user", content: FORCED_NARRATION_PROMPT }],
    [],
  );
  turn.narration = forced.content?.trim() ?? "";
  await runHook(middlewares, "finalize", turn);
  return { narration: turn.narration, toolCalls: turn.toolLog };
}
