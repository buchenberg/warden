# Warden

An LLM dungeon master agent harness for D&D 5e-style play. The core principle:
**the LLM narrates and decides; code owns the truth.** Dice, state, and rules
live in a canonical store the Warden (the DM agent) touches only through tools.

## Status

Milestone 4 — memory tiers: `add_memory` durable facts (retrieved into context
each turn), rolling campaign summaries, mid-combat save/load, and an
authoritative state excerpt the Warden sees every turn. Earlier: REPL + dice,
character/entity tools, SRD content pack + rules-enforced combat.
See `PLAN.md` for the full design and roadmap.

## Run

```bash
pnpm install
pnpm start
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
