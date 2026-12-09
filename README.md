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
Since then: a middleware pipeline for the turn loop, an engine event bus,
an architecture hardening pass, and a browser surface (`--web`) with a
Docker image for hosting. See `PLAN.md` for the full design and roadmap.

## Run

```bash
pnpm install
pnpm start                      # line REPL, new campaign (auto-named)
pnpm start --tui                # Ink TUI (needs an interactive terminal)
pnpm start --web                # web UI — same engine, browser client (see below)
pnpm start --resume             # pick a saved campaign to resume
pnpm start --campaign <name>          # load-or-create a named campaign
pnpm start --scenario hollow-bounty   # attach a scripted one-shot
pnpm start --mock '<json>'      # scripted LLM for offline runs (see below)
```

Campaigns save to `saves/` as SQLite — one `.db` file per campaign, committed
in real time (each turn is durable the moment the Warden finishes speaking).
Corrupt or unreadable saves abort instead of being overwritten; only a
missing save starts a fresh campaign. The same database carries the campaign's
memory index (full-text search and fact vectors, see *Fact recall*).

REPL commands: `/save`, `/load <name>`, `/facts` (durable memories),
`/summary` (the rolling story summary), `/help`, `/quit`.

The Warden needs an OpenAI-compatible chat API with tool calling. It picks
the first of these keys from the environment (your own key wins — it gets
your rate limits, not a shared pool):

| Env var | Default base | Default model |
|---|---|---|
| `WARDEN_PROVIDER` | the provider's own base URL | the provider's own model |
| `WARDEN_API_KEY` | `https://api.openai.com/v1` | `gpt-4o-mini` |
| `DEEPSEEK_API_KEY` | `https://api.deepseek.com/v1` | `deepseek-flash` |
| `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` | `mistralai/mistral-small-3.2-24b-instruct` |
| `LMSTUDIO_API_KEY` (optional) | `http://localhost:1234/v1` | none — you name the loaded model |

Overrides: `WARDEN_API_BASE` (provider base URL), `WARDEN_MODEL`,
`WARDEN_TIMEOUT_MS` (per-request timeout, default 120s). A provider switched
with `WARDEN_PROVIDER` does not inherit the config file's `model` — that was
chosen for the file's provider — so an unnamed switch uses the new provider's
default model; set `WARDEN_MODEL` to carry a model across on purpose. Rate-limited (429)
replies retry up to three times with backoff. Any OpenAI-compatible provider
(Mistral API, OpenRouter, DeepSeek, local llama.cpp/vLLM, …) works.

### Fact recall

Durable facts (`add_memory`) come back into context by importance, by words,
and — when an embedding model is configured — by meaning. Each route covers
the one below it, and a turn never breaks on recall:

| route | how | needs | seven paraphrased questions |
|---|---|---|---|
| words (FTS5) | SQLite full-text search over the facts, porter-stemmed, BM25-ranked: one shared word is enough | the campaign database — nothing to install | 5/7 |
| meaning | the three nearest facts by cosine similarity, ≥ 0.2 | an embedding model | 6/7 |
| ~~two shared words~~ | the original rule, only when there is no index at all | — | 0/7 |

Meaning is what makes a paraphrase work: "am I hurt?" shares no stem with
"Kael took 4 damage". Add an `embedder` section (or set `EMBEDDER_MODEL`,
`EMBEDDER_PROVIDER`); the key, if any, comes from `EMBEDDER_API_KEY`,
`WARDEN_API_KEY` or the provider's own variable. A different provider than the Warden's is fine and often right: a
500 MB local embedding model can serve a hosted Warden. `experiments/recall.ts`
measures all three routes.

```json
{
  "warden": { "provider": "deepseek", "model": "deepseek-flash" },
  "embedder": { "provider": "lmstudio", "model": "text-embedding-nomic-embed-text-v2-moe" }
}
```

With LM Studio, load the embedding model (`lms load <id>`). Its embeddings
endpoint serves whichever embedding model is loaded and ignores the requested
id, so Warden checks the model named in the response: if it differs, recall
falls back to the word route and says so, rather than mixing vectors from two
models. Any endpoint failure degrades the same way.

Vectors live in the campaign database — a `memories` table beside the state
snapshot, kept in step with it on every commit, with each fact's vector as a
BLOB tagged by the model that made it — not in the snapshot. They are filled
in the first time a committed fact is recalled, and an edited fact loses its
vector until it is embedded again.

### Configuration

Settings can live in `~/.warden/config.json` instead of environment
variables — set `WARDEN_CONFIG` to use a different file. Every field is
optional; anything left out keeps its default:

| Field | Type | Meaning |
|---|---|---|
| `warden` | endpoint object | the narration model — the Warden itself |
| `bookkeeper` | endpoint object | the state-bookkeeping split; setting `model` turns it on |
| `embedder` | endpoint object | a small embedding model for semantic fact recall; unset keeps keyword recall |
| `savesDir` | non-empty string | where campaigns save (a leading `~` expands to your home) |
| `scenariosDir` | non-empty string | where scenario YAML lives (`~` expanded) |
| `contentDir` | non-empty string | where the SRD packs live (`~` expanded) |
| `debug` | boolean | trace the turn cycle to stderr |
| `host` | non-empty string | web surface bind address |
| `port` | integer 1–65535 | web surface port |

The three endpoint sections share one shape — `provider` (`"openai"`,
`"deepseek"`, `"openrouter"` or `"lmstudio"`, which selects the default base
URL, model and key variable), `model`, `baseUrl`, `apiKeyEnv` and `timeoutMs`
(positive number; 120 s for the Warden, 30 s for the bookkeeper, 20 s for the
embedder) — and one resolution order: the role's environment variable beats
its section, which beats the built-in default. `bookkeeper` and `embedder` may
name a `model` with no `provider` and borrow the Warden's provider, base URL
and key; a borrowed key never crosses providers, so a different `provider` in
the section means that provider's own key variable.

Every setting resolves the same way: command-line flag, then environment
variable, then the config file, then the built-in default. **API keys are
the one exception — they never come from the file and never belong there.**
Set `WARDEN_API_KEY`, the provider's own variable (`OPENAI_API_KEY`,
`DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `LMSTUDIO_API_KEY`), or any
variable you like and name it with `apiKeyEnv`. A file containing `apiKey`,
`api_key`, `key`, or `token` is rejected outright. Local endpoints on
`localhost` (LM Studio, Ollama, llama.cpp) need no key — warden sends no
`Authorization` header at all — but they have no default model either, so
set `model` in the file or `WARDEN_MODEL`.

Environment names mirror the sections: `WARDEN_PROVIDER`, `WARDEN_MODEL`,
`WARDEN_API_BASE`, `WARDEN_API_KEY`, `WARDEN_TIMEOUT_MS`, and the same with
`BOOKKEEPER_` or `EMBEDDER_` in front.

```json
{
  "warden": { "provider": "deepseek", "model": "deepseek-flash" },
  "embedder": { "provider": "lmstudio", "model": "text-embedding-nomic-embed-text-v2-moe" },
  "savesDir": "~/dnd/saves",
  "port": 8080
}
```

A local LM Studio server — its model must be named, because it serves
whichever model you loaded:

```json
{ "warden": { "provider": "lmstudio", "model": "liquid/lfm2.5-1.2b" } }
```

### The bookkeeper split (optional)

Mixing narration and bookkeeping in one context is where DM models drift.
When a second, cheap model is configured, warden splits the workload: the
Warden keeps the narrative and mechanical tools (dice, checks, combat,
`query_entity`, `set_character`, `register_entity`, `add_memory`) and
narrates outcomes plainly, while the bookkeeper — a structured-output
call — owns the state ledger: HP changes, inventory, NPC disposition,
scene location. Durable facts stay with the Warden: "is this
campaign-defining or transient color?" is narrative judgment, and a
misfiled fact pollutes every future context. After each turn the
bookkeeper reads the finished narration and applies its extraction
through the same validated tool path the Warden uses. Damage is applied
only in amounts that turn's dice actually rolled, so no number is ever
invented; a failed extraction skips that turn's bookkeeping without
breaking the turn.

```json
{
  "warden": { "provider": "deepseek", "model": "deepseek-chat" },
  "bookkeeper": { "model": "qwen/qwen3.7-flash" }
}
```

The `bookkeeper` section takes the same fields as `warden` — `provider`,
`model`, `baseUrl`, `apiKeyEnv`, `timeoutMs` — and, with no `provider` of its
own, borrows the Warden's base URL and key. Its timeout defaults to 30 s
(it runs after the narration, holding the commit open). Environment
overrides: `BOOKKEEPER_PROVIDER`, `BOOKKEEPER_MODEL`, `BOOKKEEPER_API_BASE`,
`BOOKKEEPER_API_KEY`, `BOOKKEEPER_TIMEOUT_MS`. Without a bookkeeper model,
warden behaves exactly as before — the Warden does its own bookkeeping
through tools.

### Offline / scripted runs

`--mock` takes a JSON array of scripted replies and never touches the
network — handy for smoke runs and demos:

```bash
pnpm start --mock '[
  { "content": null, "toolCalls": [{ "id": "c1", "name": "roll_dice",
      "args": "{\"expression\":\"1d20+3\",\"reason\":\"perception check\"}" }] },
  { "content": "You hear goblins in the reeds.", "toolCalls": [] }
]'
```

Scripted runs still use the real engine, tools, and save files — set
`WARDEN_SAVES_DIR` to keep them away from real campaigns. To exercise the
bookkeeper split offline, `--mock-bookkeeper '<json>'` scripts the second
model the same way.

### Web UI

`pnpm start --web` serves a browser client (dark table aesthetic, no build
step — static HTML/JS) and carries gameplay over a websocket: the same agent
loop and pipeline as the terminal surfaces, with engine events streamed to
the page. The browser picks a campaign on connect (resume a save or start
fresh) and accepts the same `/save`, `/facts`, `/summary`, `/help` commands
as the REPL.

```bash
pnpm start --web                      # http://127.0.0.1:3000
pnpm start --web --port 8080          # or PORT=8080
pnpm start --web --campaign <name>    # the browser auto-opens this campaign
pnpm start --web --host 0.0.0.0       # or WARDEN_HOST — listen on all interfaces
```

Phase 1 is single-player: one session per process, and all connected tabs
observe the same campaign. The wire contract lives in
`src/server/protocol.ts`; the gateway is just another frontend over the
engine (`src/server/gateway.ts`).

### Docker

```bash
docker compose up --build       # needs WARDEN_API_KEY in the environment or .env
```

Builds the image (node:24-slim, runs the same `tsx` entrypoint), maps
port 3000, and keeps campaigns on a named `warden-data` volume
(`/data/saves` inside the container). `WARDEN_API_KEY` passes through the
environment — it is never baked into the image. For a custom API endpoint,
set `WARDEN_API_BASE`/`WARDEN_MODEL` in the compose environment block.

## Develop

```bash
pnpm test        # vitest
pnpm typecheck   # tsc --noEmit (src + tests + experiments)
pnpm coverage    # vitest with v8 coverage
```

## Experiments

`experiments/` holds reproducible runs against a real model — tool tuning, the
per-turn prompt budget, and context growth over a long session — scored from
game state and the tool log rather than from prose. Results and dated reports
live beside the scripts; start with [experiments/README.md](experiments/README.md).
The first report, [liquid/lfm2.5-1.2b at a 64k window](experiments/reports/2026-12-09-lfm2.5-1.2b.md),
is where the `set_character` defaults and the honest forced round come from.
