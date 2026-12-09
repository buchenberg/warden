# Experiments

Reproducible runs against a real model, with their results kept in this
directory. Every script uses the provider and model configured in
`~/.warden/config.json` (override with `WARDEN_MODEL`, `WARDEN_API_BASE`, …),
drives the real agent loop, and scores outcomes from game state and the tool
log — never from the prose. Token counts are the server's own `usage` numbers.

| Script | Measures | Results |
|---|---|---|
| `budget.ts` | The fixed cost of every turn **per phase of play** (creation, exploration, scenario, combat) plus the fully loaded baseline, with each tool's schema measured on its own | `results/<date>-budget-<model>.json` |
| `tool-tuning.ts` | Whether the model gets seven mechanical scenarios right — setup + roll, implicit search, implicit combat, an explicit check, applying damage, remembering a fact, a named-skill call — across tool and persona variants | `results/<date>-tool-tuning-<variant>-<model>.json` |
| `recall.ts` | Durable-fact recall on paraphrased questions: the keyword rule against the configured embedding model | `results/<date>-recall-<model>.json` |
| `context-growth.ts` | Prompt size over one scripted 40-turn session: growth per turn, when the rolling summary starts, where the prompt settles | `results/<date>-context-growth-<model>.json` |
| `bookkeeper-drift.ts` | The bookkeeper split's extraction quality: ten recorded turns replayed through the real bookkeeper middleware, scored from state against a hand-labeled ledger (damage authorization, no phantom damage or conditions, item discipline, no re-applied combat damage, disposition/scene, no durable facts) | `results/<date>-bookkeeper-drift-<model>.json` |

`lib.ts` is the shared harness: usage capture, scenario scoring, the budget
probe, and the markdown tables the scripts print.

## Running

```
pnpm exec tsx experiments/budget.ts
pnpm exec tsx experiments/tool-tuning.ts --variant=shipped,shortprompt,core --task=A,B,C --runs=8 --temp=0.7
pnpm exec tsx experiments/context-growth.ts --turns=40
pnpm exec tsx experiments/recall.ts
```

Each script prints a markdown report to stdout (progress goes to stderr) and
writes the raw numbers to `results/`. Temperature is forced to a fixed value
so runs stay comparable. Each result records the model's loaded context
window as the server reports it, because that — not the model's ceiling — is
what a session actually has:

```
lms load <model-key> --context-length 65536
```

The scripts refuse to start (`requireLoadedWindow`) when the server reports a
window under 32k, because LM Studio JIT-loads an unloaded model at its 8,192
default. Loading a model while such an instance is resident creates a second
instance (`model:2`) and leaves the plain name pointing at the 8k one; clear
it with `lms unload --all` before loading. Results are written per model, so a
comparison never overwrites the other side's raw data.

Tool-tuning variants combine with `+`:

- `shipped` — the tree's tool set and persona, unchanged
- `shortprompt` — the persona replaced by a six-rule prompt about an eighth its size
- `core` — only `set_character`, `roll_dice`, `skill_check`, `query_entity`, `update_entity`, `add_memory`

## Hosted providers

The same scripts run against any OpenAI-compatible endpoint: point
`WARDEN_API_BASE` and `WARDEN_MODEL` at it (and `WARDEN_API_KEY` at its key),
or put the same three fields in the `warden` section of
`~/.warden/config.json`. Results carry the model's listed context when the
server reports one, and `WARDEN_MIN_INTERVAL_MS=3200` spaces requests for a
per-minute free tier.

## Reports

- [2026-12-09 — liquid/lfm2.5-1.2b at a 64k window: tool fixes, prompt budget, context growth](reports/2026-12-09-lfm2.5-1.2b.md)
- [2026-12-09 — context-efficient long-horizon play: lazy tools, paged content, `skill_check` (liquid vs gemma-4-e4b)](reports/2026-12-09-context-efficiency.md)
- [2026-12-09 — bookkeeper drift: which cheap model keeps the ledger honestly? (qwen3.7-flash vs deepseek-flash vs gemma-4-e4b vs lfm2.5-1.2b)](reports/2026-12-09-bookkeeper-drift.md)
