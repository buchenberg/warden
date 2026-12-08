# Warden

An LLM dungeon master agent harness for D&D 5e-style play. The core principle:
**the LLM narrates and decides; code owns the truth.** Dice, state, and rules
live in a canonical store the Warden (the DM agent) touches only through tools.

## Architecture

```mermaid
flowchart TB
    UI["REPL / Ink TUI<br/>player input ⇄ narration, status line, dice log"]

    subgraph LOOP["Agent loop (src/agent) — one turn at a time"]
        direction TB
        CTX["Context assembly:<br/>persona prompt · state excerpt · scenario block<br/>rolling summary · durable facts · recent transcript"]
        BUDGET["Tool-call budget (10 rounds / turn)"]
    end

    LLM["The Warden — LLM<br/>(OpenAI-compatible provider)"]

    subgraph TOOLS["Tools — the DM's screen (src/tools)"]
        direction TB
        T_DICE["roll_dice"]
        T_ENT["set_character · query_entity · update_entity"]
        T_CBT["begin_combat · attack · death_save<br/>next_combatant · end_combat"]
        T_MEM["add_memory"]
        T_SCN["advance_act"]
        T_RULES["rules_lookup"]
    end

    subgraph TRUTH["Engine + store — code owns the truth (src/engine, src/store)"]
        direction TB
        E_DICE["dice engine (seeded RNG)"]
        E_CHAR["character rules (hit dice, derived stats)"]
        E_CBT["combat engine (initiative, to-hit, crits,<br/>damage, massive death, death saves)"]
        STATE["Campaign state — the save file<br/>character · entities · encounter · memories ·<br/>dice log · transcript · summary"]
        PERSIST["save/load (JSON per campaign)"]
    end

    subgraph CONTENT["Content packs (content/, src/content)"]
        direction TB
        C_SRD["SRD data — 322 monsters, 319 spells,<br/>237 magic items, weapons, conditions<br/>(open5e-ingested, OGL/CC-BY-4.0)"]
        C_SCN["scenarios (*.yaml) — acts, goals,<br/>NPC motivations + statblocks, endings"]
    end

    UI --> CTX
    CTX --> LLM
    LLM -- "tool calls" --> TOOLS
    T_DICE --> E_DICE
    T_ENT --> E_CHAR
    T_CBT --> E_CBT
    T_DICE --> STATE
    T_ENT --> STATE
    T_CBT --> STATE
    T_MEM --> STATE
    T_SCN --> C_SCN
    T_RULES --> C_SRD
    TOOLS -- "JSON results (the only source of numbers)" --> LLM
    LLM -- "narration" --> UI
    E_CHAR --> STATE
    E_CBT --> STATE
    STATE --> PERSIST
    STATE -- "state excerpt" --> CTX
    C_SCN -- "scenario block" --> CTX
```

Key invariants:

- **No invented numbers** — every roll, hit, and damage amount comes back
  from a tool; the persona prompt forbids anything else.
- **State is the save file** — the Warden's context is derived from campaign
  state each turn, never authoritative over it.
- **Memory is tiered** — verbatim recent turns, a rolling summary for older
  play, and durable facts retrieved by relevance.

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
pnpm start                      # line REPL
pnpm start --tui                # Ink TUI (needs an interactive terminal)
pnpm start --scenario hollow-bounty   # attach a scripted one-shot
pnpm start --campaign <name>          # load-or-create a named campaign
```

The Warden needs an OpenAI-compatible chat API with tool calling. It picks up
the first of these keys from the environment:

| Env var | Default base | Default model |
|---|---|---|
| `WARDEN_API_KEY` | `https://api.openai.com/v1` | (set `WARDEN_MODEL`) |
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
