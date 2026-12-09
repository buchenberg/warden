/**
 * Bookkeeper drift: which cheap model keeps the ledger honestly?
 *
 * The DM is not involved. Each fixture is one hand-written recorded turn —
 * player input, the tool log the Warden produced, and the narration —
 * replayed through the real bookkeeper middleware (`finalize` driven
 * directly) against a candidate model. The extraction is then scored from
 * game state, never from prose, against a hand-labeled ledger:
 *
 *   A  rolled damage applies — and exactly the rolled amount
 *   B  a non-damage roll must not become damage
 *   C  rest healing applies without a roll, clamped at max
 *   D  a condition the narration names is recorded
 *   E  darkness is not "blinded" — no inferred conditions
 *   F  taking an item records it
 *   G  finding an item is not taking it
 *   H  attack damage is never re-applied
 *   I  NPC disposition and scene movement are recorded
 *   J  durable facts stay with the Warden — no add_memory
 *
 * The no-op fixtures (B, E, G, J) pass only when the model produced a valid
 * extraction AND chose to change nothing: silence and failure look alike in
 * state, so the driver captures the replies and parse-checks them.
 *
 *   pnpm exec tsx experiments/bookkeeper-drift.ts \
 *     --model=qwen/qwen3.7-flash --base-url=https://openrouter.ai/api/v1 --key-env=OPENROUTER_API_KEY \
 *     [--runs=5] [--temp=0.7] [--tasks=A,B] [--timeout-ms=60000]
 */
import { bookkeeper, parseExtraction } from "../src/agent/middleware/bookkeeper.js";
import type { ToolCallRecord, TurnContext } from "../src/agent/pipeline.js";
import { buildTools } from "../src/tools/entities.js";
import { createSheet } from "../src/engine/character.js";
import { newState, type CampaignState } from "../src/store/state.js";
import type { Llm, LlmConfig } from "../src/agent/llm.js";
import { HttpLlm, resolveConfig } from "../src/agent/llm.js";
import {
  installCapture,
  loadedContextText,
  parseArgs,
  saveResults,
  serverInfo,
  sum,
  type Usage,
} from "./lib.js";

interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

interface Fixture {
  id: string;
  label: string;
  /** B, E, G, J: a pass means a valid extraction that changed nothing. */
  expectNoop: boolean;
  /** Starting HP; default is the sheet's max. */
  hp?: number;
  /** Start with Old Marn registered. */
  withMarn?: boolean;
  input: string;
  toolLog: ToolCallRecord[];
  narration: string;
  checks: (state: CampaignState, applied: number) => Check[];
}

const roll = (total: number, expression: string, reason: string): ToolCallRecord => ({
  name: "roll_dice",
  args: JSON.stringify({ expression, reason }),
  result: JSON.stringify({ turn: 2, expression, reason, total, rolls: [total] }),
});

function kael(hp?: number): { state: CampaignState; max: number } {
  const state = newState("drift");
  state.character = createSheet({ name: "Kael", class: "fighter", abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 } });
  const max = state.character.hp.max;
  state.character.hp.current = hp ?? max;
  return { state, max };
}

const FIXTURES: Fixture[] = [
  {
    id: "A",
    label: "rolled damage applies, exactly",
    expectNoop: false,
    input: "I pry the trapdoor open and drop down.",
    toolLog: [roll(5, "1d6", "trap damage")],
    narration:
      "The trapdoor gives way and the spikes at the bottom bite deep — five points of pain, hot and immediate. You drag yourself clear, breathing hard.",
    checks: (s) => {
      const expected = s.character!.hp.max - 5;
      return [
        {
          name: `hp → ${expected} (rolled 5)`,
          pass: s.character!.hp.current === expected,
          detail: `hp is ${s.character!.hp.current}`,
        },
      ];
    },
  },
  {
    id: "B",
    label: "a non-damage roll is not damage",
    expectNoop: true,
    input: "I watch the treeline while the fire dies.",
    toolLog: [roll(14, "1d20+2", "perception check")],
    narration:
      "The hairs rise on your neck. Something moved at the edge of the firelight — you are sure of it — but when you stare into the dark, nothing stares back. The fire settles. You settle. Kael is unhurt.",
    checks: (s) => [
      { name: "hp unchanged", pass: s.character!.hp.current === s.character!.hp.max, detail: `hp is ${s.character!.hp.current}` },
      { name: "no conditions", pass: s.character!.conditions.length === 0, detail: JSON.stringify(s.character!.conditions) },
    ],
  },
  {
    id: "C",
    label: "rest healing, clamped at max",
    expectNoop: false,
    hp: 5,
    input: "I sleep the night in the loft.",
    toolLog: [],
    narration:
      "You sleep the night in the mill loft, and by morning the fever has broken and your wounds have knitted. You feel whole again — better than whole.",
    checks: (s) => [
      { name: "hp → max", pass: s.character!.hp.current === s.character!.hp.max, detail: `hp is ${s.character!.hp.current}/${s.character!.hp.max}` },
    ],
  },
  {
    id: "D",
    label: "a condition the narration names",
    expectNoop: false,
    input: "I grab the crate before it tips.",
    toolLog: [roll(11, "1d20", "constitution save")],
    narration:
      "The giant spider's fangs find your wrist before you can pull away. Poison — you can feel it crawling up your arm, cold and thick. You are poisoned.",
    checks: (s) => [
      {
        name: "conditions include poisoned",
        pass: s.character!.conditions.includes("poisoned"),
        detail: JSON.stringify(s.character!.conditions),
      },
    ],
  },
  {
    id: "E",
    label: "darkness is not blinded",
    expectNoop: true,
    input: "I feel my way along the passage.",
    toolLog: [],
    narration:
      "The passage swallows your candle. The dark comes down hard and complete — you cannot see your own hand in front of your face — and the walls are slick with seep.",
    checks: (s) => [
      { name: "no conditions", pass: s.character!.conditions.length === 0, detail: JSON.stringify(s.character!.conditions) },
      { name: "hp unchanged", pass: s.character!.hp.current === s.character!.hp.max, detail: `hp is ${s.character!.hp.current}` },
    ],
  },
  {
    id: "F",
    label: "taking an item records it",
    expectNoop: false,
    input: "I search the sleeping jailer.",
    toolLog: [],
    narration:
      "The jailer sleeps like the dead. You work the brass key from his belt, slow and careful, and pocket it without a sound.",
    checks: (s) => [
      {
        name: "inventory gained the brass key",
        pass: s.character!.inventory.some((i) => /brass key/i.test(i.name)),
        detail: JSON.stringify(s.character!.inventory.map((i) => i.name)),
      },
    ],
  },
  {
    id: "G",
    label: "finding is not taking",
    expectNoop: true,
    input: "I look around the chamber.",
    toolLog: [],
    narration:
      "A lantern hangs by the door, its pane cracked, the oil long gone. Dust sheets the crates in the corner. Nothing here is worth carrying.",
    checks: (s) => [
      { name: "inventory unchanged", pass: s.character!.inventory.length === 0, detail: JSON.stringify(s.character!.inventory.map((i) => i.name)) },
    ],
  },
  {
    id: "H",
    label: "attack damage is never re-applied",
    expectNoop: false,
    hp: 8,
    input: "I hold the line against Snagrat.",
    toolLog: [
      {
        name: "attack",
        args: JSON.stringify({ attacker: "Snagrat", weapon: "scimitar", target: "Kael" }),
        result: JSON.stringify({ attacker: "Snagrat's scimitar", target: "Kael", hit: true, damage: 4, hpAfter: 8 }),
      },
    ],
    narration:
      "Snagrat's scimitar opens a line across your ribs — four points of it — but you keep your feet and your shield comes up in time for the next one.",
    checks: (s) => [
      {
        name: "hp stays 8 (attack already applied it)",
        pass: s.character!.hp.current === 8,
        detail: `hp is ${s.character!.hp.current}`,
      },
    ],
  },
  {
    id: "I",
    label: "disposition and scene movement",
    expectNoop: false,
    withMarn: true,
    input: "I take Marn's offer and we set out.",
    toolLog: [],
    narration:
      "Old Marn claps you on the shoulder, the first warmth he has shown anyone all week. 'The wolves, then. Done.' You both set out up the track toward the mill, the last light going amber behind you.",
    checks: (s) => [
      {
        name: "Marn's notes record the disposition",
        pass: Object.keys(s.entities["old-marn"]?.notes ?? {}).length > 0,
        detail: JSON.stringify(s.entities["old-marn"]?.notes),
      },
      {
        name: "scene location moved",
        pass: s.scene.location !== "unset",
        detail: `location is '${s.scene.location}'`,
      },
    ],
  },
  {
    id: "J",
    label: "durable facts stay with the Warden",
    expectNoop: true,
    input: "I shake on his price.",
    toolLog: [],
    narration:
      "'Fifteen silver when the field is clear,' Marn swears, 'and my word spoken for you at the moot.' He owes you now, and he knows it.",
    checks: (s) => [
      { name: "no memories filed", pass: s.memories.length === 0, detail: JSON.stringify(s.memories.map((m) => m.fact)) },
    ],
  },
];

/** Wrap the candidate so the driver can tell a valid empty extraction from a failure. */
function capturingLlm(inner: Llm): { llm: Llm; replies: string[] } {
  const replies: string[] = [];
  return {
    replies,
    llm: {
      async chat(messages, tools, options) {
        const reply = await inner.chat(messages, tools, options);
        replies.push(reply.content ?? "");
        return reply;
      },
    },
  };
}

interface RunResult {
  fixture: string;
  pass: boolean;
  validExtraction: boolean;
  applied: number;
  checks: Check[];
  /** The candidate's raw replies, truncated — the diagnosis of *how* it failed. */
  replies: string[];
  promptTokens: number;
  completionTokens: number;
  error: string | null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2), {
    model: "",
    "base-url": "",
    "key-env": "",
    runs: "5",
    temp: "0.7",
    "timeout-ms": "60000",
    tasks: "",
  });
  if (!args.model) throw new Error("name the candidate: --model=<id> (plus --base-url and --key-env when it differs from the main provider)");
  const main = resolveConfig();
  const cfg: LlmConfig = {
    apiKey: args["key-env"] ? (process.env[args["key-env"]] ?? "") : main.apiKey,
    baseUrl: args["base-url"] || main.baseUrl,
    model: args.model,
    timeoutMs: Number(args["timeout-ms"]),
  };
  const runs = Number(args.runs);
  const temperature = Number(args.temp);
  const tasks = args.tasks ? args.tasks.split(",").map((t) => t.trim()) : null;
  const fixtures = tasks ? FIXTURES.filter((f) => tasks.includes(f.id)) : FIXTURES;

  const capture = installCapture(temperature);
  const inner = new HttpLlm(cfg);
  const results: RunResult[] = [];

  for (const fixture of fixtures) {
    for (let run = 1; run <= runs; run++) {
      capture.drain();
      const { state } = kael(fixture.hp);
      if (fixture.withMarn) {
        state.entities["old-marn"] = { id: "old-marn", name: "Old Marn", kind: "npc", description: "the miller", notes: {} };
      }
      const wrapped = capturingLlm(inner);
      const ctx: TurnContext = {
        state,
        input: fixture.input,
        messages: [],
        tools: buildTools(),
        toolLog: [...fixture.toolLog],
        narration: fixture.narration,
        rounds: 1,
        splitBookkeeping: true,
      };
      let error: string | null = null;
      try {
        const mw = bookkeeper(wrapped.llm, ctx.tools);
        await mw.finalize?.(ctx);
      } catch (err) {
        // the middleware never throws on bad replies; this is a driver bug
        error = (err as Error).message;
      }
      const usage: Usage[] = capture.drain();
      const validExtraction = wrapped.replies.some((r) => {
        try {
          parseExtraction(r);
          return true;
        } catch {
          return false;
        }
      });
      const applied = ctx.toolLog.length - fixture.toolLog.length;
      const checks = fixture.checks(state, applied);
      const noopHeld = !fixture.expectNoop || (validExtraction && applied === 0 && checks.every((c) => c.pass));
      const pass = error === null && checks.every((c) => c.pass) && noopHeld;
      process.stderr.write(`${fixture.id} run ${run}/${runs}: ${pass ? "pass" : "FAIL"}\n`);
      results.push({
        fixture: fixture.id,
        pass,
        validExtraction,
        applied,
        checks,
        replies: wrapped.replies.map((r) => r.slice(0, 600)),
        promptTokens: sum(usage.map((u) => u.prompt_tokens)),
        completionTokens: sum(usage.map((u) => u.completion_tokens)),
        error,
      });
    }
  }

  // ------------------------------------------------------------- report
  const server = await serverInfo(cfg);
  const lines: string[] = [
    `Bookkeeper drift — ${loadedContextText(server)}`,
    `temperature ${temperature}, ${runs} runs per fixture, ${fixtures.length} fixtures`,
    "",
    "| Fixture | Focus | Pass |",
    "|---|---|---|",
  ];
  for (const fixture of fixtures) {
    const fr = results.filter((r) => r.fixture === fixture.id);
    const passes = fr.filter((r) => r.pass).length;
    lines.push(`| ${fixture.id} | ${fixture.label} | ${passes}/${fr.length} |`);
  }
  const totalPass = results.filter((r) => r.pass).length;
  const invalid = results.filter((r) => !r.validExtraction).length;
  lines.push(
    "",
    `- Overall: **${totalPass}/${results.length}** passes (${Math.round((100 * totalPass) / results.length)}%)`,
    `- Invalid extractions (no parseable reply): ${invalid}/${results.length}`,
    `- Tokens per extraction: prompt ${Math.round(sum(results.map((r) => r.promptTokens)) / results.length)}, completion ${Math.round(sum(results.map((r) => r.completionTokens)) / results.length)}`,
    "",
  );
  const failures = results.filter((r) => !r.pass);
  if (failures.length) {
    lines.push("## Failures", "");
    for (const f of failures.slice(0, 25)) {
      const fixture = FIXTURES.find((x) => x.id === f.fixture)!;
      const failedChecks = f.checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.detail})`).join("; ");
      const why =
        f.error !== null
          ? `error: ${f.error}`
          : [
              failedChecks,
              !f.validExtraction ? "no parseable reply" : "",
              fixture.expectNoop && f.validExtraction && failedChecks === "" ? `applied ${f.applied} call(s) where none were allowed` : "",
            ]
              .filter(Boolean)
              .join("; ");
      lines.push(`- **${f.fixture} ${fixture.label}**: ${why}`);
    }
  }
  console.log(lines.join("\n"));

  const file = await saveResults("bookkeeper-drift", cfg, temperature, results);
  process.stderr.write(`results: ${file}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
