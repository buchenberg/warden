# Mechanics gap plan

Prioritized plan for the SRD mechanics the engine does not own yet, from the
gap analysis (2026-12-10). Each item: design, files, tests, size
(S < half a session, M < a session, L > a session). Order of work is the
order of the sections — each unlocks the most play per unit of effort.

Ground rules for every item:

- Numbers stay in the engine: the model chooses what to do, never rolls what
  the result is. New mechanics follow the existing tool contract (ToolError
  codes, logDice, bus events where a frontend cares).
- State changes are additive and `migrate()`d — old saves keep playing.
- The SRD (`.agents/skills/srd-5e/reference/`) is cited for every rule the
  engine encodes; no mechanic ships on memory alone.

---

## 1. Damage resistance / vulnerability / immunity — Tier 1, M

The biggest one: half the monster manual quietly does not work. Today
`resolveAttack` applies damage flat, and `conditions.ts` admits it
("damage resistance is not modeled"). Skeletons resist piercing, zombies
resist nonmagical b/r/s, ghosts are immune to nonmagical b/r/s and resistant
to acid/fire/etc.

**Design**

- `Monster` gains three arrays: `resistances`, `vulnerabilities`,
  `immunities` — string damage types, with the SRD's special forms
  (`"bludgeoning, piercing, slashing from nonmagical attacks"`). Ingest
  maps open5e fields to them; the pack keeps whatever the source had.
- `Entity` gains nothing: modifiers resolve through the statblock at damage
  time. If an entity has no statblock, damage is flat (unique creatures are
  already caller-defined).
- `resolveAttack` and both spell paths apply a multiplier after the roll:
  immunity x0, resistance x1/2 (round down), vulnerability x2. The result
  reports `damageType`, `modifier: "resisted"|"vulnerable"|"immune"|null`
  so the narration can name it and the web log can icon it (🛡 x2 icon?
  client icon map entry).
- Nonmagical-attack riders: everything the party does at level 1-4 is
  nonmagical, so `"from nonmagical attacks"` applies as written; the moment
  a magic weapon enters play, `update_entity`/`set_character` needs a
  `magical: true` note on the weapon — deferred detail, noted in the result
  only when a rider mattered.

**Files** `src/content/srd.ts` (Monster + find), `scripts/ingest-open5e.ts`,
`src/engine/combat.ts`, `src/engine/spells.ts`, `src/tools/combat.ts`
(pass-through only), `web/client.js` (icons).

**Tests** skeleton takes halved piercing and full bludgeoning; zombie halves
all nonmagical; ghost negates; vulnerability doubles; a unique creature
stays flat.

**Acceptance** live play: "shoot the skeleton with my shortbow" narrates an
arrow that skids off ribs, and the dice log shows the halved total.

---

## 2. Reinforcements: `add_participant` — Tier 1, S

`begin_combat` is once-only, so the most common dramatic beat — the second
wave — cannot enter initiative order.

**Design**

- New combat tool `add_participant { name, initiative? }` (exposed only
  during an encounter, like `next_combatant`).
- Entity must exist (the fog-of-war home spawn makes this likely). Initiative
  rolls automatically (d20 + dex from statblock/sheet) unless provided.
- The joiner enters the order at the right sorted position;
  `activeIndex` shifts if they land before the active combatant. Joining
  mid-turn means "acts next round" — the SRD order rule: they act on their
  initiative this round only if it has not passed.
- Emits `combat:joined` (client icon: 🚨).

**Files** `src/tools/combat.ts`, `src/store/state.ts` (nothing — Encounter
already holds order), `src/tools/exposure.ts`, `web/client.js`, events bus.

**Tests** joins sorted before/after the active index without skipping
anyone's turn; refuses without an encounter; refuses an untracked name.

---

## 3. Multiattack / Extra Attack — Tier 1, M

The Warden can already call `attack` repeatedly, but nothing tells it how
many attacks anyone gets, so level-5 fighters and ogres are a guess.

**Design**

- Disclosure (the cheap half): statblock lookups and `register_entity`
  results already list attacks; extend the ingest with `multiattack` (count
  or named list) from open5e, and surface it in the attack-tool error text
  ("statblock 'ogre' has multiattack: club, club") and in query results.
- Enforcement (the real half): the SRD gives martial classes Extra Attack at
  5 (fighter again at 11, 20). `attacksPerAction(class, level)` in
  `engine/character.ts`. `Encounter` gains `attacksThisAction:
  Record<combatantId, number>`, reset when `next_combatant` advances.
  `attack` counts calls per action and refuses past the allowance with the
  count in the error; reactions stay flagged-and-allowed (their own ledger
  comes with Tier 3's reaction tracking, not this).
- The state excerpt line gains "attacks: N used of M" so the model can see
  the budget it is spending.

**Files** `src/engine/character.ts`, `src/engine/combat.ts`,
`src/store/state.ts` (+migrate), `src/tools/combat.ts`, `src/content/srd.ts`
+ ingest, `src/agent/middleware/context-assembly.ts` (excerpt line),
`web/client.js`.

**Tests** ogre's two-club multiattack disclosed; level-5 fighter gets 2,
level-4 gets 1, refused 3rd; counter resets on `next_combatant`; out-of-order
(reaction) attacks do not consume the allowance.

**Acceptance** live play: a level-5 party member strikes twice in one turn
and the second call succeeds while a third refuses.

---

## 4. Concentration saves — Tier 2, S

One concentration spell is enforced, but damage never tests it. SRD 5.1:
Concentration check = Constitution save, DC 10 or half the damage taken
(whichever is higher), rolled when the concentrating creature takes damage.

**Design**

- Engine owns it: every path that applies damage to a combatant
  (`attack`, both spell shapes, `update_entity` hp_delta < 0) calls
  `concentrationCheck(target, damage, rng, ctx)` when
  `concentration` is set.
- Auto-roll (the damage is known, the rule is unconditional), report the
  outcome in the tool result (`concentration: "held"|"broken"|"-"`), emit
  `concentration:broken` (client icon: 💔), clear `concentration` on a fail.
- The player's own concentration and NPC casters both work because it hangs
  off the hp owner, not the tool.

**Files** `src/engine/spells.ts`, `src/tools/combat.ts`,
`src/tools/spells.ts`, `src/tools/entities.ts`, `web/client.js`, tests for
each damage path.

---

## 5. AoE spells — Tier 2, M

`cast_spell` is single-target shaped: fireball on three goblins means three
calls (three slots) or free damage via `update_entity`. SRD 5.1: one slot,
one save per creature in the area, damage per creature.

**Design**

- Parameters gain `targets: string[]` (mutually exclusive with the single
  `target`), and `area` is narration-only text ("15-ft radius on the camp").
- One slot spends; per-target rows: save roll, damage (halved on success
  when `halfOnSave`), hp after, concentration checks from item 4.
- Resistances (item 1) apply per target through the shared multiplier.
- The result pages itself if large (MAX_RESULT_CHARS backstop already
  exists).

**Files** `src/tools/spells.ts`, `src/engine/spells.ts`, tests: multi-target
save/half ordering, slot spent once, unknown target named in the error.

**Healing spells ship here too (same tool):** the "one or the other" comment
becomes "one of three shapes" — attack, save, or `healDice`/`healMod`
applied to a target (positive hp delta, slot spent, no concentration).
Cure Wounds then stops being a `cast_spell`+`update_entity` two-step.
Potions stay `update_entity` (remove_items + hp_delta) — documented in that
tool's description, no new tool.

---

## 6. Condition durations — Tier 2, M

Conditions persist until cleared; there is no "until end of next turn".
Paralyzed-then-freed relies on the Warden remembering.

**Design**

- Combat is where durations matter (hold person, paralyzed until save,
  stunned until turn end). `Encounter` gains
  `expiring: Record<combatantId, { condition: string, round: number }[]>`
  — set via `set_condition`'s optional `until: "end-of-next-turn" |
  "start-of-next-turn" | "end-of-turn"`, cleared by `next_combatant`
  when the round passes, emitting `condition:expired` per cleared entry.
- Out-of-combat conditions keep today's indefinite semantics (the clock is
  not modeled — documented design decision, unchanged).
- `clear_condition` also clears any pending expiry; `end_combat` leaves
  non-expired conditions alone exactly as today.

**Files** `src/store/state.ts` (+migrate), `src/tools/conditions.ts`,
`src/tools/combat.ts` (round-advance sweep), events, tests.

---

## Tier 3 — recorded decisions, build only on demand

These are deliberately narration-owned. The plan records the design so it
is not re-litigated, but no work is scheduled:

- **Reactions** — one per round: same per-round ledger as multiattack
  (`reactionsUsed` on Encounter), cleared by `next_combatant`.
- **Dodge** — a combat-scoped pseudo-condition (`defense: "disadvantage"`),
  expiring via item 6's ledger; not an SRD condition, so it lives on the
  encounter, not the entity.
- **Cover** — `attack` param `cover: "half"|"three-quarters"`, AC -2/-5,
  SRD 5.1 numbers. Cheap when wanted.
- **Grapple/shove** — contested checks are already `skill_check` +
  narration; the grappled condition already exists in the matrix. No change.
- **Surprise** — `begin_combat { surprised: [names] }`: those combatants
  cannot act their first turn (cannotActReason extension) and attackers get
  advantage per unseen-attacker rules.
- **Exhaustion** — six levels: track as condition ids `exhaustion-1..6`
  with effects per level; needs its own matrix entry since level 6 is death.
- **Ranged range increments, ammunition, two-weapon fighting** — narration.
- **Class features (Second Wind, Rage, Sneak Attack, Action Surge)** —
  the sheet is class-in-name-only by design; features would be a new
  per-class subsystem. Defer until a campaign actually plays a martial past
  level 2 and misses one.
- **The clock** — stays unmodeled (documented gap-0 decision).

---

## Sequencing and rough sizes

1. `add_participant` — S (unlocks reinforcements drama, no data changes)
2. Resistances — M (data ingest + engine; the monster manual opens up)
3. Multiattack — M (depends on nothing; disclosure half is S and could land
   alone)
4. Concentration saves — S (hangs off damage paths; lands after resistances
   to reuse the shared damage funnel)
5. AoE + healing shapes — M (extends cast_spell; benefits from 1 and 4)
6. Condition durations — M (encounter-scoped expiry; independent)

Items 1-3 are the campaign-changing set; 4-6 make the numbers honest.
