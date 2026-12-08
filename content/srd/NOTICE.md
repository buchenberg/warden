# SRD Content Notice

The game data in this directory (conditions, monsters, weapons, spells, magic
items) includes material taken from the System Reference Document 5.1
("SRD 5.1") by Wizards of the Coast LLC and available at
https://dnd.wizards.com/resources/systems-reference-document. The SRD 5.1 is
licensed under the Creative Commons Attribution 4.0 International License
available at https://creativecommons.org/licenses/by/4.0/legalcode.

The bulk packs (monsters.json, spells.json, magic-items.json) are generated
from open5e (https://open5e.com) — the `wotc-srd` document, Open Gaming
License — via `pnpm ingest`. Known deviations between open5e's data and the
official SRD 5.1 PDF are corrected in `scripts/ingest-open5e.ts`
(`PDF_CORRECTIONS`, verified against the reference text in
`.agents/skills/srd-5e/`). weapons.json and conditions.json are hand-authored
from the SRD and verified. Regenerate the bulk packs with `pnpm ingest`.

Non-SRD content (published adventures, setting-specific material such as the
Monster Manual's "Goblin Boss") is not licensed under CC-BY-4.0 and must not
be added here.
