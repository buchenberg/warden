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

Campaigns save in real time (each turn is durable the moment the Warden
finishes speaking). By default that is `saves/` as SQLite — one `.db` file per
campaign, nothing to install. Set `DATABASE_URL` and every campaign lives in
a shared PostgreSQL database instead (the cloud deployment does), with the
same guarantees behind the same `CampaignStore` interface. Corrupt or
unreadable saves abort instead of being overwritten; only a
missing save starts a fresh campaign. The store also carries each campaign's
memory index (full-text search and fact vectors, see *Fact recall*).

REPL commands: `/save`, `/load <name>`, `/facts` (durable memories),
`/summary` (the rolling story summary), `/help`, `/quit`.

The Warden talks to any OpenAI-compatible chat API with tool calling. It is
configured entirely by `~/.warden/config.json`, whose `warden` section names
the server, the model and the key:

```json
{ "warden": { "baseUrl": "https://api.deepseek.com/v1",
              "model": "deepseek-flash", "apiKey": "${DEEPSEEK_API_KEY}" } }
```

`apiKey: ""` sends no `Authorization` header, which is what a local LM Studio,
Ollama or llama.cpp server wants. Rate-limited (429) replies retry up to
three times with backoff.

### Fact recall

Durable facts (`add_memory`) come back into context by importance, by words,
and — when an embedding model is configured — by meaning. Each route covers
the one below it, and a turn never breaks on recall:

| route | how | needs | seven paraphrased questions |
|---|---|---|---|
| words | full-text search over the facts, stemmed and relevance-ranked (FTS5 on SQLite, tsvector on Postgres): one shared word is enough | the campaign database — nothing to install | 5/7 |
| meaning | the three nearest facts by cosine similarity, ≥ 0.2 | an embedding model | 6/7 |
| ~~two shared words~~ | the original rule, only when there is no index at all | — | 0/7 |

Meaning is what makes a paraphrase work: "am I hurt?" shares no stem with
"Kael took 4 damage". Add an `embedder` section with its own `baseUrl` and
`model` — a local server is fine and often right: a 500 MB embedding model
can serve a hosted Warden. `experiments/recall.ts` measures all three routes.

```json
{
  "warden": { "baseUrl": "https://api.deepseek.com/v1", "model": "deepseek-flash",
              "apiKey": "${DEEPSEEK_API_KEY}" },
  "embedder": { "baseUrl": "http://localhost:1234/v1",
                "model": "text-embedding-nomic-embed-text-v2-moe" }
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
| `bookkeeper` | endpoint object | the state-bookkeeping model |
| `embedder` | endpoint object | the embedding model for semantic fact recall |
| `savesDir` | non-empty string | where campaigns save (a leading `~` expands to your home) |
| `scenariosDir` | non-empty string | where scenario YAML lives (`~` expanded) |
| `contentDir` | non-empty string | where the SRD packs live (`~` expanded) |
| `debug` | boolean | trace the turn cycle to stderr |
| `host` | non-empty string | web surface bind address |
| `port` | integer 1–65535 | web surface port |

The three model sections share one shape, and it is the whole contract — no
provider table lives in code, so any OpenAI-compatible server works. Every
field is required in every section that exists:

| Field | Type | Meaning |
|---|---|---|
| `baseUrl` | non-empty string | the endpoint, e.g. `https://api.deepseek.com/v1`; `http://localhost:1234/v1` for LM Studio |
| `model` | non-empty string | the model id sent there |
| `apiKey` | string | sent as a bearer token; `""` means no key. `"${VAR}"` is replaced with that environment variable |

`"${VAR}"` is the one indirection: it is substituted when the file loads and
never written back, so `"apiKey": "${DEEPSEEK_API_KEY}"` keeps the file free
of the secret while a literal key still works. A reference to an unset
variable is an error naming it, not a silent empty key. (There is no `.env`
file — set the variable in your shell.)

All three sections are required — there is no "off" state and no substitute:
a session without a bookkeeper would silently fall back to the Warden doing
its own bookkeeping, which is exactly the drift the split exists to prevent.
A section that is present but incomplete is an error naming the missing
fields, and nothing is inherited from another section — if the embedder runs
on the same server as the Warden, it says so with its own three fields.
Timeouts are built in (120 s for the Warden, 30 s bookkeeper, 20 s embedder)
and are not configurable.

The file is validated when it loads, before any surface starts, so a broken
or incomplete config exits with a message naming the section and field rather
than failing mid-turn. `WARDEN_CONFIG` may point at a different file — that
is the only environment variable the config reads.

```json
{
  "warden": { "baseUrl": "https://api.deepseek.com/v1", "model": "deepseek-flash",
              "apiKey": "${DEEPSEEK_API_KEY}" },
  "embedder": { "baseUrl": "http://localhost:1234/v1",
                "model": "text-embedding-nomic-embed-text-v2-moe", "apiKey": "" },
  "savesDir": "~/dnd/saves",
  "port": 8080
}
```

A local LM Studio server — its model must be named, because it serves
whichever model you loaded:

```json
{ "warden": { "baseUrl": "http://localhost:1234/v1", "model": "liquid/lfm2.5-1.2b", "apiKey": "" } }
```

### The bookkeeper split (optional)

Mixing narration and bookkeeping in one context is where DM models drift.
A second, cheap model is required — the config file's `bookkeeper` section —
and warden splits the workload: the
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
  "warden": { "baseUrl": "https://api.deepseek.com/v1", "model": "deepseek-flash",
              "apiKey": "${DEEPSEEK_API_KEY}" },
  "bookkeeper": { "baseUrl": "https://api.deepseek.com/v1", "model": "qwen/qwen3.7-flash",
                  "apiKey": "${DEEPSEEK_API_KEY}" }
}
```

The `bookkeeper` section takes exactly the same three required fields as
`warden` — repeating the server and key when it uses the same one, as above
with DeepSeek, or naming a different provider outright. Its timeout is built
in at 30 s (it runs after the narration, holding the commit open).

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

One process hosts many campaigns: each socket binds to the campaign it
opens, turns serialize within a campaign, and idle sessions (30 min) are
evicted and reload from the store on reopen — every turn is already
durable. Set `WARDEN_ACCESS_TOKEN` to require a table token before any
socket is admitted (the browser prompts for it; unset means open access,
which is only sensible on localhost). `GET /healthz` reports what the store's
probe says — a writable saves dir for SQLite, a reachable server (schema
included) for Postgres — 200 or 503; that is the container probe. The
wire contract lives in `src/server/protocol.ts`; the gateway is just
another frontend over the engine (`src/server/gateway.ts`).

### Docker

```bash
export WARDEN_ACCESS_TOKEN=$(openssl rand -hex 16)
export DEEPSEEK_API_KEY=... OPENROUTER_API_KEY=...
docker compose up --build          # http://localhost:3000
```

Builds the image (node:24-slim, non-root, runs the same `tsx` entrypoint) and
maps port 3000. Without `DATABASE_URL` the container keeps campaigns on a
named `warden-data` volume (`/data/saves`); point `DATABASE_URL` at a
PostgreSQL server (with the pgvector extension) and it uses that instead. The cloud config template
(`config/config.cloud.json`, baked into the image) names the models —
deepseek-flash as the Warden, qwen/qwen3.7-flash as the bookkeeper,
qwen/qwen3-embedding-8b via OpenRouter for semantic recall — with every
key a `${VAR}` reference resolved from the container environment, so no
credential is ever baked in. To use different models, mount your own
config file and point `WARDEN_CONFIG` at it.

### Deploying to Azure

`scripts/deploy-azure.sh` provisions everything in one idempotent pass —
resource group, ACR (with a cloud build of the image), an Azure Database
for PostgreSQL Flexible Server (Burstable B1ms) with the `warden` database
and pgvector enabled, and the Container App itself via
`scripts/azure/containerapp.arm.json` (one replica, WebSocket ingress,
`/healthz` liveness and readiness, `DATABASE_URL` as a secret). Campaigns,
turns and the memory index (tsvector + pgvector) all live in Postgres, so
the app needs no mounted disk. First run:

```bash
export DEEPSEEK_API_KEY=... OPENROUTER_API_KEY=...
export WARDEN_PG_PASSWORD=...        # your choice; min 8 chars, 3 of upper/lower/digit/special
export WARDEN_ACCESS_TOKEN=$(openssl rand -hex 16)
bash scripts/deploy-azure.sh
```

The script prints the app URL and the access token; keep the token —
the WebSocket endpoint rejects connections without it (close code 4401).
The PG password is needed on every re-run (the server is only created
once; the password is never retrievable from Azure). On re-runs pin the
resource names the first run created, or the SHA-derived defaults will
provision duplicates:

```bash
export AZURE_ACR=wardenacr... AZURE_PG=warden-pg-...
```

CI/CD: pushes to `main` redeploy via
[.github/workflows/deploy-azure.yml](.github/workflows/deploy-azure.yml).
It needs five repo secrets — `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`,
`WARDEN_ACCESS_TOKEN`, `WARDEN_PG_PASSWORD`, and a service principal in
`AZURE_CREDENTIALS`, created once with Contributor rights on the
resource group:

```bash
az ad sp create-for-rbac --name warden-deploy \
  --role Contributor \
  --scopes $(az group show --name rg-warden --query id -o tsv) \
  > sp.json
# azure/login expects clientId/clientSecret/tenantId, but az emits
# appId/password/tenant — remap before setting the secret:
node -e 'const s=require("fs").readFileSync("sp.json","utf8");
  const {appId,password,tenant}=JSON.parse(s);
  require("fs").writeFileSync("creds.json",JSON.stringify(
    {clientId:appId,clientSecret:password,tenantId:tenant}))'
gh secret set AZURE_CREDENTIALS < creds.json
```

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
