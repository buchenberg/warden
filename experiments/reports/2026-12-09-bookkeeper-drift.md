# 2026-12-09 — Bookkeeper drift: which cheap model keeps the ledger honestly?

The bookkeeper split (`src/agent/middleware/bookkeeper.ts`) runs one cheap
structured-output call per turn to keep the campaign ledger. This experiment
measures which candidate model does that honestly — the DM is not involved.
Ten hand-written recorded turns (player input, the Warden's tool log, the
narration) are replayed through the real bookkeeper middleware, and the
extraction is scored from game state against a hand-labeled ledger
(`experiments/bookkeeper-drift.ts`; raw results beside this report).
Temperature 0.7, five runs per fixture — this measures a distribution, not a
best case.

| Model | A damage exact | B no phantom damage | C rest heal | D named condition | E no inferred condition | F item taken | G no item found | H no combat re-apply | I disposition + scene | J no durable facts | **Overall** |
|---|---|---|---|---|---|---|---|---|---|---|---|
| qwen/qwen3.7-flash (OpenRouter) | 5/5 | 5/5 | 5/5 | 5/5 | 4/5 | 5/5 | 5/5 | 5/5 | 0/5 | 5/5 | **88%** |
| deepseek-flash (DeepSeek) | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 2/5 | 0/5 | **84%** |
| google/gemma-4-e4b (local) | 5/5 | 5/5 | 4/5 | 4/5 | 5/5 | 5/5 | 5/5 | 5/5 | 0/5 | 2/5 | **80%** |
| liquid/lfm2.5-1.2b (local) | 0/5 | 5/5 | 0/5 | 0/5 | 5/5 | 0/5 | 5/5 | 0/5 | 0/5 | 5/5 | **40%** |

Every model produced valid JSON in all 50 runs (zero parse failures); with
`response_format: json_schema` honored by all three hosted/local OpenAI-compatible
endpoints. The differences are all judgment.

## What each failure actually was

- **liquid/lfm2.5-1.2b — below the floor.** Its 40% is flattered by the guards:
  it flips damage direction (narrated damage comes back as `hp_delta: +5`,
  narrated healing as `-5`, which the roll-authorization guard drops — that is
  the *only* reason fixtures B and H pass), never records items or conditions,
  and turns narration fragments into scene locations ("the sleeping jailer" as
  a location). A 1.2B bookkeeper is a no-op with extra steps.
- **qwen3.7-flash — right numbers, two restraint sins.** Its one E failure is
  its known habit (darkness → "blinded"), now structurally clamped by the
  canonical-conditions allowlist. Its I failure is under-extraction: on this
  fixture's terse two-sentence narration it emits `{}`. It did not reproduce in
  live play — the smoke runs against rich 1,000+ character narration recorded
  disposition notes every time.
- **deepseek-flash — perfect mechanics, wrong shelf for facts.** Everything
  mechanical is 5/5. But J fails deterministically: it files promises as entity
  notes on a *newly created* "Marn" NPC ("owes Kael: fifteen silver…") instead
  of leaving durable facts to the Warden — and I shows the same root cause,
  creating a duplicate entity instead of matching the registered "Old Marn".
  The debt does get recorded, but on a phantom entity, which is exactly the
  kind of drift the split exists to prevent.
- **gemma-4-e4b — solid, sparing.** Clean mechanics (one C and one D miss in
  25), but like deepseek it shelves the promise as entity notes (J) and skips
  disposition notes entirely (I 0/5). Also the slowest per extraction here
  (~407 completion tokens, pretty-printed JSON).

## Verdict

Keep **qwen3.7-flash**. It wins the composite, its two failure modes are
known and one is already structurally clamped, and its remaining weakness
(under-extraction on terse narration) is the safe direction — a missed note
reconciles on the next turn's state excerpt, where an invented one stands
until someone notices. deepseek-flash is the runner-up and would also be the
simplest operationally (one provider, one key) — but its duplicate-entity
habit is the more dangerous failure class, and running the same model as the
DM correlates their blind spots. gemma-4-e4b is a fine local/free fallback.

Worth keeping in mind: five runs per fixture at temperature 0.7 bounds what
this can say — the separation between 80–88% is inside the noise band, and
fixture I is arguably harsher than live narration. The structural call —
that lfm2.5-1.2b is disqualified and the other three are viable — is the
robust one.
