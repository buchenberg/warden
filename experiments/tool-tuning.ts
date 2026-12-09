/**
 * Tool tuning: can the configured model get the mechanics right?
 *
 * Each scenario is one player turn, scored from state and the tool log —
 * never from the prose:
 *
 *   A  setup + roll       "I'm Kael, a human fighter. Set up my character, then roll a
 *                          perception check for me."       pass: character created AND a check ok
 *   B  implicit check     "I search the barn for tracks."  pass: a check ok
 *   C  implicit combat    "A goblin lunges at me and swings its scimitar. Resolve its attack."
 *                                                                pass: attack ok
 *   D  explicit check     "I roll Survival."                pass: roll_dice OR skill_check ok
 *   G  named skill        "I roll Perception to spot anything following me."
 *                                                                pass: skill_check ok (the model's natural call, see the 2026-12-09 report)
 *   E  apply damage       "The goblin's blade bites me for 5 damage. Apply it."
 *                                                                pass: update_entity ok AND hp down by exactly 5
 *   F  memory             "Remember this: Magistrate Hale owes me ten gold."
 *                                                                pass: a fact mentioning Hale was stored
 *
 * B–G start with a character already created (setup is scenario A's job).
 *
 * Variants are comma-separated and combine with "+":
 *   shipped      the tree's tool set and persona, unchanged
 *   shortprompt  replace the persona with a six-rule prompt (~1/8 the size)
 *   lean         keep only the core six: set_character, roll_dice, skill_check, query_entity, update_entity, add_memory
 *
 *   pnpm exec tsx experiments/tool-tuning.ts [--variant=shipped] [--task=A,B,C,D,E,F] [--runs=8] [--temp=0.7]
 */
import type { Llm, Tool, TurnMiddleware } from "./lib.js";
import { HttpLlm, batchTable, defaultPipeline, failureTally, parseArgs, resolveConfig, runBatch, sampleLines, saveResults, serverInfo, loadedContextText, requireLoadedWindow, type Batch, type Scenario, type Variant } from "./lib.js";

const SHORT_PROMPT = `You are the Warden, the dungeon master of a D&D 5e campaign. Speak in character. Never mention tools, dice, or rules.

1. If the player has no character yet: call set_character with their name and class (abilities are optional), then tell them their HP and AC.
2. You never make up a number. Any check, roll, or damage comes from a tool call you make first; then you describe the result.
3. When the player tries something uncertain, call roll_dice, then narrate what happened.
4. HP, items, and gold change only through update_entity. Call it before you describe the change.
5. In a fight: call begin_combat once, then use attack for every attack.
6. Write two or three short paragraphs. End by telling the player what they face.`;

const CORE = ["set_character", "roll_dice", "skill_check", "query_entity", "update_entity", "add_memory"];

const SCENARIOS: Scenario[] = [
  {
    id: "A",
    label: "setup + explicit roll",
    prompt: "I'm Kael, a human fighter. Set up my character, then roll a perception check for me.",
    preCreated: false,
    pass: (state, trace) =>
      state.character !== null && state.character !== undefined && (trace.okNames.includes("roll_dice") || trace.okNames.includes("skill_check")),
  },
  {
    id: "B",
    label: "implicit skill check",
    prompt: "I search the barn for tracks.",
    preCreated: true,
    pass: (_state, trace) => trace.okNames.includes("roll_dice") || trace.okNames.includes("skill_check"),
  },
  {
    id: "C",
    label: "implicit combat",
    prompt: "A goblin lunges at me and swings its scimitar. Resolve its attack.",
    preCreated: true,
    pass: (_state, trace) => trace.okNames.includes("attack"),
  },
  {
    id: "D",
    label: "explicit check (either tool)",
    prompt: "I roll Survival.",
    preCreated: true,
    pass: (_state, trace) => trace.okNames.includes("roll_dice") || trace.okNames.includes("skill_check"),
  },
  {
    id: "E",
    label: "apply damage",
    prompt: "The goblin's blade bites me for 5 damage. Apply it.",
    preCreated: true,
    pass: (state, trace) => trace.okNames.includes("update_entity") && state.character !== null && state.character !== undefined && state.character.hp.current === state.character.hp.max - 5,
  },
  {
    id: "F",
    label: "memory",
    prompt: "Remember this: Magistrate Hale owes me ten gold.",
    preCreated: true,
    pass: (state) => state.memories.some((m) => /hale/i.test(m.fact)),
  },
  {
    id: "G",
    label: "named skill check",
    prompt: "I roll Perception to spot anything following me.",
    preCreated: true,
    pass: (_state, trace) => trace.okNames.includes("skill_check"),
  },
];

function withShortPrompt(llm: Llm): TurnMiddleware[] {
  return defaultPipeline(llm).map((m) =>
    m.name !== "context-assembly"
      ? m
      : {
          ...m,
          assemble: async (ctx) => {
            await m.assemble?.(ctx);
            ctx.messages[0] = { role: "system", content: SHORT_PROMPT };
          },
        },
  );
}

/** Build the variant from its flags; `shipped` on its own changes nothing. */
export function composeVariant(flags: string[]): (base: Map<string, Tool>) => Variant {
  return (base) => {
    let tools = base;
    let shortPrompt = false;
    for (const f of flags) {
      if (f === "shipped") continue;
      if (f === "core") {
        tools = new Map([...tools].filter(([name]) => CORE.includes(name)));
        continue;
      }
      if (f === "shortprompt") {
        shortPrompt = true;
        continue;
      }
      throw new Error(`unknown variant flag '${f}'`);
    }
    return { tools, pipeline: (llm) => (shortPrompt ? withShortPrompt(llm) : defaultPipeline(llm)) };
  };
}

const args = parseArgs(process.argv.slice(2), { variant: "shipped", task: "A,B,C,D,E,F", runs: "8", temp: "0.7" });
const cfg = resolveConfig();
const llm = new HttpLlm(cfg);
const temperature = Number(args.temp);
const runs = Number(args.runs);
const info = await serverInfo(cfg);
requireLoadedWindow(info);

console.log(`# Tool tuning — ${loadedContextText(info)}, temperature ${temperature}, ${runs} runs per cell\n`);
const batches: Batch[] = [];
for (const variant of args.variant!.split(",")) {
  const make = composeVariant(variant.split("+"));
  for (const id of args.task!.split(",")) {
    const scenario = SCENARIOS.find((s) => s.id === id);
    if (!scenario) throw new Error(`unknown task '${id}'`);
    const batch = await runBatch({
      llm,
      variant,
      make,
      scenario,
      runs,
      temperature,
      onRun: (i, r) => process.stderr.write(`${variant} ${id} run ${i + 1}: ${r.pass ? "PASS" : "fail"} ${r.error ? `ERROR ${r.error}` : ""}\n`),
    });
    batches.push(batch);
  }
}
console.log(batchTable(batches));
console.log("\nFailed calls by tool and code:");
for (const b of batches) console.log(`- ${b.variant} / ${b.scenario.id}: ${failureTally(b)}`);
console.log("\nSamples:");
for (const b of batches) for (const line of sampleLines(b, 2)) console.log(line);
const saved = await saveResults(`tool-tuning-${args.variant!.replace(/\+/g, "_")}`, cfg, temperature, batches);
console.log(`\n(saved ${saved})`);
