# Experiments

Reproducible runs against a real model, with their results kept in this
directory. Every script uses the provider and model configured in
`~/.warden/config.json` (override with `WARDEN_MODEL`, `WARDEN_API_BASE`, …),
drives the real agent loop, and scores outcomes from game state and the tool
log — never from the prose. Token counts are the server's own `usage` numbers.

| Script | Measures | Results |
|---|---|---|
| `budget.ts` | The fixed cost of every turn: tool-schema and persona tokens, with each tool's schema measured on its own | `results/<date>-budget.json` |
| `tool-tuning.ts` | Whether the model gets six mechanical scenarios right — setup, an implicit skill check, implicit combat, an explicit check, applying damage, remembering a fact — across tool and persona variants | `results/<date>-tool-tuning-<variant>.json` |
| `context-growth.ts` | Prompt size over one scripted 40-turn session: growth per turn, when the rolling summary starts, where the prompt settles | `results/<date>-context-growth.json` |

`lib.ts` is the shared harness: usage capture, scenario scoring, the budget
probe, and the markdown tables the scripts print.

## Running

```
pnpm exec tsx experiments/budget.ts
pnpm exec tsx experiments/tool-tuning.ts --variant=shipped,shortprompt,lean5 --task=A,B,C --runs=8 --temp=0.7
pnpm exec tsx experiments/context-growth.ts --turns=40
```

Each script prints a markdown report to stdout (progress goes to stderr) and
writes the raw numbers to `results/`. Temperature is forced to a fixed value
so runs stay comparable. Each result records the model's loaded context
window as the server reports it, because that — not the model's ceiling — is
what a session actually has:

```
lms load <model-key> --context-length 65536
```

Tool-tuning variants combine with `+`:

- `shipped` — the tree's tool set and persona, unchanged
- `shortprompt` — the persona replaced by a six-rule prompt about an eighth its size
- `lean5` — only `set_character`, `roll_dice`, `query_entity`, `update_entity`, `add_memory`

## Reports

- [2026-12-09 — liquid/lfm2.5-1.2b at a 64k window: tool fixes, prompt budget, context growth](reports/2026-12-09-lfm2.5-1.2b.md)
