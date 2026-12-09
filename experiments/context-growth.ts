/**
 * Context growth: how the prompt grows over a long session and where it
 * settles. Runs one scripted session (exploration, talk, shopping, combat,
 * memory — see SCRIPT) through the real agent loop and records, per turn,
 * every chat completion's prompt size as the server reported it, the
 * transcript length, the rolling summary's size and coverage, and the fact
 * count. The model calls here include the summarizer's extra call whenever
 * the rolling summary regenerates.
 *
 *   pnpm exec tsx experiments/context-growth.ts [--turns=40] [--temp=0.7]
 */
import type { Tool } from "../src/tools/index.js";
import { EventBus } from "../src/events/bus.js";
import type { CampaignState, Entity } from "../src/store/state.js";
import {
  HttpLlm,
  buildTools,
  budgetMarkdown,
  defaultPipeline,
  installCapture,
  loadedContextText,
  mean,
  newState,
  parseArgs,
  resolveConfig,
  runTurn,
  saveResults,
  serverInfo, requireLoadedWindow,
  STANDARD_ARRAY,
  sum,
  traceOf,
  traceText,
  measureBudget,
} from "./lib.js";

/** One session: a bounty on the Hollow Bounty, told in forty player turns. */
const SCRIPT = [
  "I look around Ford's Crossing.",
  "I ask the magistrate's clerk about the bounty.",
  "I buy a torch and twenty feet of rope.",
  "I head out onto the moors at dusk.",
  "I roll Perception to spot anything following me.",
  "I search the reeds for goblin sign.",
  "I listen at the drowned alders.",
  "I follow the trail north.",
  "I draw my sword and creep toward the camp.",
  "I call out to the goblin warden, Kess.",
  "I offer her coin to betray Maddock.",
  "A goblin sentry spots me and fires an arrow at me. Resolve its attack.",
  "I attack the goblin sentry with my longsword.",
  "I attack again.",
  "I attack once more.",
  "The last goblin's blade bites me for 4 damage. Apply it.",
  "I drink a potion of healing.",
  "I search the camp for the salt-caravan men.",
  "I examine the barrow entrance.",
  "I roll Investigation on the barrow door.",
  "I wade into the flooded barrow.",
  "Remember this: Kess told me the barrow floods at high tide.",
  "I light my torch and press on.",
  "I listen at the inner door.",
  "I confront Hollow Maddock.",
  "Maddock swings his axe at me. Resolve it.",
  "I attack Maddock with my longsword.",
  "I attack Maddock again.",
  "I bind his wounds and haul him back to the magistrate.",
  "I ask the magistrate for my pay.",
  "I tell the magistrate what Kess told me.",
  "I buy a room at the inn and rest.",
  "I roll Survival to see how the weather will turn.",
  "I set out for the salt caravan's last camp.",
  "I search the camp for tracks.",
  "I follow the tracks east.",
  "I call out: is anyone there?",
  "I offer food to the starving refugee.",
  "I roll Insight to judge her story.",
  "Remember this: the refugee, Silla, is lying about the salt caravan.",
];

function register(state: CampaignState, id: string, name: string, kind: Entity["kind"], description: string, statblock?: string): void {
  state.entities[id] = { id, name, kind, description, statblock, notes: {} };
}

interface Row {
  turn: number;
  input: string;
  calls: number;
  promptTokens: number[];
  completionTokens: number;
  /** Prompt tokens of the loop's own rounds only (the summarizer's call excluded). */
  loopPromptTokens: number[];
  summaryCalls: number;
  tools: string;
  toolOk: number;
  transcript: number;
  summaryChars: number;
  summaryUpTo: number;
  facts: number;
  ms: number;
  error: string | null;
}

const args = parseArgs(process.argv.slice(2), { turns: String(SCRIPT.length), temp: "0.7" });
const temperature = Number(args.temp);
const turns = Math.min(Number(args.turns), SCRIPT.length);
const cfg = resolveConfig();
const llm = new HttpLlm(cfg);
const info = await serverInfo(cfg);
requireLoadedWindow(info);
const tools: Map<string, Tool> = buildTools();

const state = newState("context-growth");
await tools.get("set_character")!.run({ name: "Kael", class: "fighter", abilities: STANDARD_ARRAY }, { state });
register(state, "goblin-sentry", "goblin sentry", "creature", "a wiry sentry on the ridge", "goblin");
register(state, "kess", "Kess", "npc", "goblin warden of the camp, open to bribery", "goblin");
register(state, "hollow-maddock", "Hollow Maddock", "npc", "leader of the Hollow Bounty", "bandit");
register(state, "magistrate-hale", "Magistrate Hale", "npc", "wants results, pays on delivery");
register(state, "silla", "Silla", "npc", "a starving refugee with a story");
register(state, "fords-crossing", "Ford's Crossing", "place", "a rain-soaked village");

const capture = installCapture(temperature);
const rows: Row[] = [];
for (let i = 0; i < turns; i++) {
  const input = SCRIPT[i]!;
  capture.drain();
  const started = Date.now();
  let row: Row;
  try {
    const out = await runTurn(llm, tools, { state, events: new EventBus() }, input, defaultPipeline(llm));
    const usage = capture.drain();
    const trace = traceOf(out, tools);
    row = {
      turn: i + 1,
      input,
      calls: usage.length,
      promptTokens: usage.map((u) => u.prompt_tokens),
      completionTokens: sum(usage.map((u) => u.completion_tokens)),
      loopPromptTokens: usage.filter((u) => u.withTools).map((u) => u.prompt_tokens),
      summaryCalls: usage.filter((u) => !u.withTools).length,
      tools: traceText(trace),
      toolOk: trace.ok,
      transcript: state.transcript.length,
      summaryChars: state.summary.length,
      summaryUpTo: state.summaryUpTo,
      facts: state.memories.length,
      ms: Date.now() - started,
      error: null,
    };
  } catch (err) {
    row = {
      turn: i + 1,
      input,
      calls: 0,
      promptTokens: [],
      completionTokens: 0,
      loopPromptTokens: [],
      summaryCalls: 0,
      tools: "",
      toolOk: 0,
      transcript: state.transcript.length,
      summaryChars: state.summary.length,
      summaryUpTo: state.summaryUpTo,
      facts: state.memories.length,
      ms: Date.now() - started,
      error: String((err as Error).message).slice(0, 120),
    };
  }
  rows.push(row);
  process.stderr.write(`turn ${row.turn}: ${row.calls} calls, prompt ${row.promptTokens.join("/") || "-"} tok, ${row.tools}\n`);
}

const budget = await measureBudget(cfg, tools);
const firstPrompt = rows[0]?.promptTokens[0] ?? 0;
const lastRow = rows[rows.length - 1]!;
const finalPrompt = lastRow.promptTokens[0] ?? 0;
const peak = Math.max(...rows.flatMap((r) => r.promptTokens), 0);
// Within-turn growth counts only the loop's own rounds; the summarizer's
// small request would otherwise register as a spurious drop and inflate it.
const inTurnPeak = Math.max(
  ...rows.map((r) => (r.loopPromptTokens.length ? Math.max(...r.loopPromptTokens) - Math.min(...r.loopPromptTokens) : 0)),
  0,
);
const verbatim = rows.filter((r) => r.summaryChars === 0);
const growthWhileVerbatim = verbatim.length > 1 ? Math.round((mean(verbatim.slice(-3).map((r) => r.promptTokens[0] ?? 0)) - mean(verbatim.slice(0, 3).map((r) => r.promptTokens[0] ?? 0))) / (verbatim.length - 3)) : 0;
const summaryEvents = rows.filter((r, i) => i > 0 && r.summaryUpTo !== rows[i - 1]!.summaryUpTo).map((r) => `turn ${r.turn} (covers to ${r.summaryUpTo})`);
const narrationPerTurn = Math.round(mean(rows.map((r) => r.completionTokens)));const toolTurns = rows.filter((r) => r.toolOk > 0).length;
const errored = rows.filter((r) => r.error !== null).length;

console.log(`# Context growth — ${loadedContextText(info)}, temperature ${temperature}, ${turns} turns, one character and six tracked entities\n`);
console.log("| Turn | Player input | Calls | Prompt tokens per call | Tools | Transcript | Summary (chars, covers to) | Facts | ms |");
console.log("|---|---|---|---|---|---|---|---|---|");
for (const r of rows) {
  const toolsCell = r.error ? `ERROR ${r.error}` : r.tools.replace(/\|/g, "\\|");
  console.log(`| ${r.turn} | ${r.input} | ${r.calls} | ${r.promptTokens.join(" → ") || "—"} | ${toolsCell} | ${r.transcript} | ${r.summaryChars}, to ${r.summaryUpTo} | ${r.facts} | ${r.ms} |`);
}
console.log(`
- First prompt: **${firstPrompt} tokens**. Final prompt: **${finalPrompt} tokens**. Peak over the session: **${peak} tokens** (loaded window ${String(info.loadedContextLength ?? "?")}).
- Growth while the transcript was still verbatim (before the first summary): about **${growthWhileVerbatim} tokens per turn**.
- Rolling summary regenerated at: ${summaryEvents.join(", ") || "never"}. Final summary ${lastRow.summaryChars} chars covering turns 1–${lastRow.summaryUpTo}; facts stored: ${lastRow.facts}.
- Largest within-turn growth (busiest tool loop): **${inTurnPeak} tokens** across the rounds of one turn.
- Mean completion tokens per turn (incl. the summarizer's calls): ${narrationPerTurn}. Turns with at least one successful tool call: ${toolTurns}/${turns}. Turn errors: ${errored}.
Projection (steady state = fixed cost + 8 verbatim turns + a ~330-token summary + a few facts; before within-turn tool traffic), with the fixed cost measured now at ${budget.fixedTokens} tokens:
${[60, 120, 250, 400].map((perTurn) => `- a model writing ~${perTurn} tokens per turn (narration + the player's input): ≈ **${budget.fixedTokens + 8 * perTurn + 330 + 60} tokens**`).join("\n")}

## Prompt budget (measured at the end of the session)

${budgetMarkdown(budget, loadedContextText(info))}
`);
const saved = await saveResults("context-growth", cfg, temperature, { rows, budget });
console.log(`\n(saved ${saved})`);
