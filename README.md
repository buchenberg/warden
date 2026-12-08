# Warden

An LLM dungeon master agent harness for D&D 5e-style play. The core principle:
**the LLM narrates and decides; code owns the truth.** Dice, state, and rules
live in a canonical store the Warden (the DM agent) touches only through tools.

## Architecture

![Warden component architecture](doc/warden_components.png)

Key invariants:

- **No invented numbers** — every roll, hit, and damage amount comes back
  from a tool; the persona prompt forbids anything else.
- **State is the save file** — the Warden's context is derived from campaign
  state each turn, never authoritative over it.
- **Memory is tiered** — verbatim recent turns, a rolling summary for older
  play, and durable facts retrieved by relevance.
- **The turn is a middleware pipeline** — `runTurn` (`src/agent/loop.ts`) is
  a pure LLM↔tool cycle; context assembly, transcript recording, rolling
  summarization, and debug logging are `TurnMiddleware` units
  (`src/agent/pipeline.ts`, `src/agent/middleware/`) that hook
  `assemble` / `beforeRound` / `afterToolCall` / `finalize`. New behavior
  slots in as a unit without touching the loop.
- **The engine publishes, frontends subscribe** — domain events
  (`turn:started`, `dice:rolled`, `tool:result`, `narration`,
  `turn:committed`, `summary:updated`) flow over a typed `EventBus`
  (`src/events/bus.ts`). The engine never knows its consumers; the REPL and
  TUI are just subscribers, and new frontends plug in the same way.

## Status

Milestone 5 — scenarios and TUI: a YAML scenario format (acts, goals, stakes,
NPC motivations and statblocks, endings) with `advance_act` pacing, an Ink
TUI (`--tui`, falls back to the line REPL without a terminal), and turn-start
death-save reminders in the state block. Earlier: REPL + dice, character/
entity tools, SRD content pack + rules-enforced combat, memory tiers.
See `PLAN.md` for the full design and roadmap.

## Run

```bash
pnpm install
pnpm start                      # line REPL, new campaign (auto-named)
pnpm start --tui                # Ink TUI (needs an interactive terminal)
pnpm start --resume             # pick a saved campaign to resume
pnpm start --campaign <name>          # load-or-create a named campaign
pnpm start --scenario hollow-bounty   # attach a scripted one-shot
```

Campaigns save to `saves/` (SQLite, one `.db` file per campaign; real-time —
every turn commits as it finishes). Set `WARDEN_STORE=json` for the original
flat JSON saves.

The Warden needs an OpenAI-compatible chat API with tool calling. It picks up
the first of these keys from the environment:

| Env var | Default base | Default model |
|---|---|---|
| `DEEPSEEK_API_KEY` | `https://api.deepseek.com/v1` | `deepseek-chat` |
| `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` | `mistralai/mistral-small-3.2-24b-instruct` |

Overrides: `WARDEN_API_BASE`, `WARDEN_MODEL`. Any OpenAI-compatible provider
(Mistral API, OpenRouter, DeepSeek, local llama.cpp/vLLM, …) works.

REPL commands: `/save`, `/load <name>`, `/quit`. Campaigns save as JSON under
`saves/`.

## Develop

```bash
pnpm test        # vitest
pnpm typecheck   # tsc --noEmit
```
