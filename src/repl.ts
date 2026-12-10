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
import { formatWizardAnswers, resolveTypedAnswer, type AskStep } from "./tools/interaction.js";

/** A wizard mid-interview: which step is open and what has been answered. */
interface WizardState {
  steps: AskStep[];
  i: number;
  answers: string[];
}
import { resolveStore, type CampaignStore } from "./store/campaign-store.js";
import { CampaignNotFoundError } from "./store/errors.js";
import type { EventBus } from "./events/bus.js";
import { bootstrapSession } from "./cli/session.js";
import { statusLine } from "./cli/status.js";
import { defaultPipeline } from "./agent/middleware/index.js";
import { runTurn } from "./agent/loop.js";
import { mechanic, paint, prompt, system, warden } from "./cli/colors.js";

const HELP = `commands:
  /save          save the campaign
  /load <name>   load a campaign
  /facts         list durable memories
  /summary       show the rolling summary
  /quit          save and exit
anything else is said to the Warden.`;

function printStatus(state: Parameters<typeof statusLine>[0]): void {
  const line = statusLine(state);
  if (line) console.log(mechanic(`    ${line}`));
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
  campaign?: string | undefined;
  scenario?: string | undefined;
  mockScript?: string | undefined;
  resume?: boolean | undefined;
  events?: EventBus | undefined;
}): Promise<void> {
  const store: CampaignStore = resolveStore();
  const boot = await bootstrapSession(opts, store);
  let state = boot.state;
  for (const notice of boot.notices) console.log(system(notice));
  const tools = buildTools();

  console.log(system(`— The Warden — (${state.campaignName}, turn ${state.turn})`));
  console.log(system(HELP));

  // Event-driven rendering: the engine emits, the REPL just prints. Rolls
  // stream live as they happen; narration lands when the turn is durable.
  opts.events?.on("dice:rolled", (e) =>
    console.log(mechanic(`    [dice] ${e.expression} (${e.reason}) → ${e.total}`)),
  );
  opts.events?.on("narration", (e) => console.log(`\n${paint("warden>", 1, 95)} ${warden(e.text)}\n`));
  // A posed question is the turn's handoff to the player; the web client
  // shows buttons for it, here the choices list as numbered lines. The next
  // input answers it: a number in range picks that choice, anything else
  // is typed as-is (a clicked button is just pre-typed text there too).
  const pendingBox: { current: { choices: string[] } | null } = { current: null };
  opts.events?.on("question:posed", (e) => {
    pendingBox.current = { choices: e.choices };
    console.log(mechanic(`\n    [question] ${e.question}`));
    e.choices.forEach((c, i) => console.log(mechanic(`    ${i + 1}) ${c}`)));
    console.log(mechanic(`    (answer by number, or type your answer)\n`));
  });
  // A posed wizard walks several questions one at a time; each input line
  // answers the current step, and the composed reply — one
  // "<question> — <answer>" line per step — goes to the Warden whole.
  // The state lives behind a property (not a bare let): the event handler
  // assigns it, the loop reads it, and property access keeps the declared
  // type instead of collapsing to the initializer.
  const wizardBox: { current: WizardState | null } = { current: null };
  const printWizardStep = (wizard: WizardState) => {
    const step = wizard.steps[wizard.i]!;
    console.log(mechanic(`\n    [question ${wizard.i + 1} of ${wizard.steps.length}] ${step.question}`));
    step.choices.forEach((c, i) => console.log(mechanic(`    ${i + 1}) ${c}`)));
    console.log(
      mechanic(
        step.multi
          ? "    (answer by numbers, comma-separated, or type your answer)\n"
          : "    (answer by number, or type your answer)\n",
      ),
    );
  };
  opts.events?.on("questions:posed", (e) => {
    wizardBox.current = { steps: e.steps, i: 0, answers: [] };
    printWizardStep(wizardBox.current);
  });

  const nextLine = makeLineReader(process.stdin);
  while (true) {
    process.stdout.write(prompt("you> "));
    const raw = await nextLine();
    if (raw === null) {
      console.log(system(`\n(saved ${await store.save(state)})`));
      break;
    }
    let input = raw.trim();
    if (input === "") continue;
    // While a wizard is open, every non-command line answers its current
    // step: numbers pick from the choices (several, comma-separated, for a
    // multi step), anything else is typed as-is. Only the composed reply
    // of the final step reaches the Warden.
    const wizard = wizardBox.current;
    if (wizard && !input.startsWith("/")) {
      const step = wizard.steps[wizard.i]!;
      wizard.answers[wizard.i] = resolveTypedAnswer(input, step.choices, step.multi);
      if (wizard.i + 1 < wizard.steps.length) {
        wizard.i++;
        printWizardStep(wizard);
        continue;
      }
      input = formatWizardAnswers(wizard.steps, wizard.answers);
      console.log(system(`→ ${input.split("\n").join("\n  ")}`));
      wizardBox.current = null;
    } else {
      // A bare number answers the pending question's numbered choices; the
      // Warden receives the choice text, same as a web-button click sends.
      const choices = pendingBox.current?.choices ?? [];
      const pick = resolveTypedAnswer(input, choices, false);
      if (pick !== input) {
        console.log(system(`→ ${pick}`));
        input = pick;
      }
      pendingBox.current = null;
    }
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
      await runTurn(
        boot.llm,
        tools,
        { state, events: opts.events, splitBookkeeping: !!boot.bookkeeper },
        input,
        defaultPipeline(boot.llm, {
          store,
          embedder: boot.embedder,
          ...(boot.bookkeeper ? { bookkeeper: { llm: boot.bookkeeper, tools } } : {}),
        }),
      );
      printStatus(state);
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
    }
  }
  process.exit(0);
}
