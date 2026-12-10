/**
 * The bookkeeper: a second, cheap structured model that owns state
 * bookkeeping after each turn — NPC disposition, inventory, conditions,
 * scene movement, and damage/healing the Warden's rolls authorized. The
 * Warden narrates; this middleware reads the finished turn (player input,
 * tool log, narration) and emits tool calls against the same catalog and
 * validation the Warden used, so no new write path exists. Durable facts
 * (add_memory) stay with the Warden in both modes — importance and
 * durability are narrative judgment, and a misfiled fact pollutes every
 * future context unreconciled.
 *
 * Failure contract: a broken or missing extraction must never fail the
 * turn — the state stays coherent, stale by one turn at worst. Parse
 * failures get one retry with the error quoted back; anything else is a
 * silent no-op (a debug line at most).
 *
 * Pipeline position: before the transcript recorder, so its calls land in
 * the turn's recorded tool log (and the experiments harness can score them)
 * and before the persister, so the commit includes them.
 */
import type { TurnContext, TurnMiddleware, ToolCallRecord } from "../pipeline.js";
import type { ChatMessage, Llm, LlmReply } from "../llm.js";
import { stateExcerpt } from "./context-assembly.js";
import { dispatchTool, type Tool, type ToolContext } from "../../tools/index.js";
import { BOOKKEEPER_TOOLS } from "../../tools/exposure.js";
import { conditions } from "../../content/srd.js";

/**
 * The canonical SRD condition ids, loaded once and cached. The bookkeeper
 * may only apply these: flash models keep inventing plausible-sounding
 * conditions from descriptions ("incapacitated_by_injury" from a fall,
 * "bleeding" from a cut), and conditions surface in the state excerpt the
 * Warden narrates against — an invented one is a standing lie.
 */
let canonicalConditionsP: Promise<Set<string>> | undefined;
function canonicalConditions(): Promise<Set<string>> {
  return (canonicalConditionsP ??= conditions().then((cs) => new Set(cs.map((c) => c.id))));
}

/** A sanity cap: a runaway reply cannot flood the ledger. */
const MAX_CALLS = 12;

/** The structured-output contract for the extraction reply. */
const RESPONSE_FORMAT = {
  type: "json_schema",
  json_schema: {
    name: "bookkeeping",
    strict: false,
    schema: {
      type: "object",
      properties: {
        calls: {
          type: "array",
          items: {
            type: "object",
            properties: {
              tool: { type: "string", enum: ["update_entity"] },
              args: { type: "object" },
            },
            required: ["tool", "args"],
          },
        },
        scene: {
          type: "object",
          properties: {
            location: { type: "string" },
            timeOfDay: { type: "string" },
          },
        },
      },
    },
  },
} as const;

export interface BookkeeperCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface ScenePatch {
  location?: string | undefined;
  timeOfDay?: string | undefined;
}

export interface Extraction {
  calls: BookkeeperCall[];
  scene: ScenePatch;
}

/**
 * The totals the Warden's roll_dice produced this turn — the only numbers
 * that may authorize damage. Attack damage is applied by the attack tool
 * itself and never appears here, so re-applying combat damage is
 * structurally impossible.
 */
export function rolledTotals(toolLog: ToolCallRecord[]): number[] {
  const totals: number[] = [];
  for (const record of toolLog) {
    if (record.name !== "roll_dice") continue;
    try {
      const parsed = JSON.parse(record.result) as { total?: unknown };
      if (typeof parsed.total === "number") totals.push(parsed.total);
    } catch {
      // a malformed record cannot authorize anything
    }
  }
  return totals;
}

/**
 * Parse and shape-check the reply. Throws with a quotable message on a bad
 * shape (the caller retries once with the message appended); per-call
 * policy (allowed tools, damage authorization) is filtering, not parsing.
 */
export function parseExtraction(content: string): Extraction {
  const stripped = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    throw new Error(`not valid JSON (${(err as Error).message})`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("top level must be a JSON object");
  }
  const root = parsed as { calls?: unknown; scene?: unknown };
  const calls: BookkeeperCall[] = [];
  if (root.calls !== undefined) {
    if (!Array.isArray(root.calls)) throw new Error("'calls' must be an array");
    for (const raw of root.calls) {
      if (typeof raw !== "object" || raw === null) throw new Error("each call must be an object");
      const c = raw as { tool?: unknown; args?: unknown };
      if (typeof c.tool !== "string") throw new Error("each call needs a string 'tool'");
      if (typeof c.args !== "object" || c.args === null || Array.isArray(c.args)) {
        throw new Error("each call needs an object 'args'");
      }
      calls.push({ tool: c.tool, args: c.args as Record<string, unknown> });
    }
  }
  const scene: ScenePatch = {};
  if (root.scene !== undefined) {
    if (typeof root.scene !== "object" || root.scene === null) throw new Error("'scene' must be an object");
    const s = root.scene as { location?: unknown; timeOfDay?: unknown };
    for (const [k, v] of [["location", s.location], ["timeOfDay", s.timeOfDay]] as const) {
      if (typeof v !== "string") continue;
      // Flash models drift into identifier style ("daylight_seeping_through_
      // hatch"); the value is still meaningful, so underscores become spaces.
      const trimmed = v.trim().replace(/_+/g, " ").trim();
      if (trimmed && trimmed.toLowerCase() !== "unset") scene[k] = trimmed;
    }
  }
  return { calls, scene };
}

/**
 * Split a bundled update_entity call into atomic calls — one change kind
 * each. update_entity is deliberately all-or-nothing (a retried DM call
 * must not double-apply part of itself), but an extraction that bundles
 * authorized damage with an invalid sibling field would sink the damage
 * too — a real run did exactly that (hp_delta -6 + set_notes on the
 * character rolled the damage back). Atomic calls let validation reject
 * only the bad change. Damage goes first: it is the one that must land.
 */
function atomize(call: BookkeeperCall): BookkeeperCall[] {
  if (call.tool !== "update_entity") return [call];
  const name = call.args.name;
  if (typeof name !== "string" || !name.trim()) return [];
  const a = call.args as Record<string, unknown>;
  const single = (fields: Record<string, unknown>): BookkeeperCall => ({ tool: "update_entity", args: { name, ...fields } });
  const atomics: BookkeeperCall[] = [];
  if (a.hp_delta !== undefined) atomics.push(single({ hp_delta: a.hp_delta }));
  if (a.create !== undefined) atomics.push(single({ create: a.create }));
  if (a.add_items !== undefined) atomics.push(single({ add_items: a.add_items }));
  if (a.remove_items !== undefined) atomics.push(single({ remove_items: a.remove_items }));
  if (a.gold_delta !== undefined) atomics.push(single({ gold_delta: a.gold_delta }));
  if (a.add_conditions !== undefined) atomics.push(single({ add_conditions: a.add_conditions }));
  if (a.remove_conditions !== undefined) atomics.push(single({ remove_conditions: a.remove_conditions }));
  if (a.set_notes !== undefined) atomics.push(single({ set_notes: a.set_notes }));
  return atomics;
}

/**
 * Per-call policy: only the bookkeeper's own tools, atomized; damage (a
 * negative hp_delta) only in amounts this turn's roll_dice actually
 * produced; conditions only from the canonical SRD set. An off-policy call
 * is dropped, not retried — the state simply goes without that change,
 * and the next turn's state block reconciles the narration with the
 * record.
 */
export async function filterCalls(calls: BookkeeperCall[], toolLog: ToolCallRecord[]): Promise<BookkeeperCall[]> {
  const totals = rolledTotals(toolLog);
  const canonical = await canonicalConditions();
  const allowed: BookkeeperCall[] = [];
  for (const call of calls) {
    if (!(BOOKKEEPER_TOOLS as readonly string[]).includes(call.tool)) continue;
    for (const atomic of atomize(call)) {
      const hpDelta = atomic.args.hp_delta;
      if (typeof hpDelta === "number" && hpDelta < 0 && !totals.includes(Math.abs(hpDelta))) continue;
      const conds = atomic.args.add_conditions;
      if (Array.isArray(conds)) {
        const kept = conds.filter((c) => typeof c === "string" && canonical.has(c.trim().toLowerCase()));
        if (kept.length === 0) continue;
        atomic.args.add_conditions = kept;
      }
      if (allowed.length < MAX_CALLS) allowed.push(atomic);
    }
  }
  return allowed;
}

/** The extraction prompt: role, output contract, tool schemas, rules. */
function systemMessage(tools: Map<string, Tool>): ChatMessage {
  const specs = (BOOKKEEPER_TOOLS as readonly string[])
    .map((name) => tools.get(name)?.spec)
    .filter((s): s is Tool["spec"] => !!s)
    .map((s) => JSON.stringify({ name: s.name, description: s.description, parameters: s.parameters }))
    .join("\n");
  return {
    role: "system",
    content: `You are the bookkeeper of a D&D campaign. The Warden (another AI) narrates the game; you never narrate. After each turn you update the campaign's canonical state, and only that.

Reply with pure JSON (no prose, no code fences):
{"calls":[{"tool":"<name>","args":{...}}],"scene":{"location":"...","timeOfDay":"..."}}
Every key is optional; {} means nothing changed.

Tools you may call:
${specs}

Rules — absolute:
- The state block is authoritative. Never contradict it; when in doubt, emit {}.
- Record only what THIS turn established: an NPC's disposition or what they learned (set_notes), and new named beings (create).
- Items or gold only when the narration says the character gained, was given, took, or spent them — seeing or finding something is not taking it. Injuries, wounds, and body states are never items: "a torn palm" is damage narration, not loot.
- add_conditions: only these — blinded, charmed, deafened, frightened, grappled, incapacitated, invisible, paralyzed, petrified, poisoned, prone, restrained, stunned, unconscious — and only when the narration explicitly names one. Never infer a condition: darkness is not "blinded", a hard fall is not "incapacitated".
- Never record durable campaign facts, story beats, promises, or secrets — the Warden files those itself; you only track state.
- hp_delta: damage (negative) is allowed ONLY when its absolute value equals a total in this turn's tool log that roll_dice produced — the Warden narrated that exact number. Healing (positive) needs no roll. The attack tool already applied combat damage; never re-apply it.
- Never invent names, numbers, or events. If the narration is ambiguous, emit {}.
- scene: set location or timeOfDay only when the narration clearly moved the story there. In-world prose phrases with spaces — "the Old Mill", "dusk" — never snake_case or identifier-style text.`,
  };
}

/** The turn as the bookkeeper sees it: authoritative state, then what happened. */
function turnMessage(ctx: TurnContext): ChatMessage {
  const log = ctx.toolLog.map((r) => `- ${r.name} ${r.args} → ${r.result}`).join("\n") || "- (none)";
  return {
    role: "user",
    content: `Current state (authoritative):
${stateExcerpt(ctx.state) || "(empty)"}

This turn:
Player: ${ctx.input}
Tool results the Warden produced:
${log}

The Warden's narration:
${ctx.narration}

Update the state for what this turn established.`,
  };
}

/** One extraction: structured call, prompt-only fallback, one retry on bad shape. */
async function extract(llm: Llm, tools: Map<string, Tool>, ctx: TurnContext): Promise<Extraction | null> {
  let messages: ChatMessage[] = [systemMessage(tools), turnMessage(ctx)];
  for (let attempt = 0; attempt < 2; attempt++) {
    let reply: LlmReply;
    try {
      reply = await llm.chat(messages, [], { responseFormat: RESPONSE_FORMAT });
    } catch (err) {
      if (/response_format/i.test(String((err as Error).message))) {
        // This provider does not implement structured output; prompt-only JSON.
        reply = await llm.chat(messages, []);
      } else {
        return null; // network/timeout: skip this turn's bookkeeping
      }
    }
    try {
      return parseExtraction(reply.content ?? "");
    } catch (err) {
      messages = [
        ...messages,
        { role: "assistant", content: reply.content },
        {
          role: "user",
          content: `(That reply was invalid: ${(err as Error).message}. Reply again with pure JSON only — {"calls":[...],"scene":{...}} — or {} when nothing changed.)`,
        },
      ];
    }
  }
  return null;
}

/**
 * The bookkeeper middleware. Factory takes the cheap LLM and the full tool
 * catalog — the same Map the loop dispatches against, so every guard
 * (entity existence, HP clamping, statblock validation) stays load-bearing.
 */
export function bookkeeper(llm: Llm, tools: Map<string, Tool>): TurnMiddleware {
  return {
    name: "bookkeeper",
    async finalize(ctx) {
      if (!ctx.splitBookkeeping) return;
      try {
        const allowed = new Map(
          [...tools.entries()].filter(([name]) => (BOOKKEEPER_TOOLS as readonly string[]).includes(name)),
        );
        if (allowed.size === 0) return;
        const extraction = await extract(llm, tools, ctx);
        if (!extraction) return;

        const calls = await filterCalls(extraction.calls, ctx.toolLog);
        const toolCtx: ToolContext = { state: ctx.state, events: ctx.events };
        for (const call of calls) {
          const args = JSON.stringify(call.args);
          const dispatched = await dispatchTool(tools, { name: call.tool, args }, toolCtx, allowed);
          const record: ToolCallRecord = {
            name: call.tool,
            args,
            result: JSON.stringify(dispatched.json),
            by: "bookkeeper",
          };
          ctx.toolLog.push(record);
          ctx.events?.emit("tool:result", {
            name: record.name,
            args: record.args,
            result: record.result,
            by: "bookkeeper",
          });
        }
        if (extraction.scene.location) ctx.state.scene.location = extraction.scene.location;
        if (extraction.scene.timeOfDay) ctx.state.scene.timeOfDay = extraction.scene.timeOfDay;
      } catch (err) {
        if (process.env.WARDEN_DEBUG) {
          console.error(`bookkeeper: skipped this turn — ${(err as Error).message}`);
        }
      }
    },
  };
}
