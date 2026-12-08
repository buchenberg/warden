/**
 * The Warden REPL: play a session from the terminal. Milestone-1 surface —
 * the Ink TUI replaces this in milestone 5.
 *
 * Line input is queue-based rather than readline question(): with piped
 * stdin, lines arrive while a turn is still running and question() would
 * drop them.
 */
import readline from "node:readline";
import { buildTools } from "./tools/entities.js";
import { newState } from "./store/state.js";
import { resolveStore, type CampaignStore } from "./store/campaign-store.js";
import { CampaignNotFoundError } from "./store/errors.js";
import { nextCampaignName, pickCampaign } from "./cli/campaign-picker.js";
import type { EventBus } from "./events/bus.js";
import { defaultPipeline } from "./agent/middleware/index.js";
import { runTurn } from "./agent/loop.js";
import { HttpLlm, MockLlm, resolveConfig, type Llm } from "./agent/llm.js";
import { mechanic, paint, prompt, system, warden } from "./cli/colors.js";

const HELP = `commands:
  /save          save the campaign
  /load <name>   load a campaign
  /facts         list durable memories
  /summary       show the rolling summary
  /quit          save and exit
anything else is said to the Warden.`;

function printStatus(state: ReturnType<typeof newState>): void {
  const c = state.character;
  if (!c) return;
  const parts = [
    `${c.name} (${c.class} ${c.level})`,
    `HP ${c.hp.current}/${c.hp.max}`,
    `AC ${c.ac}`,
    `${c.gold} gp`,
  ];
  if (c.inventory.length) parts.push(c.inventory.map((i) => `${i.qty}× ${i.name}`).join(", "));
  if (c.conditions.length) parts.push(c.conditions.join(", "));
  console.log(mechanic(`    ${parts.join("  |  ")}`));
}

/** Queue-backed line reader: works for TTY and piped stdin alike. */
function makeLineReader(input: NodeJS.ReadableStream) {
  const rl = readline.createInterface({ input });
  const queued: string[] = [];
  const waiters: ((line: string | null) => void)[] = [];
  let closed = false;
  rl.on("line", (line) => {
    const w = waiters.shift();
    if (w) w(line);
    else queued.push(line);
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length) waiters.shift()!(null);
  });
  return function nextLine(): Promise<string | null> {
    const line = queued.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (closed) return Promise.resolve(null);
    return new Promise((resolve) => waiters.push(resolve));
  };
}

export async function startRepl(opts: {
  campaign?: string;
  scenario?: string;
  mockScript?: string;
  resume?: boolean;
  events?: EventBus;
}): Promise<void> {
  const store: CampaignStore = resolveStore();
  let state: ReturnType<typeof newState>;
  if (opts.resume) {
    const picked = await pickCampaign(store);
    if (picked) {
      state = await store.load(picked);
      console.log(system(`resumed '${state.campaignName}' (turn ${state.turn})`));
    } else {
      state = newState(await nextCampaignName(store));
      console.log(system(`new campaign '${state.campaignName}'`));
    }
  } else if (opts.campaign) {
    try {
      state = await store.load(opts.campaign);
    } catch (err) {
      // Only a genuinely missing save may fall through to a fresh campaign.
      // A corrupt/unreadable save aborts — overwriting it would destroy the
      // player's only copy.
      if (!(err instanceof CampaignNotFoundError)) throw err;
      state = newState(opts.campaign);
      console.log(system(`no save '${opts.campaign}' — starting a fresh campaign`));
    }
  } else {
    state = newState(await nextCampaignName(store));
    console.log(system(`new campaign '${state.campaignName}'`));
  }
  if (opts.scenario) {
    const { loadScenario } = await import("./content/scenario.js");
    const scenario = await loadScenario(opts.scenario);
    if (state.scenarioId !== scenario.id) {
      state.scenarioId = scenario.id;
      state.act = 1;
      console.log(system(`scenario: ${scenario.title} — ${scenario.premise.trim()}`));
    }
  }
  const tools = buildTools();
  let llm: Llm;
  if (opts.mockScript) {
    llm = new MockLlm(JSON.parse(opts.mockScript));
  } else {
    llm = new HttpLlm(resolveConfig());
  }

  console.log(system(`— The Warden — (${state.campaignName}, turn ${state.turn})`));
  console.log(system(HELP));

  // Event-driven rendering: the engine emits, the REPL just prints. Rolls
  // stream live as they happen; narration lands when the turn is durable.
  opts.events?.on("dice:rolled", (e) =>
    console.log(mechanic(`    [dice] ${e.expression} (${e.reason}) → ${e.total}`)),
  );
  opts.events?.on("narration", (e) => console.log(`\n${paint("warden>", 1, 95)} ${warden(e.text)}\n`));

  const nextLine = makeLineReader(process.stdin);
  while (true) {
    process.stdout.write(prompt("you> "));
    const raw = await nextLine();
    if (raw === null) {
      console.log(system(`\n(saved ${await store.save(state)})`));
      break;
    }
    const input = raw.trim();
    if (input === "") continue;
    if (input === "/quit") {
      console.log(system(`saved ${await store.save(state)}`));
      break;
    }
    if (input === "/save") {
      console.log(system(`saved ${await store.save(state)}`));
      continue;
    }
    if (input.startsWith("/load ")) {
      const name = input.slice("/load ".length).trim();
      if (!name) {
        console.log(system("usage: /load <name>"));
        continue;
      }
      try {
        state = await store.load(name);
        console.log(system(`loaded ${state.campaignName} (turn ${state.turn})`));
      } catch (err) {
        // keep the current session alive on /load failures
        if (err instanceof CampaignNotFoundError) console.log(system(`no save '${name}'`));
        else console.log(system(`could not load '${name}': ${(err as Error).message}`));
      }
      continue;
    }
    if (input === "/help") {
      console.log(system(HELP));
      continue;
    }
    if (input === "/facts") {
      for (const m of state.memories) {
        console.log(mechanic(`    [${m.importance}] ${m.fact}`));
      }
      continue;
    }
    if (input === "/summary") {
      console.log(system(state.summary || "(no summary yet — too few turns)"));
      continue;
    }

    try {
      await runTurn(llm, tools, { state, events: opts.events }, input, defaultPipeline(llm, { store }));
      printStatus(state);
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
    }
  }
  process.exit(0);
}
