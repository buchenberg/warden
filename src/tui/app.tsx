/**
 * The Ink TUI: narration history, character status footer, and input.
 * Runs the same agent loop as the REPL — this is presentation only.
 */
import { useEffect, useState } from "react";
import { render, Static, Box, Text } from "ink";
import TextInput from "ink-text-input";
import { buildTools } from "../tools/entities.js";
import { formatWizardAnswers, resolveTypedAnswer, type AskStep } from "../tools/interaction.js";
import type { CampaignState } from "../store/state.js";
import { resolveStore, type CampaignStore } from "../store/campaign-store.js";
import { bootstrapSession } from "../cli/session.js";
import { statusLine } from "../cli/status.js";
import type { EventBus } from "../events/bus.js";
import { defaultPipeline } from "../agent/middleware/index.js";
import { runTurn } from "../agent/loop.js";
import type { Llm } from "../agent/llm.js";

interface Entry {
  kind: "player" | "warden" | "dice" | "status" | "system" | "question";
  text: string;
}

/** A wizard mid-interview: which step is open and what has been answered. */
interface WizardState {
  steps: AskStep[];
  i: number;
  answers: string[];
}

/** One rendered question: the header line, numbered choices, the hint. */
function questionText(header: string, step: AskStep): string {
  const lines = [`    [${header}] ${step.question}`];
  step.choices.forEach((c, i) => lines.push(`    ${i + 1}) ${c}`));
  lines.push(
    step.multi
      ? "    (answer by numbers, comma-separated, or type your answer)"
      : "    (answer by number, or type your answer)",
  );
  return lines.join("\n");
}

function App({
  state,
  llm,
  entries,
  onSubmit,
}: {
  state: CampaignState;
  llm: Llm;
  entries: Entry[];
  onSubmit: (input: string) => void;
}) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (value: string) => {
    const v = value.trim();
    setInput("");
    if (!v || busy) return;
    setBusy(true);
    await onSubmit(v);
    setBusy(false);
  };

  useEffect(() => {
    if (!busy) process.stdout.write("");
  }, [busy]);

  const status = statusLine(state);
  return (
    <>
      <Static items={entries}>
        {(entry, i) => (
          <Box key={i}>
            {entry.kind === "player" && (
              <Text color="cyan" bold>
                {`you> ${entry.text}`}
              </Text>
            )}
            {entry.kind === "warden" && (
              <Box flexDirection="column">
                <Text color="magenta" bold>
                  {"warden>"}
                </Text>
                <Text color="magenta">{entry.text}</Text>
              </Box>
            )}
            {entry.kind === "dice" && (
              <Text color="cyan" dimColor>
                {entry.text}
              </Text>
            )}
            {entry.kind === "status" && (
              <Text color="cyan" dimColor>
                {entry.text}
              </Text>
            )}
            {entry.kind === "system" && (
              <Text dimColor>{entry.text}</Text>
            )}
            {entry.kind === "question" && (
              <Text color="magenta">{entry.text}</Text>
            )}
          </Box>
        )}
      </Static>
      <Box flexDirection="column" borderStyle="round" borderColor="grey" paddingLeft={1} paddingRight={1}>
        {status && (
          <Text color="grey" bold>
            {status}
          </Text>
        )}
        <Box>
          <Text color="cyan" bold>
            {busy ? "warden is thinking…" : "you> "}
          </Text>
          {!busy && <TextInput value={input} onChange={setInput} onSubmit={submit} />}
        </Box>
      </Box>
    </>
  );
}

export async function startTui(opts: {
  campaign?: string | undefined;
  scenario?: string | undefined;
  mockScript?: string | undefined;
  resume?: boolean | undefined;
  events?: EventBus | undefined;
}): Promise<void> {
  // Ink's TextInput needs raw-mode stdin; fall back to the line REPL when
  // stdin is not an interactive terminal (piped input, CI, no TTY).
  if (!process.stdin.isTTY) {
    console.log("(no interactive terminal — running the line REPL instead of the TUI)");
    const { startRepl } = await import("../repl.js");
    return startRepl(opts);
  }
  const store: CampaignStore = resolveStore();
  const { state, llm, bookkeeper, notices } = await bootstrapSession(opts, store);
  const tools = buildTools();

  const initial: Entry[] = [
    { kind: "system", text: `— The Warden — (${state.campaignName}, turn ${state.turn})` },
    { kind: "system", text: "type to act; /quit saves and exits" },
    ...notices.map((text): Entry => ({ kind: "system", text })),
  ];

  const { rerender, unmount } = render(
    <App state={state} llm={llm} entries={initial} onSubmit={async () => {}} />,
  );

  let entries = initial;
  const push = (entry: Entry) => {
    entries = [...entries, entry];
    rerender(<App state={state} llm={llm} entries={entries} onSubmit={doSubmit} />);
  };

  // Event-driven rendering: the engine emits, the TUI just draws. Rolls
  // stream live; narration lands once the turn is durable. A posed
  // question (or wizard) is the Warden's handoff: it lands in the log,
  // and the next submit answers it — a number picks a choice, a wizard
  // walks its steps, and the composed reply goes to the Warden whole.
  const pendingBox: { current: { choices: string[] } | null } = { current: null };
  const wizardBox: { current: WizardState | null } = { current: null };
  opts.events?.on("dice:rolled", (e) =>
    push({ kind: "dice", text: `    [dice] ${e.expression} (${e.reason}) → ${e.total}` }),
  );
  opts.events?.on("narration", (e) => push({ kind: "warden", text: e.text }));
  opts.events?.on("summary:updated", () => push({ kind: "system", text: "(story summary updated)" }));
  opts.events?.on("question:posed", (e) => {
    pendingBox.current = { choices: e.choices };
    push({ kind: "question", text: questionText("question", { question: e.question, choices: e.choices, multi: false }) });
  });
  opts.events?.on("questions:posed", (e) => {
    wizardBox.current = { steps: e.steps, i: 0, answers: [] };
    push({ kind: "question", text: questionText(`question 1 of ${e.steps.length}`, e.steps[0]!) });
  });

  const doSubmit = async (input: string) => {
    if (input === "/quit") {
      const file = await store.save(state);
      push({ kind: "system", text: `saved ${file}` });
      setTimeout(() => unmount(), 100);
      process.exit(0);
    }
    if (input === "/save") {
      push({ kind: "system", text: `saved ${await store.save(state)}` });
      return;
    }
    if (input === "/help") {
      push({ kind: "system", text: "/save, /quit — everything else goes to the Warden" });
      return;
    }
    // While a wizard is open, every non-command submit answers its current
    // step; only the composed reply of the final step reaches the Warden.
    const wizard = wizardBox.current;
    if (wizard && !input.startsWith("/")) {
      const step = wizard.steps[wizard.i]!;
      wizard.answers[wizard.i] = resolveTypedAnswer(input, step.choices, step.multi);
      if (wizard.i + 1 < wizard.steps.length) {
        wizard.i++;
        push({ kind: "question", text: questionText(`question ${wizard.i + 1} of ${wizard.steps.length}`, wizard.steps[wizard.i]!) });
        return;
      }
      const composed = formatWizardAnswers(wizard.steps, wizard.answers);
      wizardBox.current = null;
      push({ kind: "player", text: composed });
      return runTurnWith(composed);
    }
    // A bare number answers the pending question's numbered choices; the
    // Warden receives the choice text, same as a web-button click sends.
    const choices = pendingBox.current?.choices ?? [];
    const pick = resolveTypedAnswer(input, choices, false);
    pendingBox.current = null;
    push({ kind: "player", text: pick });
    return runTurnWith(pick);
  };

  const runTurnWith = async (input: string) => {
    try {
      await runTurn(
        llm,
        tools,
        { state, events: opts.events, splitBookkeeping: !!bookkeeper },
        input,
        defaultPipeline(llm, { store, ...(bookkeeper ? { bookkeeper: { llm: bookkeeper, tools } } : {}) }),
      );
    } catch (err) {
      push({ kind: "system", text: `error: ${(err as Error).message}` });
    }
  };

  rerender(<App state={state} llm={llm} entries={initial} onSubmit={doSubmit} />);
}
