/**
 * The Warden REPL: play a session from the terminal. Milestone-1 surface —
 * the Ink TUI replaces this in milestone 5.
 *
 * Line input is queue-based rather than readline question(): with piped
 * stdin, lines arrive while a turn is still running and question() would
 * drop them.
 */
import readline from "node:readline";
import { buildTools } from "./tools/index.js";
import { newState } from "./store/state.js";
import { loadCampaign, saveCampaign } from "./store/persist.js";
import { runTurn } from "./agent/loop.js";
import { HttpLlm, MockLlm, resolveConfig, type Llm } from "./agent/llm.js";

const HELP = `commands:
  /save          save the campaign
  /load <name>   load a campaign
  /quit          save and exit
anything else is said to the Warden.`;

function printDice(state: ReturnType<typeof newState>): void {
  for (const entry of state.diceLog.slice(-3)) {
    console.log(`    [dice] ${entry.expression} (${entry.reason}) → ${entry.total}`);
  }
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

export async function startRepl(opts: { campaign?: string; mockScript?: string }): Promise<void> {
  let state = opts.campaign ? await loadCampaign(opts.campaign) : newState(opts.campaign ?? "campaign");
  const tools = buildTools();
  let llm: Llm;
  if (opts.mockScript) {
    llm = new MockLlm(JSON.parse(opts.mockScript));
  } else {
    llm = new HttpLlm(resolveConfig());
  }

  console.log(`— The Warden — (${state.campaignName}, turn ${state.turn})`);
  console.log(HELP);

  const nextLine = makeLineReader(process.stdin);
  while (true) {
    process.stdout.write("you> ");
    const raw = await nextLine();
    if (raw === null) {
      console.log(`\n(saved ${await saveCampaign(state)})`);
      break;
    }
    const input = raw.trim();
    if (input === "") continue;
    if (input === "/quit") {
      console.log(`saved ${await saveCampaign(state)}`);
      break;
    }
    if (input === "/save") {
      console.log(`saved ${await saveCampaign(state)}`);
      continue;
    }
    if (input.startsWith("/load ")) {
      state = await loadCampaign(input.slice(7).trim());
      console.log(`loaded ${state.campaignName} (turn ${state.turn})`);
      continue;
    }
    if (input === "/help") {
      console.log(HELP);
      continue;
    }

    const before = state.diceLog.length;
    try {
      const outcome = await runTurn(llm, tools, { state }, input);
      console.log(`\nwarden> ${outcome.narration}\n`);
      printDice(state);
      if (state.diceLog.length > before) console.log("");
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
    }
  }
  process.exit(0);
}
