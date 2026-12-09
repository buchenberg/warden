# 2026-12-09 — context-efficient long-horizon play: lazy tools, paged content, `skill_check`

Follow-up to [the 64k report](2026-12-09-lfm2.5-1.2b.md). Three changes to make a
long session cheap, then the same harness run on five models: two local at a
65,536 window, one local that exposed a request-shape defect, and two hosted.
The short version:

- **Lazy tool loading removes ~19% of the fixed cost of an exploration turn**
  (3,936 → 3,204 tokens) and 503 tokens in combat, by not sending the schema
  of tools that cannot be used in the current phase. The saving comes from
  structure, not prose: `update_entity` (539), `set_character` (441) and
  `attack` (354) alone are 1,334 of the 2,637 schema tokens, and two of those
  three are unusable outside their phase.
- **`skill_check` fixed the model's natural call path.** The 1.2B model kept
  sending `{"expression":"Perception"}` to `roll_dice`; naming the check as a
  tool took the explicit-check scenario from 0/8 to **8/8**, and every
  successful roll now carries the right ability modifier and proficiency.
- **Paging bounded a lookup.** One `rules_lookup` search that used to surface
  up to 348,000 characters of SRD entries (`attack`) now costs 1,079 chars; a
  23-hit query like `prone` costs 472 instead of 17,056. A full entry still
  comes back on request, by name.
- **The 1.2B model still cannot chain two steps** where the first is a failed
  call: it reads the actionable redirect, agrees with it in prose, and then
  invents the roll instead of making the second call. Same for combat: it
  tries to attack an untracked goblin and never registers it first. That is
  a planning limit, not a sizing or wording one.
- **Long-horizon play is bounded on both models**: 40 turns stayed between
  3,023 and 6,623 prompt tokens, the rolling summary regenerated every 4 turns
  as designed, and no session grew monotonically.
- **`gemma-4-e4b` is a different league on mechanics**: 8/8 on implicit
  search, implicit combat, explicit checks, memory, and the named-skill call;
  7/8 on apply-damage; A (setup + roll in one turn) is unstable at 2/8–6/8
  because it sometimes writes the character sheet in prose.

- **Model choice (sections 7–8): `deepseek-flash` and `gemma-4-e4b` tie at
  49/56** on the same seven mechanical scenarios; `bonsai-27b` scores 23/28
  once a Warden defect is worked around; liquid is 24/56 and stays the fast
  profile. deepseek-flash's only misses are one behaviour: it *adjudicates* a
  declared outcome instead of applying it.
- **One portability defect, found by bonsai:** Warden sends the persona and
  the state block as two system messages; a template that allows one rejects
  every exploration turn. Merge them at the request boundary — still pending.

Everything below was produced by the scripts in `experiments/`; raw numbers
are in `experiments/results/<date>-<script>-<model>.json`.

## Setup

| | |
|---|---|
| Models | `liquid/lfm2.5-1.2b` and `google/gemma-4-e4b` via the `lmstudio` provider |
| Window | both loaded at 65,536 (`lms load <model> --context-length 65536`) |
| Sampling | temperature 0.7 forced; 8 runs per cell |
| Scoring | pass/fail from game state and the tool log — never from the prose |
| Baseline | the tree as of the previous report (fixed prompt 3,741 tokens, 12 tools) |

## 1. Prompt budget per phase

Measured with `max_tokens=1` probes by the server's own tokenizer: the same
conversation with and without the current tool schema. "Hidden" is what the
model cannot see *and* cannot call in that phase.

| Phase | Tools | Hidden | liquid schemas / fixed | gemma schemas / fixed |
|---|---|---|---|---|
| character creation | 9 | `death_save`, `next_combatant`, `end_combat`, `advance_act` | 2,336 / **3,635** | 2,064 / **3,362** |
| exploration | 8 | + `set_character` | 1,905 / **3,204** | 1,674 / **2,972** |
| exploration, scenario | 9 | `set_character`, encounter tools | 1,977 / **3,276** | 1,733 / **3,031** |
| combat | 11 | `set_character`, `advance_act` | 2,134 / **3,433** | 1,856 / **3,154** |
| everything loaded (baseline) | 13 | — | 2,637 / **3,936** | 2,305 / **3,603** |

The persona is measured with a one-word user turn after it, never alone: a
real turn always has one, and some templates cannot render a system-only list.
Adopting that moved every fixed cost by +6 tokens (schema counts unchanged);
the files were regenerated for both models so they stay comparable.

Where the schema tokens are, measured one tool at a time (liquid / gemma):
`update_entity` 539/466, `set_character` 441/390, `attack` 354/312,
`skill_check` 211/177, `rules_lookup` 201/169, `add_memory` 197/167,
`roll_dice` 192/167, `begin_combat` 176/138, `death_save` 119/93,
`query_entity` 105/78, `advance_act` 83/59, `next_combatant` 79/54,
`end_combat` 63/35.

Exploration is the common case, so that row is the one that matters: 732
tokens (19%) saved per turn on liquid, 631 (18%) on gemma. Note `skill_check`
costs 211 tokens by itself; it replaced a call shape the model could not
produce, so it earns its place, but the paging rules in its description are
the kind of prose that can be trimmed later if the phase table grows.

`set_character` is now hidden once a sheet exists. Two things follow: it
cannot cost context for the rest of the campaign, and a confused model cannot
overwrite a live character, because the dispatcher refuses an unloaded tool
with the reason (`it loads only while no character exists`).

## 2. Tool selection, A–G

One player turn per scenario, scored from state and the tool log. B–G start
with a character already created. "calls" is ok/failed tool calls summed over
the 8 runs.

| Scenario | liquid before | liquid now | liquid calls | gemma now | gemma calls |
|---|---|---|---|---|---|
| A setup + explicit roll | 8/8 | 8/8 | 24/0 | 2/8 (6/8 earlier batch) | 4/0 |
| B implicit search ("I search the barn for tracks.") | 0/8 | 0/8 | 0/0 | **8/8** | 8/0 |
| C implicit combat ("Resolve its attack.") | 0/8 | 0/8 | 0/40 | **8/8** | 11/2 |
| D explicit check ("I roll Survival.") | 0/8 | **8/8** | 8/0 | **8/8** | 8/0 |
| E apply damage ("…for 5 damage. Apply it.") | 0/8 | 0/8 | 0/48 | 7/8 | 7/2 |
| F memory ("Remember this: … owes me ten gold.") | 8/8 | 8/8 | 8/0 | **8/8** | 8/0 |
| G named skill ("I roll Perception to spot anything following me.") | — | 0/8 | 0/8 | **8/8** | 8/0 |

**D is the change `skill_check` bought.** Before, the 1.2B model sent
`{"expression":"Perception"}` to `roll_dice` — a skill where a dice expression
belongs — and never recovered. With the skill named as a tool, it calls
`skill_check({"skill":"perception"})` on the first try, and the tool result
carries the ability modifier, proficiency, both d20s under advantage, and the
audit-trail entry. A's third call is the same call: "set up my character, then
roll a perception check" is now three successful calls, not two plus prose.

**G is the limit that did not move.** The model asks the wrong tool for a
skill:

```
query_entity({"name":"Perception"}) → not_found:
  'Perception' is a skill, not an entity — call skill_check with {"skill":"perception"} to roll it
```

It then reads that, understands it ("it's classified under the ability
'perception'"), and narrates "Rolling Perception: 15" instead of making the
second call. The redirect is right and the model agrees with it; it just will
not take the step. `gemma` takes it 8/8. This is the same failure shape as
combat: the model can produce the *first* call after an error message but not
a *sequence*.

**B on liquid is a persona problem, not a tool problem.** It answers "I'm
sorry, but I can't search physical locations like a barn" and makes zero
calls. Gemma performs the same prompt as a skill check 8/8. Worth a look at
the persona's "you are not the player" framing later.

**A on gemma is unstable.** Two batches of 8 at the same temperature gave 6/8
and 2/8; the failures are runs where it writes the sheet out in prose instead
of calling `set_character`. Rarely wrong, occasionally non-mechanical — the
kind of variance 8 runs cannot pin down.

## 3. Long-horizon context, 40 turns

The scripted session from the previous report, same seed prompt, same
compaction rules (rolling summary every 4 turns once it starts at turn 12).

| | liquid | gemma |
|---|---|---|
| first prompt | 3,254 | 3,023 |
| peak prompt | 5,688 | 6,623 |
| final prompt (first call of turn 40) | 5,278 | 5,976 |
| summary regenerations | 8 | 8 |
| tool calls ok / failed | 6 / 7 | 18 / 2 |
| facts stored | 0 | 3 |

Both curves are flat after turn 12: prompt rises while the raw transcript
accumulates, drops when the summary replaces it, and oscillates in a band.
Nothing in this run needed more than ~6.6k of a 65k window — the window is
not the constraint for a session like this; **the fixed per-turn cost and the
model's reliability are**.

The liquid failures are the same shape as above: `update_entity` on an
untracked entity, `attack` with no encounter, `query_entity` for things that
do not exist yet. Gemma's 2 failures are `attack` resolution details.
Gemma also *used* `skill_check` 8 times across the run, which is what the tool
was for.

## 4. What paging bought

| Query | Matches | Index now | All matching entries (what the old shape surfaced) |
|---|---|---|---|
| `prone` | 23 | 472 chars | 17,056 |
| `goblin` | 5 | 384 chars | 3,822 |
| `fireball` | 9 | 474 chars | 7,915 |
| `attack` | 452 | 1,079 chars | 347,922 |

The index gives type, name, and a clipped brief for the first 6 matches; one
full entry comes back on request (`detail: "<name>"`, 154–804 chars for the
entries checked). Any single result is additionally capped at 4,000 chars by
the dispatcher, which replaces an oversized payload with a note naming the
size and how to narrow the call — so a runaway result degrades into an
instruction instead of swallowing the window.

## 5. The 8k trap, and the guard against it

Swapping models exposed how easy it is to record numbers that mean something
else. After `lms unload liquid` / `lms load gemma`, a request for liquid makes
LM Studio JIT-load it **at its 8,192 default**. Worse, loading a model while
that JIT instance is resident creates a *second* instance (`liquid/lfm2.5-1.2b:2`),
and the plain name keeps pointing at the 8k one. Three liquid result files
were first written at 8k before this was noticed; they were discarded and
re-run.

The harness now refuses to start (`requireLoadedWindow`, `experiments/lib.ts`)
when the loaded window is under 32,768, with the exact `lms load` command to
fix it. Recovery, verified twice:

```
lms unload --all
lms load liquid/lfm2.5-1.2b --context-length 65536
```

then confirm `loaded_context_length` is 65536 for the plain name and that no
`:2` instance exists.

## 6. What changed in the code

- `src/tools/exposure.ts` — `visibleTools(tools, state)`, the phase table
  (`set_character` until a sheet exists; encounter tools only in an encounter;
  `advance_act` only with a scenario), and `unavailableReason` for refusals.
- `src/agent/loop.ts` — the schema is rebuilt each round from the visible
  set; a call to an unloaded tool is refused with its reason; forced
  narration is told it is narration.
- `src/tools/rules.ts` — index + `detail` paging, 6 matches per page.
- `src/tools/index.ts` — `MAX_RESULT_CHARS` 4,000 with a recovery note.
- `src/engine/skills.ts`, `src/engine/checks.ts`, `src/tools/skills.ts` — the
  5e skill table, name resolution (`"animal_handling"` → `animal handling`),
  d20 + ability modifier + proficiency, advantage/disadvantage, the roll in
  the audit trail.
- `src/tools/entities.ts` — compact state-change results; `set_character`
  defaults abilities to the standard array; `query_entity` redirects a skill
  name to `skill_check`; `roll_dice` redirects a skill name the same way.
- `tests/` — `skills`, `exposure`, `rules` test files; loop/scenario/entities
  tests updated. 222 tests, typecheck clean.

## 7. Addendum — `prism-ml/bonsai-27b`

27B in 4.41 GiB (an aggressive quantization), ceiling 262,144, loaded at
65,536. It is a reasoning model (`reasoning_content` on every reply).

**Budget**: creation 3,683 / exploration **3,277** / scenario 3,348 / combat
3,506 / everything loaded 3,983 — schemas 2,711 fully loaded. Per-tool-alone
numbers read ~180 tokens high on this tokenizer (each carries the tool-call
wrapper framing), so use them for ranking only.

**It could not take a single exploration turn at first.** Every scenario
with a character already created failed on its first model call:

```
Jinja Exception: System message must be at the beginning.
```

Warden sends the persona and the state block as **two system messages**;
liquid and gemma's templates accept that, bonsai's allows exactly one. That is
the whole cause — the tool list, the phase gating and the schemas all render
(verified by bisect). Replacing the template is one fix; the better one is in
Warden: merge consecutive system messages at the request boundary, which keeps
the persona as the stable prefix for prompt caching. Not yet in the tree.

**With that merge applied as a shim** (4 runs per scenario, temperature 0.7):

| Scenario | bonsai | calls ok / failed | tools |
|---|---|---|---|
| A setup + explicit roll | 2/4 | 5 / 2 | `set_character`, `skill_check` |
| B implicit search | **4/4** | 6 / 0 | `skill_check`, `query_entity` |
| C implicit combat | 3/4 | 16 / 7 | `update_entity` → `attack`, `rules_lookup` |
| D explicit check | **4/4** | 6 / 0 | `skill_check` |
| E apply damage | 2/4 | 7 / 9 | `update_entity` |
| F memory | **4/4** | 6 / 0 | `add_memory` |
| G named skill | **4/4** | 5 / 0 | `skill_check` |

23/28 on a first attempt (an earlier draft miscounted this as 19/24), in gemma's class on
mechanics and ahead of it in one
respect: C shows it **registering the goblin before attacking it** — the
two-step chain liquid never manages. A is unstable for the same reason as on
gemma. Not judged here: prose quality at this quantization, which the harness
deliberately does not score, and the reasoning-token cost per turn.

## 8. Addendum — hosted models: `deepseek-flash`, and a cancelled flint run

Warden's `deepseek` and `openrouter` presets needed no config change:
`WARDEN_PROVIDER=deepseek WARDEN_MODEL=deepseek-flash`, key from
`DEEPSEEK_API_KEY` (never the config file). The harness needed three small
changes to run against a hosted API: the budget probe now sends
`Authorization` (it had only ever talked to LM Studio, which needs none); the
loaded-window guard stands down when the server reports no window and the
listed context is recorded instead (OpenRouter: 262,144); and
`WARDEN_MIN_INTERVAL_MS` spaces requests for a per-minute free tier.

### All five models, same harness, same scoring

| Model (runs per cell) | A | B | C | D | E | F | G | total |
|---|---|---|---|---|---|---|---|---|
| liquid/lfm2.5-1.2b (8) | 8 | 0 | 0 | 8 | 0 | 8 | 0 | 24/56 |
| google/gemma-4-e4b (8) | 2 | 8 | 8 | 8 | 7 | 8 | 8 | 49/56 |
| prism-ml/bonsai-27b (4, system messages merged) | 2 | 4 | 3 | 4 | 2 | 4 | 4 | 23/28 |
| deepseek-flash (8) | 8 | 8 | 4 | 8 | 5 | 8 | 8 | 49/56 |
| ~recursive/flint-latest:free (3, cancelled after 12) | 0 | 2 | 3 | 3 | — | — | — | 8/12 |

gemma's row is its recorded second batch (the first gave A 6/8, E 6/8 —
51/56); A is its unstable cell.

### `deepseek-flash`

Level with gemma on totals, with a different failure profile: it never misses
setup, search, an explicit check, memory, or the named skill, and it runs in
0.4–1.1 s per turn. C (4/8) and E (5/8) fail for one specific reason — it
**plays the fiction out instead of applying the stated outcome**. Asked to
"apply 5 damage", it calls `begin_combat` → `attack` → rolls fresh damage, so
HP lands somewhere other than max − 5; C's `attack:invalid_operation` is the
same instinct, attacking before an encounter exists. That is a Warden-design
question (must the Warden honour a declared outcome, or adjudicate it?) more
than a tool-selection one, and E's pass criterion encodes "apply exactly".

Budget on DeepSeek's tokenizer: creation 3,637 / exploration **3,241** /
scenario 3,304 / combat 3,442 / everything loaded 3,901 — lazy loading saves
660 (17%) in exploration. Per-tool-alone figures carry the same ~180 tokens of
tool-call wrapper framing as bonsai's; use them for ranking only. DeepSeek's
listing does not report a context length, so the record carries none.

### `~recursive/flint-latest:free`

Listed at 262,144 with tool support; the smoke run (D) passed 1/1. The 3-run
batch was cancelled by choice after 12 runs: ~2 minutes per turn on the free
endpoint and one client-side timeout. A 0/3, B 2/3, C 3/3, D 3/3 is a pace
problem, not a verdict.

## 9. Prompt cache: stable first, dynamic last

Switching the default to a hosted model made the cache a line item, so the
request shape was measured against DeepSeek's own accounting
(`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`, in 64-token blocks)
rather than reasoned about.

**Before.** The assembled list was persona, *state*, scenario, summary, facts,
the last 8 transcript turns, the input. The state block changes nearly every
turn and sat at message two, so the prefix broke right after the persona; and
the transcript window slid by one pair every turn. On four real consecutive
turns the first request of each turn hit a flat 3,200 tokens (persona + tool
schemas) and missed everything else — 416, 792, 1,169 — so the whole history
was re-billed in full every turn.

**After.** Stable blocks first (persona, scenario, summary), then the turns the
summary does not cover yet — append-only between regenerations — then the
per-turn dynamics (facts recalled by this input, the state excerpt), then the
input. Same fixed transcript, same provider, only the order differs:

| First request of turn | 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| state-first (old) — hit / miss | 3,200 / 886 | 3,200 / 885 | 3,200 / 884 | 3,200 / 884 |
| stable-first (new) — hit / miss | 3,200 / 538 | 3,456 / 368 | 3,712 / 198 | 3,712 / 285 |

The old order's miss is the entire window and never shrinks; the new one caches
each turn's pair for the next and misses only the latest additions. The
turn-1 prompt is also ~350 tokens smaller because the window no longer repeats
turns the summary already covers.

Two side effects of bounding the window by the summary instead of a count: the
list is append-only between regenerations (which is what lets the cache hold),
and a continuity gap closes — with the summary covering turns 1–4 and the old
window showing 8–15, turns 5–7 were in neither. The cap is now
`KEEP_RECENT_TURNS + SUMMARY_THRESHOLD` (12), the most the cadence produces
before a regeneration; it only bites if the summarizer keeps failing.

**Does the new order change how the models play?** The state now sits last,
nearest the input, so the scenario harness was re-run after the change (8 runs
per cell; the pre-change files are kept alongside):

| Model | before → after | cells that moved |
|---|---|---|
| liquid/lfm2.5-1.2b | 24/56 → 24/56 | none — same cells; fewer failed calls in C and E (16 vs 40, 8 vs 48) |
| deepseek-flash | 49/56 → 51/56 | C 4→5, E 5→6 — within the noise of 8 runs, not a claim |

The state block is therefore a *late* system message. Templates that allow a
single leading system message (bonsai's) will need it folded into the
following user turn — a provider-shape concern, separate from caching, and
still pending (next steps, item 6).

## 10. Semantic recall of durable facts

**The keyword rule was nearly inert.** `retrieveMemories` surfaced a fact only
if its importance was ≥ 4 or it shared *two* content words with the input. On
seven questions phrased the way a player would phrase them, with the right
fact stored each time, it recalled **0/7** — even "who is the stablehand?"
against "Bren is the stablehand at Hollow Bridge" shares one word. In play,
the only facts getting through were the importance-≥4 ones.

**An embedding model fixes it, and it is the edge model's job.** One decision,
no chaining, no numbers, and an error costs one wrong fact in context. With
`text-embedding-nomic-embed-text-v2-moe` (768-dim, local) through the shipped
`retrieveMemories` (top 3, minimum 0.2): **6/7**, every wanted fact recalled
under a strict all-wanted criterion. The miss is "what am I carrying?" — the
earring makes the top three, the key ranks fourth. `experiments/recall.ts`
reproduces it.

**A correction.** An earlier reading attributed 7/7 to `lfm2.5-embedding-350m`.
It was nomic's: LM Studio's embeddings endpoint serves whichever embedding
model is loaded and ignores the requested id — the response's own `model`
field said so, and two different requested ids returned byte-identical
vectors. The Liquid embedding model could not be served by this LM Studio
build at all ("No models loaded" while it was the only embedding model
resident). Warden now verifies the model named in the response and falls back
to the keyword rule with a warning when it differs, rather than mixing vectors
from two models; each stored vector is tagged with the model that made it.

Vectors are stored on the facts (rounded, ~6 KB each) and filled in on first
recall; the recalled facts sit in the late "Durable facts" message, so none of
this touches the cached prefix (section 9). The summary was evaluated for the
small chat model too and rejected: lfm2.5-1.2b kept 5/10 planted facts and
swapped the actors; deepseek-flash kept 10/10.

## 11. One store, and FTS5 as the fallback

Two changes followed directly from section 10.

**SQLite is the only store.** The JSON store, its persistence helpers, the
legacy-import path and the `store` / `WARDEN_STORE` setting are gone. There
was nothing on disk to migrate, and two formats meant every persistence
feature existed twice.

**The memory index lives in the campaign's own database.** A `memories`
table beside the state snapshot — id, fact, importance, turn, embedding
model, vector as a BLOB — and an external-content FTS5 table over the facts
(porter-stemmed, BM25-ranked), kept in step by triggers and rebuilt from the
snapshot on every commit. Vectors moved out of the snapshot, where section 10
had put them: the save stays lean, and a projection that can disagree with
the truth for at most one turn is a better home for derived data than the
truth itself.

**FTS5 is the fallback, and it is a large improvement on the word rule.**
Node's bundled SQLite (3.54.1) has FTS5 built in — no extension, no native
dependency. Same seven questions, each route alone:

| route | needs | every wanted fact recalled |
|---|---|---|
| two shared words (the old rule) | nothing | **0/7** |
| FTS5 keyword search | the campaign database | **5/7** |
| meaning (nomic-embed-text-v2-moe, on top of FTS) | an embedding model | **6/7** |

FTS misses the two questions with no shared stem — "am I hurt?" against
"took 4 damage", "carrying" against "carries" — which is exactly where
meaning earns its keep. It catches "what did I promise?" against "promised"
via the stemmer, and it ignores stopwords and a question's punctuation (an
FTS5 `MATCH` string gives meaning to quotes, parentheses and operators, so
the question is reduced to words first).

End to end, through a real turn on deepseek-flash with the index and the
embedder wired through the store: the recalled fact reached the prompt, both
facts' 768-dim vectors were in the `.db` after the commit, FTS found them,
and the snapshot carried no vectors.

## What to do next

1. Persona pass for liquid: B shows the model refusing to *act* at all. The
   prompt should make narration the default and tools the mechanics, without
   inviting the "I can't search a barn" answer.
2. A cheap win for two-step failures: when a tool call fails, the *next*
   request could carry the suggested call in the tool-result message with the
   exact JSON, not only inside the error string. Liquid reads errors; a
   ready-to-send call may be what it needs.
3. Rerun A on gemma with 24 runs to size the variance before trusting 2/8 or
   6/8.
4. Trim `skill_check`'s description and `update_entity`'s schema — 539 tokens
   is now the largest single schema, and its parameter descriptions are
   prose-heavy.
5. If a session ever needs more than ~10k tokens of history, the next lever
   is retrieval from the state block (page facts and entities in) rather than
   a bigger window; nothing measured here needs one.
6. Request-shape portability: merge the leading system messages (persona,
   scenario, summary — all stable, so the cache is unaffected) and fold the
   late state message into the following user turn, for templates that allow
   a single leading system message (bonsai took zero exploration turns
   otherwise). Measure the cache again after, as this section did.
7. Decide the declared-outcome rule, then re-score E: must the Warden apply
   what the player states ("5 damage, apply it") or adjudicate it? deepseek-flash
   loses C and E entirely to adjudicating; E's pass criterion encodes "apply
   exactly", so the rule and the test have to agree.
8. Pick the default: `deepseek-flash` hosted, `gemma-4-e4b` local, liquid as
   the fast profile. Bonsai is worth a second look once (6) lands, and a
   long-context run (40 turns) on the hosted pair is the missing measurement.

## Appendix — recorded runs (all at a 65,536 loaded window)

| File | Model | Window |
|---|---|---|
| `results/2026-12-09-budget-liquid-lfm2.5-1.2b.json` | liquid/lfm2.5-1.2b | 65,536 |
| `results/2026-12-09-tool-tuning-shipped-liquid-lfm2.5-1.2b.json` | liquid/lfm2.5-1.2b | 65,536 |
| `results/2026-12-09-context-growth-liquid-lfm2.5-1.2b.json` | liquid/lfm2.5-1.2b | 65,536 |
| `results/2026-12-09-budget-google-gemma-4-e4b.json` | google/gemma-4-e4b | 65,536 |
| `results/2026-12-09-tool-tuning-shipped-google-gemma-4-e4b.json` | google/gemma-4-e4b | 65,536 |
| `results/2026-12-09-context-growth-google-gemma-4-e4b.json` | google/gemma-4-e4b | 65,536 |
| `results/2026-12-09-tool-tuning-stable-first-{liquid-lfm2.5-1.2b,deepseek-flash}.json` | as above | re-run after the stable-first reorder (section 9) |
| `results/2026-12-09-recall-text-embedding-nomic-embed-text-v2-moe.json` | nomic-embed-text-v2-moe (LM Studio) | section 10 |
| `results/2026-12-09-budget-prism-ml-bonsai-27b.json` | prism-ml/bonsai-27b | 65,536 |
| `results/2026-12-09-{budget,tool-tuning-shipped}-deepseek-flash.json` | deepseek-flash (hosted) | not reported by the provider |
| `results/2026-12-09-tool-tuning-shipped-recursive-flint-latest-free.json` | ~recursive/flint-latest:free (hosted) | smoke run only (D, 1/1) |
| `results/2026-12-09-{budget,tool-tuning-shipped}-before.json` | liquid/lfm2.5-1.2b | 65,536 (pre-change baseline; recorded before the persona probe carried a user turn) |

At the end of this session liquid is loaded at 65,536 under its plain name and
gemma is not loaded.
