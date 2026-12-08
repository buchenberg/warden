/**
 * The Ink TUI: narration history, character status footer, and input.
 * Runs the same agent loop as the REPL — this is presentation only.
 */
import React, { useEffect, useState } from "react";
import { render, Static, Box, Text } from "ink";
import TextInput from "ink-text-input";
import { buildTools } from "../tools/entities.js";
import { newState } from "../store/state.js";
import { resolveStore, type CampaignStore } from "../store/campaign-store.js";
import { CampaignNotFoundError } from "../store/errors.js";
import { nextCampaignName, pickCampaign } from "../cli/campaign-picker.js";
import type { EventBus } from "../events/bus.js";
import { defaultPipeline } from "../agent/middleware/index.js";
import { runTurn } from "../agent/loop.js";
import { HttpLlm, MockLlm, resolveConfig, type Llm } from "../agent/llm.js";

interface Entry {
  kind: "player" | "warden" | "dice" | "status" | "system";
  text: string;
}

function statusLine(state: ReturnType<typeof newState>): string | null {
  const c = state.character;
  if (!c) return null;
  const parts = [
    `${c.name} (${c.class} ${c.level})`,
    `HP ${c.hp.current}/${c.hp.max}`,
    `AC ${c.ac}`,
    `${c.gold} gp`,
  ];
  if (c.conditions.length) parts.push(c.conditions.join(", "));
  if (state.encounter) parts.push(`round ${state.encounter.round}`);
  if (state.scenarioId) parts.push(`act ${state.act}`);
  return parts.join("  |  ");
}

function App({
  state,
  llm,
  entries,
  onSubmit,
}: {
  state: ReturnType<typeof newState>;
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
  campaign?: string;
  scenario?: string;
  mockScript?: string;
  resume?: boolean;
  events?: EventBus;
}): Promise<void> {
  // Ink's TextInput needs raw-mode stdin; fall back to the line REPL when
  // stdin is not an interactive terminal (piped input, CI, no TTY).
  if (!process.stdin.isTTY) {
    console.log("(no interactive terminal — running the line REPL instead of the TUI)");
    const { startRepl } = await import("../repl.js");
    return startRepl(opts);
  }
  const store: CampaignStore = resolveStore();
  let state: ReturnType<typeof newState>;
  if (opts.resume) {
    const picked = await pickCampaign(store);
    state = picked ? await store.load(picked) : newState(await nextCampaignName(store));
  } else if (opts.campaign) {
    try {
      state = await store.load(opts.campaign);
    } catch (err) {
      // Only a genuinely missing save may become a fresh campaign; a corrupt
      // save aborts rather than being overwritten.
      if (!(err instanceof CampaignNotFoundError)) throw err;
      state = newState(opts.campaign);
    }
  } else {
    state = newState(await nextCampaignName(store));
  }
  if (opts.scenario) {
    const { loadScenario } = await import("../content/scenario.js");
    const scenario = await loadScenario(opts.scenario);
    if (state.scenarioId !== scenario.id) {
      state.scenarioId = scenario.id;
      state.act = 1;
    }
  }
  const tools = buildTools();
  const llm: Llm = opts.mockScript
    ? new MockLlm(JSON.parse(opts.mockScript))
    : new HttpLlm(resolveConfig());

  const initial: Entry[] = [
    { kind: "system", text: `— The Warden — (${state.campaignName}, turn ${state.turn})` },
    { kind: "system", text: "type to act; /quit saves and exits" },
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
  // stream live; narration lands once the turn is durable.
  opts.events?.on("dice:rolled", (e) =>
    push({ kind: "dice", text: `    [dice] ${e.expression} (${e.reason}) → ${e.total}` }),
  );
  opts.events?.on("narration", (e) => push({ kind: "warden", text: e.text }));
  opts.events?.on("summary:updated", () => push({ kind: "system", text: "(story summary updated)" }));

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
    push({ kind: "player", text: input });
    try {
      await runTurn(llm, tools, { state, events: opts.events }, input, defaultPipeline(llm, { store }));
    } catch (err) {
      push({ kind: "system", text: `error: ${(err as Error).message}` });
    }
  };

  rerender(<App state={state} llm={llm} entries={initial} onSubmit={doSubmit} />);
}
