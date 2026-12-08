# Warden — LLM Dungeon Master: Design Plan

An agent harness where an LLM acts as a D&D 5e Dungeon Master ("the Warden").
Players interact through a REPL/TUI; the Warden narrates and adjudicates while
code enforces the rules and owns the truth.

## Core principle

**The LLM narrates and decides; code owns the truth.**

The Warden never invents numbers, dice results, or rules outcomes. Character
sheets, HP, inventory, dice, and rules data live in a canonical state store.
The model reads state and mutates it only through tool calls. This is the
agent-harness pattern applied to tabletop play, and it is what makes long
sessions viable instead of drifting into hallucination.

## Decisions (v1)

| Area | Decision |
|---|---|
| Rules | Rules-enforced 5e: real AC/HP/conditions from SRD data, checked in code |
| Stack | TypeScript, Ink (React-style TUI), agent loop with tool calling |
| Players | Solo, one character. Party support is a later milestone, not day one |
| Content | SRD 5.1 (CC-BY-4.0) derived data only; homebrew scenarios on top |

## Architecture

```
┌─────────────────────────── TUI (Ink) ───────────────────────────┐
│  narration pane │ status line (HP, AC, location, act) │ dice log │
└──────────────────────────────┬──────────────────────────────────┘
                               │ player input / warden output
┌──────────────────────────────┴──────────────────────────────────┐
│  Agent loop (turn-based)                                        │
│  context assembly: persona prompt + scene + summary + facts     │
│  tool-call budget per turn, bounded narration                    │
└──────┬───────────────────────────────────────────────────────┬──┘
       │ tools                                                  │ LLM
┌──────┴───────────────┐                          ┌────────────┴───┐
│  Rules engine + state │ ◄── mutation via tools ── │  the Warden   │
│  store (TypeScript)   │                          │  (LLM agent)  │
└──────┬───────────────┘                          └────────────────┘
       │ data
┌──────┴───────────────────────────────────────────────────────────┐
│  Content packs: content/ (SRD monsters, spells, items,            │
│  conditions) + scenario.yaml (acts, scenes, encounters, endings)  │
└──────────────────────────────────────────────────────────────────┘
```

### Agent loop

1. Assemble context: persona/system prompt, current scene state, rolling
   summary, recent transcript, retrieved durable facts.
2. Player input goes in as the user turn.
3. Warden may call tools (roll dice, look up rules, read/mutate state) up to
   a per-turn budget.
4. Warden produces narration. Hard rules in the system prompt: never state a
   number a tool didn't produce; end each turn with a clear situation and an
   implicit prompt for action.

### Tool suite (the DM's screen)

| Tool | Purpose |
|---|---|
| `roll_dice(expression, reason)` | Real RNG; Warden must narrate actual results |
| `rules_lookup(topic)` | Search SRD data: conditions, spells, actions, mechanics |
| `query_entity(name)` | Read character sheet, NPC state, or world fact |
| `update_entity(name, patch)` | Mutate HP, inventory, status; validated by rules engine |
| `get_scene()` / `set_scene(...)` | Current location, present NPCs, active encounter |
| `add_memory(fact, importance)` | Durable fact the harness re-injects into context |

## State model (canonical, versioned)

```ts
interface CampaignState {
  character: CharacterSheet;   // ability scores, AC, HP, level, class, skills
  inventory: Item[];
  scene: Scene;                // location, present NPCs, time of day
  encounter: Encounter | null; // initiative order, combatants, round
  act: number;                 // pacing spine from scenario.yaml
  memories: Memory[];          // durable facts with importance weights
  transcript: Turn[];          // full session log
  summary: string;             // rolling summary of older turns
}
```

State is the save file. One campaign = one JSON document on disk, plus the
transcript. The Warden's context is *derived* from it, never authoritative.

## Content packs

- `content/` — versioned, typed data derived from the SRD 5.1 (CC-BY-4.0):
  monsters, spells, items, conditions, action economy. Data files, not prose.
- `scenario.yaml` — homebrew adventure format: acts, scenes, encounters, NPC
  motivations, possible endings. The harness reminds the Warden of the current
  act and its stakes, giving the story a spine across long sessions.
- Licensing note: SRD 5.1 is usable under CC-BY-4.0 (with attribution).
  Published adventures and setting-specific content are not — keep content
  SRD-derived or original.

## Memory & context (tiered)

1. Current scene verbatim (state excerpt).
2. Recent transcript (last N turns).
3. Rolling summary (regenerated every N turns).
4. Retrieved important facts (keyword/embedding search over `add_memory`
   entries, weighted by importance).

Save/load: state + summary + transcript per campaign.

## Combat (rules-enforced)

- Initiative order, AC, HP, attack rolls, damage, saves, and conditions are
  computed by the engine; the Warden calls tools and narrates the outcomes.
- `rules_lookup` is the escape hatch for edge cases — the Warden should cite
  what it looked up rather than improvising mechanics.

## Build order

1. **Walking skeleton** — REPL, state store, `roll_dice`, persona prompt.
   Acceptance: a conversation where every stated number came from a tool.
2. **Character + entity tools** — sheet creation flow, query/update,
   inventory. Acceptance: damage persists and heals correctly across turns.
3. **Content pack + rules enforcement** — SRD ingestion, `rules_lookup`,
   basic combat engine (initiative, attacks, saves, conditions).
   Acceptance: a goblin fight with correct math end to end.
4. **Memory tiers** — rolling summaries, durable facts, save/load.
   Acceptance: reload a session mid-combat and continue correctly.
5. **Scenario + TUI polish** — `scenario.yaml`, status line, dice log,
   Ink layout. Acceptance: play a full scripted one-shot start to finish.
6. **Later** — party support, initiative tracker view, character import
  (standard 5e sheet formats), multi-campaign management.

## Known risks

| Risk | Mitigation |
|---|---|
| Prompt drift (railroading, surrealism) | Persona prompt iteration; act reminders from scenario |
| SRD data quality/effort | Start with the subset needed for a level-1 one-shot; grow it |
| Context growth | Tiered memory + summaries from day one, tested in milestone 4 |
| Hallucinated mechanics | System-prompt hard rules + validated tool mutations |
| Long combat verbosity | Turn budget + dice log moves numbers out of narration |

## Repository layout (proposed)

```
warden/
  src/
    agent/        # loop, context assembly, prompts
    tools/        # tool definitions wired to engine + store
    engine/       # rules: dice, combat, character math
    store/        # campaign state, save/load
    content/      # SRD loaders, scenario parsing
    tui/          # Ink app
  content/
    srd/          # data packs
    scenarios/
  PLAN.md
```
