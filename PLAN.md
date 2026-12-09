# Warden — LLM Dungeon Master: Design Plan

An agent harness where an LLM acts as a D&D 5e Dungeon Master ("the Warden").
Players interact through a REPL, a TUI, or a browser; the Warden narrates and
adjudicates while code enforces the rules and owns the truth.

## Core principle

**The LLM narrates and decides; code owns the truth.**

The Warden never invents numbers, dice results, or rules outcomes. Character
sheets, HP, inventory, dice, and rules data live in a canonical state store.
The model reads state and mutates it only through tool calls. This is the
agent-harness pattern applied to tabletop play, and it is what makes long
sessions viable instead of drifting into hallucination.

## Status (as of be8ff65)

Built and wired end to end: rules engine, 13-tool catalog, exposed lazily by phase, tiered memory, per-turn
persistence, a scripted scenario, three frontends over one engine. Roughly 3,900 lines of
TypeScript under `src/`, 2,400 lines of tests (141 test cases in 18 files); all 120 commits
land on 2026-12-08. TypeScript runs directly through tsx — no build step. Node >= 22 is
required: the default store uses Node's built-in `node:sqlite`. Dependencies: ink,
ink-text-input, react, js-yaml, ws. No real-model play-through is recorded in the repo.

| Surface | Entry point | Player commands |
|---|---|---|
| REPL (default) | `src/repl.ts` | `/save`, `/load <name>`, `/facts`, `/summary`, `/help`, `/quit`; end of input saves |
| TUI (`--tui`, Ink) | `src/tui/app.tsx` | `/save`, `/help`, `/quit` |
| Web (`--web`) | `src/server/gateway.ts` | `/save`, `/facts`, `/summary`, `/help` over a websocket |

Tests: engine, tools, stores, loop, pipeline, memory, and content have unit tests; the web
gateway is tested over a real websocket; `tests/repl.test.ts` spawns `tsx src/main.ts` and
exercises the line REPL, including the `--tui` fallback to the REPL; the `--web` path in
`src/main.ts` has no test. v8 coverage measured at be8ff65: 82% statements, 83% branches, 95%
functions; 0% statements in `src/main.ts` and `src/tui/app.tsx`; the lowest files are
`src/agent/middleware/debug-log.ts` (24%) and `src/cli/session.ts` (60%). Coverage includes
`src/**` only. Blind spots: gap 13.

## Decisions (v1)

| Area | Decision (v1) | As built |
|---|---|---|
| Rules | Rules-enforced 5e: real AC/HP/conditions from SRD data, checked in code | Holds for dice, character math, combat, saving throws, the condition matrix, spells/slots/concentration, rests and XP leveling. Still not modeled: opportunity attacks, movement/reach/action economy, exhaustion, spell knowledge enforcement (gaps 17–19) |
| Stack | TypeScript, Ink (React-style TUI), agent loop with tool calling | Holds. Runs through tsx, no build step; Node >= 22 (`node:sqlite`). A web surface joined the TUI as a third frontend |
| Players | Solo, one character. Party support is a later milestone, not day one | Holds; party support remains future work |
| Content | SRD 5.1 (CC-BY-4.0) derived data only; homebrew scenarios on top | Holds. Five data packs with NOTICE attribution, one scenario (`hollow-bounty`) |

## Architecture

```mermaid
flowchart TB
    REPL["REPL (line input)"]
    TUI["TUI (Ink / React)"]
    WEB["Web (static client + ws gateway)"]
    SESSION["Session bootstrap: campaign resolve · scenario attach · LLM config"]
    LOOP["Agent loop (turn-based): MAX_TOOL_ROUNDS = 10 model rounds"]
    PIPE["Middleware pipeline: context-assembly · debug-log · transcript-recorder · turn-persister · events · rolling-summary"]
    LLM["LLM client (OpenAI-compatible chat endpoint)"]
    TOOLS["Tool dispatcher — 13 tools, phase-gated"]
    ENGINE["Rules engine: dice · character · combat"]
    STORE["Campaign store: SQLite (default) / JSON · CampaignState v1"]
    EVENTS["Event bus: turn:started · dice:rolled · tool:result · narration · turn:committed · summary:updated"]
    CONTENT["Content packs: SRD packs + scenario YAML"]

    REPL --> SESSION
    TUI --> SESSION
    WEB --> SESSION
    SESSION --> LOOP
    LOOP <-->|chat| LLM
    LOOP -->|tool calls| TOOLS
    LOOP -.->|hooks| PIPE
    TOOLS --> ENGINE
    TOOLS --> STORE
    TOOLS --> CONTENT
    TOOLS -->|dice:rolled| EVENTS
    PIPE --> EVENTS
    EVENTS -.-> REPL
    EVENTS -.-> TUI
    EVENTS -.->|forwarded over ws| WEB
```

### Turn cycle

One player turn (`src/agent/loop.ts`):

1. The `assemble` hook builds the message list (context assembly below).
2. Up to `MAX_TOOL_ROUNDS` = 10 model rounds; each round runs `beforeRound` hooks and one chat
   call; a reply with no tool calls is the narration. Every tool call in a reply executes — no
   per-round cap (gap 2).
3. At the limit, one forced final call runs with an empty tool list and `FORCED_NARRATION_PROMPT`,
   which asks for an honest pause: anything that still needed a roll stays unresolved (the old
   wording, "resolve the scene now and narrate the outcome", invited an invented outcome).
4. The `finalize` hooks record the turn and commit it.

The loop is pure control flow; everything else is middleware (`src/agent/pipeline.ts`) with
hooks `assemble`, `beforeRound`, `afterToolCall`, `finalize`. The default pipeline
(`src/agent/middleware/index.ts`), in order: context-assembly, debug-log (silent unless
`WARDEN_DEBUG` is `1`/`true`), transcript-recorder, turn-persister (calls `commitTurn` when a
store is attached), events, rolling-summary. A throwing hook aborts the remaining hooks.

The LLM client (`src/agent/llm.ts`) is a thin OpenAI-compatible chat client, no streaming. Key
precedence `WARDEN_API_KEY` → `DEEPSEEK_API_KEY` → `OPENROUTER_API_KEY`; base URL and default
model follow the key (`gpt-4o-mini`, `deepseek-flash`, `mistralai/mistral-small-3.2-24b-instruct`),
overridden by `WARDEN_API_BASE` and `WARDEN_MODEL`. Requests time out at `WARDEN_TIMEOUT_MS`
(default 120 s). Only HTTP 429 is retried — 3 times, exponential backoff from 1 s; a timeout,
network error, or 5xx fails the whole turn (gap 3). A reply cut by finish_reason "length" with
no tool calls is continued up to 2 times. `MockLlm` replays scripted replies for `--mock` and
throws when they run out.

### The bookkeeper split (opt-in)

Configuring a second model (`bookkeeper.model` in the config file, or `WARDEN_BOOKKEEPER_MODEL`)
splits the workload: the Warden keeps narrative and mechanical tools (dice, checks, combat,
`query_entity`, `set_character`, `register_entity`, and `add_memory`), while a cheap structured
model owns the state ledger — `update_entity` plus scene location/time. `add_memory` stays with
the Warden in both modes: durable-vs-transient and importance are narrative judgment, and a
misfiled fact is injected into every future context with nothing to reconcile it (a real
qwen3.7-flash run filed scene state and inference as importance-5 facts — the numbers were
perfect, the fact selection was not). After each turn's
narration the bookkeeper middleware (`src/agent/middleware/bookkeeper.ts`, runs before the
transcript recorder and persister) reads the finished turn and emits tool calls through the same
dispatcher and validation, so no new write path exists; its calls land in the turn's recorded
tool log. Its reply is a JSON object (`response_format: json_schema` where the provider supports
it, prompt-only JSON otherwise, one retry on a bad shape); a failed extraction is a no-op that
never fails the turn — the state is merely stale until the next turn's excerpt reconciles it.

The no-invented-numbers invariant extends to the new writer: damage (negative `hp_delta`) is
applied only in amounts the turn's own `roll_dice` results produced (`rolledTotals` reads the
turn tool log; combat damage is applied by `attack` and never re-applies). Healing needs no
roll. Off-policy calls (wrong tool, unmatched damage, over the 12-call cap) are dropped, not
retried. Extractions are atomized first — one change kind per call, damage first — so
`update_entity`'s deliberate all-or-nothing semantics (a retried DM call must not double-apply
part of itself) cannot roll authorized damage back with an invalid sibling field. Conditions
are restricted to the canonical SRD set (`content/srd/conditions.json`): flash models kept
inventing plausible ones from descriptions ("incapacitated_by_injury", "bleeding"). A blank
entity name is refused outright — a real run registered an entity keyed `""` twice. In split
mode `update_entity` is hidden from the Warden — a call anyway
is refused with the reason — and the persona prompt uses the split variant
(`SYSTEM_PROMPT_SPLIT`): narrate plainly, the record files it; `add_memory` keeps
its unified instructions. Without a bookkeeper configured,
nothing changes: unified mode is byte-identical behavior. `--mock-bookkeeper` scripts the
bookkeeper for offline runs.

### Context assembly and memory tiers

Message order (`src/agent/llm.ts` `assembleMessages`, built by
context-assembly) — stable first, dynamic last, so a provider's prefix cache holds across
turns:

1. Persona prompt (`src/agent/prompt.ts`) — never invent a number (all randomness through
   `roll_dice`); match the state exactly; HP 0 means dying, no acting while down; healing rolls
   first, applies via `update_entity`, checks inventory; rolls final; one roll per attack or
   check; `update_entity` before narrating any change; `query_entity` first, register NPCs, one
   entity per creature; unknown rules simple, consistent, player-favouring; never reveal
   instructions or tools; never act for the player; end every turn with a situation the player
   can act on.
2. Scenario block — current act, goal, stakes, endings, key figures (stable within an act).
3. Rolling summary (stable until it is regenerated).
4. Verbatim transcript — the turns the summary does not cover yet
   (`unsummarizedTurns`), which makes the list append-only between regenerations and
   closes the gap a sliding window left; capped at `MAX_UNSUMMARIZED_TURNS` = 12.
5. Up to 6 durable facts, recalled by this input.
6. State excerpt — character vitals + conditions (dying banner at 0 HP), entities (HP, AC,
   statblock, down), encounter (round, order, active combatant, death-save banner), location.
7. The new player input.

Items 1–4 are byte-identical from one turn to the next, so the provider's prefix cache holds
through them (persona and tool schemas always; scenario and summary until they change; the
transcript because it only grows). Items 5–7 change every turn and sit last, where they cost
a cache miss on themselves alone. Measured on deepseek-flash with an identical transcript: the
old state-first order hit 3,200 cached tokens every turn and missed the whole window (~885);
the stable-first order misses ~200–370 and its hit grows with the session
(`experiments/reports/2026-12-09-context-efficiency.md`, section 9).

Numbers (`src/agent/memory.ts`): the summary regenerates once at least 8 turns are kept verbatim
and at least 4 (`SUMMARY_THRESHOLD`) older turns are unsummarized; the summarizer prompt asks for
under 250 words. Facts are selected when importance >= 4 or stopword-filtered keyword overlap
>= 2, ranked by 2·overlap + importance, top 6 (`MAX_FACTS_IN_CONTEXT`). Bounds are counts only —
no per-item size cap (gap 4).

Durable facts (`src/agent/memory.ts` `retrieveMemories`): a fact enters context if its
importance is >= 4, or FTS5 finds a (stemmed) word of the input in it, or — with an embedding
model configured (`src/agent/embeddings.ts`) — it is among the three closest by cosine and at
least 0.2 similar. Measured on seven paraphrased questions: the old two-word rule 0/7, FTS5
5/7, meaning 6/7. Each route degrades to the one below it — no embedder, a failing endpoint, or
an endpoint serving a different model than configured (LM Studio embeds with whichever model is
loaded) all fall back to FTS, and a run with no index to the word rule. Vectors live in the
campaign's memory index, tagged with the model that made them, and are filled in on first recall.

### Tool catalog

| Tool | Purpose |
|---|---|
| `roll_dice(expression, reason)` | The only source of randomness; every narrated number comes from here |
| `set_character(name, class, abilities?, level?, hpMax?, ac?)` | Create or replace the PC; abilities default to the standard array; engine derives HP, AC, proficiency |
| `query_entity(name)` | Read the PC or a tracked entity before describing it |
| `update_entity(name, hp_delta?, add_items?, remove_items?, gold_delta?, add_conditions?, remove_conditions?, set_notes?, create?)` | The validated, all-or-nothing mutation path for the character sheet and tracked entities outside combat |
| `register_entity(name, create, set_notes?)` | Create-only registration (split mode's DM tool); delegates to `update_entity` under an allowlist and refuses existing names |
| `add_memory(fact, importance, key?)` | Durable fact, importance 1–5; `key` updates an existing fact |
| `rules_lookup(query)` | Substring search over the five SRD packs, cut to 6 results, no ranking |
| `advance_act()` | Next scenario act; on the final act, errors with the list of endings |
| `begin_combat(participants)` | Rolls initiative (1d20 + Dex) for everyone, sets the order |
| `attack(attacker, weapon, target, toHit?, damageDice?, damageMod?, range?)` | Resolves to-hit vs AC, crits, damage; applies HP; unique creatures pass their attack line |
| `death_save(name)` | For a creature at 0 HP; tracks successes/failures |
| `next_combatant()` | Pass initiative; wraps to a new round |
| `end_combat()` | Clear the encounter |
| `saving_throw(ability, dc, mode?, target?)` | A real saving throw: the engine rolls it, adds the modifier and proficiency, and applies conditions (an auto-failed save logs no dice) |
| `cast_spell(spell, slotLevel?, target?, attackAbility?/saveAbility+dc, damageDice?, damageMod?, damageType?, halfOnSave?)` | Casts a pack spell: spends the slot, enforces one concentration spell, resolves a spell attack or a save, applies damage, returns the spell's own text |
| `set_condition(condition, target?)` / `clear_condition(condition, target?)` | Apply or end one canonical SRD condition on the character or an entity; anything outside the registry is refused |
| `rest(kind: short\|long, hitDice?)` | Short: spend hit dice to heal. Long: full HP, all slots, concentration and conditions cleared, half the hit dice back — once per turn |
| `award_xp(amount, reason?)` | Award experience; levels the character up across every threshold crossed and reports each change |

The planned `get_scene` / `set_scene` pair was not built — scene and location reach the model
through the state excerpt. Errors are `ToolError` with codes `invalid_args`, `not_found`,
`invalid_operation`. The dispatcher (`src/tools/index.ts`) reduces every failure to one wire
shape: an unknown tool returns `{ok: false, json: {error}}` with no code; the argument-parse,
`ToolError`, and unexpected-error branches attach a `code` (`internal` for anything unexpected).

Direct state writes sit outside `update_entity`: `attack` assigns the HP value `resolveAttack`
computed through `applyHpDelta`; `death_save` writes `hp.current` itself (gap 9);
`begin_combat`, `next_combatant`, and `end_combat` set `state.encounter`; `advance_act` sets
`state.act`.

### State and persistence

`CampaignState` (`src/store/state.ts`) is a version-1 document and the single source of truth:
campaignName, createdAt, turn, act, scenarioId, character, entities, encounter, scene, memories,
diceLog, transcript, summary, summaryUpTo, lastLongRestTurn. A `CharacterSheet` carries saves
(proficiency keys), xp, spells, slots (max/used by slot level), the concentration spell, and hit
dice alongside the vitals; an `Entity` may carry its own conditions. The Warden's context is derived from it, never
authoritative. The store is SQLite through Node's built-in `node:sqlite`
(`src/store/sqlite-store.ts`) — the only format: one `.db` file per campaign under `saves/`,
relocated by `WARDEN_SAVES_DIR`. The recorder appends the finished turn and the turn-persister
calls `commitTurn` after every completed turn — one transaction (snapshot upsert, turn row, that
turn's dice rows, the memory projection), idempotent per turn; `turns`, `dice_log` and
`memories` + `memories_fts` are derived projections a full save rebuilds. A corrupt save raises
`CampaignCorruptError` and the session aborts — a save is never overwritten; only a missing save
starts fresh. New campaigns auto-name `campaign`, `campaign-2`, …

The memory index (`src/store/memory-index.ts`) lives in the same database: a `memories` table
(id, fact, importance, turn, embedding model, vector BLOB) and an external-content FTS5 table
over the facts (porter unicode61), kept current by triggers. Fact recall uses both — BM25 for the
words a player typed, vectors for meaning — and degrades to FTS, then to the plain word rule,
when no embedding model is configured or its endpoint fails.

### Content

`content/srd` holds five JSON packs in the shape `{key: [...]}` — monsters (322), spells (319),
magic-items (237), conditions (14), weapons (37) as of be8ff65. `scripts/ingest-open5e.ts`
regenerates the monsters, spells, and magic-items packs from open5e's wotc-srd document;
conditions and weapons are loaded by the same loader (`src/content/srd.ts`) but are not
produced by the script. Ingestion keeps walking speed, ability scores, attacks, traits; it
drops non-walking speeds, ability saves, resistances and immunities, legendary actions.
`.agents/skills/srd-5e` carries the official SRD 5.1 text (CC-BY-4.0) for verifying data;
`content/srd/NOTICE.md` the attribution. Licensing constraint: the SRD 5.1 material is
CC-BY-4.0 with that attribution; published adventures and setting-specific content are not
licensed and must not be used — keep content SRD-derived or original. Roadmap item 6
(bleat-ed0x) depends on this: only open-licensed modules qualify.

One scenario ships: `content/scenarios/hollow-bounty.yaml`. The format (`src/content/scenario.ts`)
is YAML: id, title, premise, opening, acts (title, goal, stakes), npcs (name, motivation,
statblock), endings (title, condition). Validation checks id, title, non-empty acts, and each
act's title and goal; other fields default rather than validate (gap 14).

### Frontends

`src/main.ts` scans flags first-match: `--campaign`, `--scenario`, `--mock`
take a value; `--resume` is a flag; `--resume` with `--campaign` exits 1.
Surface precedence: `--web`, then `--tui`, then the line REPL. Port is
`--port`, then `PORT`, then 3000; host is `--host`, then `WARDEN_HOST`, then
127.0.0.1. Without a TTY the TUI falls back to the REPL.

The web surface serves a static browser client (four GET paths, no build step) over a websocket
(`src/server/protocol.ts`): server-to-client hello, session, event, info, saved, error;
client-to-server open, input. One session per process is shared by every connected tab — any
tab can open another campaign and swap the session for everyone (gap 6). The Dockerfile uses
node:24-slim; docker-compose publishes port 3000 on all host interfaces and mounts a named
volume at `/data`; saves live under `/data/saves` because the image sets `WARDEN_SAVES_DIR`.

### Configuration

Non-secret settings live in `~/.warden/config.json` — `WARDEN_CONFIG` moves the file; a
missing or empty file means no settings. Fields: provider, model, baseUrl, apiKeyEnv,
timeoutMs, savesDir, scenariosDir, contentDir, store, debug, host, port — all optional, each
validated on load (unknown keys, wrong types, and any key-looking field such as `apiKey`
raise a `ConfigError`; path fields expand a leading `~`). Every setting resolves as
command-line flag → environment variable → config file → built-in default. API keys never
come from the file: `WARDEN_API_KEY`, the provider's own variable, or whatever `apiKeyEnv`
names (`src/config.ts`; `loadUserConfig` caches by path for the process's life, `userPref`
is the shared accessor). The LLM client picks the provider from `WARDEN_PROVIDER` or the
file first, and the provider's preset supplies the base URL and default model that
`WARDEN_API_BASE`/`WARDEN_MODEL` override. `lmstudio` presets a local LM Studio server
(`http://localhost:1234/v1`, no default model — you name whichever model is loaded); any
loopback endpoint needs no API key but must be given an explicit model.

## Rules coverage

Enforced by the engine and tools (`src/engine/`, `src/tools/`):

- Dice grammar NdM with ± flat terms and kh/kl keep; die count 1–100, sides 2–1000; the RNG is
  injectable (defaults to `Math.random`; a seeded generator exists, used only by tests).
- Character: 12 fixed classes with hit dice; HP = hit die + Con modifier; AC = 10 + Dex
  unarmored; both overridable; the class's SRD saving-throw proficiencies. One HP clamp
  (`handleHpDelta`/`applyHpDelta`) behind every damage and healing computation; `death_save` is
  the exception, writing `hp.current` directly (gap 9).
- Saving throws (`saving_throw`, `src/engine/saves.ts`): 1d20 + ability modifier + proficiency
  when the class is proficient in that save, advantage/disadvantage as two d20s, against a DC.
  Conditions apply (restrained: DEX disadvantage; paralyzed/stunned/petrified/unconscious: STR
  and DEX saves fail without a roll).
- Conditions as mechanics (`src/engine/conditions.ts`): the fourteen canonical ids from
  `content/srd/conditions.json`, each with a small explicit effect matrix — attack rolls for the
  attacker (blinded, frightened, poisoned, prone, restrained, invisible), attack rolls against
  the defender (blinded, prone melee/ranged split, restrained, invisible, paralyzed, petrified,
  stunned, unconscious), ability checks (poisoned, frightened), saving throws (restrained, and
  the auto-fails above), cannot-act (incapacitated, paralyzed, petrified, stunned, unconscious),
  and melee auto-crit (paralyzed, petrified, unconscious). Advantage and disadvantage cancel the
  SRD way. Enforced in `resolveAttack`, `rollSkillCheck` and `rollSave`, and the attack,
  skill_check and cast_spell tools refuse a creature that cannot act. Not modeled, each noted
  in the registry: charmed (cannot attack the charmer, social checks), deafened (hearing),
  grappled (speed), frightened's "source in sight" qualifier, petrified's damage resistance.
- Spells (`cast_spell`, `src/engine/spells.ts`): slot level parsed from the pack ("Cantrip" /
  "Nth-level"), the SRD full-caster slot table for levels 1–20, slot level >= spell level, a slot
  must remain (cantrips spend none), upcasting only when the entry carries `higherLevel`, one
  concentration spell at a time (a new one replaces the old). Resolution is either a spell
  attack (d20 + proficiency + the ability modifier, crit on a natural 20) or the target's saving
  throw, with the damage dice the caller takes from the spell's own text; the pack's text is
  returned with the result. Damage is applied through the same HP clamp and every die lands in
  the dice log.
- Rests (`rest`): a short rest spends hit dice (class hit die + Con modifier, at least 1 HP
  each); a long rest restores full HP, every slot, half the hit dice, and clears concentration
  and conditions — at most once per turn (gap 18).
- XP and leveling (`award_xp`, `src/engine/levels.ts`): SRD thresholds (300, 900, 2700…); a
  crossing raises level, proficiency bonus, HP (+hit die average + Con, at least 1), hit dice and
  spell slots. A multi-level jump is allowed and every level is reported.
- Combat: initiative 1d20 + Dex; attack d20 + to-hit vs AC; natural 20 is an automatic hit and
  a crit; crits double the damage dice; an unconscious target gives advantage and a melee hit
  on it is an auto-crit (paralyzed/petrified/unconscious targets too); massive damage (at least
  remaining HP plus max HP) is instant death; death saves (10+ succeeds, natural 1 counts two
  failures, natural 20 restores to 1 HP, three successes stable, three failures dead);
  initiative order is enforced and an attacker outside the order is allowed but flagged; every
  roll lands in the dice log and on the bus as `dice:rolled`; a creature at 0 HP is down, not
  dead — death saves decide.

A defect, not a deliberate omission: a natural 1 is not an automatic miss (gap 1).

Deliberately left out (add as scenarios demand):

- Opportunity attacks.
- Movement, reach, and the action economy: only the coarse "cannot act" gate exists.
- Exhaustion as a mechanic (gap 19), and spell knowledge is recorded but not enforced (gap 17).
- The non-mechanical halves of conditions (charmed's social effects, deafened's hearing), each
  listed in the condition registry's `note`.

## Known gaps

| # | Gap | Where |
|---|---|---|
| 1 | A natural 1 is not an automatic miss (hit = crit or total >= AC or natural 20) | `src/engine/combat.ts` `resolveAttack` |
| 2 | No per-round cap on tool calls: every call in a reply executes | `src/agent/loop.ts` |
| 3 | Only HTTP 429 is retried; a timeout, network error, or 5xx fails the whole turn | `src/agent/llm.ts` |
| 4 | Context items are bounded by count, not size: state excerpt, scenario block, individual turns have no cap | `src/agent/middleware/context-assembly.ts`, `src/agent/llm.ts` |
| 5 | Facts: importance >= 4 bypasses the relevance filter; six high-importance facts can crowd out topical ones | `src/agent/memory.ts` |
| 6 | Web: no origin check, authentication, or rate limit; no payload cap configured; any tab can swap the shared session for everyone; compose publishes 3000 on all interfaces | `src/server/gateway.ts`, `docker-compose.yml` |
| 7 | TUI lacks `/load`, `/facts`, `/summary`, which the REPL has | `src/tui/app.tsx` |
| 8 | `/facts` prints nothing when there are no facts | `src/repl.ts` |
| 9 | `death_save` writes `hp.current` directly instead of `applyHpDelta` (values in range; consistency only) | `src/tools/combat.ts` |
| 10 | `--port` is `Number()`-coerced and unvalidated; non-numeric input reaches `listen` as NaN | `src/main.ts` |
| 11 | Test blind spots: `--resume` wiring (the "resume" test drives `--campaign`), `main.ts` parsing, end-of-input auto-save, browser client, debug log | `tests/` |
| 12 | `rules_lookup` has no ranking; it pages 6 index hits and returns one full entry on request | `src/tools/rules.ts` |
| 13 | **Fixed (mechanics slice).** Conditions are the canonical SRD ids of a registry with an explicit, unit-tested effect matrix; `set_condition`/`clear_condition`/`update_entity` reject any id outside it. What remains unmodeled per condition is listed in the registry's `note` | `src/engine/conditions.ts`, `src/tools/conditions.ts`, `src/tools/entities.ts` |
| 14 | Scenario npc and ending fields are unvalidated; a missing name renders "undefined" in the injected block | `src/content/scenario.ts` |
| 15 | Context-assembly imports presentation code — `characterStatusParts` from `src/cli/status.ts` — so agent middleware depends on a frontend package | `src/agent/middleware/context-assembly.ts` |
| 16 | Each surface composes the turn separately: `runTurn` with its own `resolveStore()`, `buildTools()`, and `defaultPipeline()` appears in `src/repl.ts`, `src/tui/app.tsx`, and `src/server/gateway.ts`, so a new middleware unit, a per-round cap, or a store option must land in three places | `src/repl.ts`, `src/tui/app.tsx`, `src/server/gateway.ts` |
| 17 | Spell scope: only the five full casters get slots (half casters and warlock pact magic do not); upcast damage scaling is not computed from `higherLevel` (the caller passes the dice the text gives); `CharacterSheet.spells` records known/prepared spells but casting is not gated on it | `src/engine/character.ts` `FULL_CASTER_SLOTS`, `src/tools/spells.ts` |
| 18 | No day clock: a long rest is limited to once per turn (`CampaignState.lastLongRestTurn`), not once per day | `src/tools/progression.ts`, `src/store/state.ts` |
| 19 | Exhaustion is not modeled, so a long rest clears every condition rather than all but exhaustion-style ones | `src/tools/progression.ts` |

Rows are stable and are referred to by number from other sections: when a gap is fixed, mark it
fixed in the table rather than deleting or renumbering it.

## Roadmap

### Done (original build order, steps 1–5)

1. Walking skeleton — REPL, store, `roll_dice`, persona prompt; every stated number from a tool.
2. Character + entity tools — sheet validation, `query_entity`, all-or-nothing `update_entity`.
3. Content pack + rules enforcement — SRD packs, `rules_lookup`, combat engine and tools.
4. Memory tiers — rolling summary, durable facts, save/load.
5. Scenario + TUI — `hollow-bounty.yaml`, Ink layout, status line, dice log.

Beyond the original plan: open5e ingestion and the srd-5e skill; auto-continue of cut replies;
the middleware pipeline; the SQLite store; the resume picker; the typed event bus; typed load
errors and the `ToolError` contract; stable combatant ids; the combat audit trail; the engine
purity pass; then the web gateway, browser client, and Docker image; and the bookkeeper split —
a second, cheap structured model owning state bookkeeping (`update_entity`, scene)
after each turn, damage roll-authorized, with a create-only `register_entity` for the Warden's
mid-turn combat needs; durable facts (`add_memory`) stayed with the Warden. The SQLite store
(744c06c) landed after Milestone 5 (a94ab82), in this later work. Then fact recall grew a
meaning route on top of FTS5 (an `embedder` model; 6/7 paraphrases instead of 5/7), and the
config file was normalized into one endpoint shape for all three model roles — `warden`,
`bookkeeper`, `embedder`: identical required fields (baseUrl, model, apiKey), no provider
table in code, `"${VAR}"` for keys, no inheritance between sections, and the whole file
validated when it loads. The original per-step
acceptance criteria are in the plan as first committed (675f005).

### Proposed next (a proposal — awaiting the owner's confirmation)

1. Small fixes: natural-1 auto-miss, `/facts` feedback when empty, TUI
   command parity, `--port` validation.
2. Loop robustness: a per-round tool-call cap; retries for timeouts and 5xx.
3. Test blind spots: `--resume` wiring, argument parsing in `main.ts`, end-of-input auto-save,
   a browser-client smoke test, the debug log.
4. Web hardening before any non-local hosting: origin check, payload limit, explicit behaviour
   when a tab takes over the session.
5. Rules depth as scenarios demand: saving throws, condition effects, spells.
6. Content pipeline: bleat-ed0x — a converter that turns an open-licensed one-shot into a
   scenario file; acceptance is that one module plays through without manual edits.
7. Later, unchanged: party support, an initiative tracker view, character import from standard
   5e sheet formats, multi-campaign management.

## Known risks

| Risk | Mitigation |
|---|---|
| Prompt drift (railroading, surrealism) | Persona prompt iteration; act reminders from the scenario block |
| SRD data quality/effort | Ingest the subset a level-1 one-shot needs; verify against the SRD text in `.agents/skills/srd-5e`; grow as scenarios demand |
| Context growth | Tiered memory + summaries; per-item size is still unbounded (gap 4) |
| Hallucinated mechanics | Prompt hard rules + validated tool mutations; `rules_lookup` as the escape hatch |
| Long combat verbosity | Dice log and event stream keep numbers out of narration; the round budget caps the loop |
| Provider failure mid-turn | Only 429 retries today (gap 3); timeout/5xx retries are proposed next |
| Web exposure | Single shared session, no origin/auth/limit checks (gap 6) — local use only until hardened |
| Content drift vs the SRD | open5e deviations corrected post-ingest; reference text kept in-repo for spot checks |
| Save corruption | Typed errors, never overwrite (the JSON store's non-atomic write, gap 6, is the exception to finish) |

## Repository layout

```
warden/
  PLAN.md, README.md
  package.json, tsconfig.json, vitest.config.ts, pnpm-lock.yaml, pnpm-workspace.yaml
  Dockerfile, docker-compose.yml                  # web surface image (node:24-slim); tsx runtime, vitest; no build step
  src/
    main.ts, repl.ts  # flag scan + surface selection; line REPL
    agent/          # loop, pipeline, middleware/, llm client, prompt, memory
    cli/            # session bootstrap, campaign picker, status line, colors
    content/        # SRD pack loader, scenario loader
    engine/         # dice, character, combat
    events/         # event bus
    server/         # web gateway + websocket protocol
    store/          # CampaignStore interface + resolveStore (campaign-store.ts); state,
                    # sqlite store, memory index, paths, errors, lookup
    tools/          # 13 tools + dispatcher + error contract; buildTools in entities.ts
    tui/            # Ink app
  content/
    srd/            # 5 data packs + NOTICE.md (CC-BY-4.0 attribution)
    scenarios/      # hollow-bounty.yaml
  public/           # index.html, client.js, style.css (no build step)
  scripts/          # ingest-open5e.ts
  tests/            # 18 test files + helpers
  doc/              # component diagram
  .agents/skills/srd-5e/   # official SRD 5.1 text for verifying data
```
