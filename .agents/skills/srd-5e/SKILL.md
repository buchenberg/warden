---
name: srd-5e
description: >
  Official D&D 5e System Reference Document 5.1 (CC-BY-4.0) as searchable
  text. Load when working with D&D 5e rules content: verifying or authoring
  monster statblocks, spells, weapons, conditions, equipment, or class
  rules; adjudicating rules questions against the official text; or
  building data packs derived from the SRD.
---

# SRD 5.1 — Official Reference

The full System Reference Document 5.1 (© Wizards of the Coast, CC-BY-4.0) as
extracted text, in `reference/` (15 sequential chunks of the document, plus
`reference/INDEX.md` describing each chunk).

## How to use it

- **Search first, read second.** The chunks are plain text: grep for the
  monster name, spell name, or rule term, then read the surrounding region.
  Statblocks follow the pattern: name, size/type/alignment, Armor Class,
  Hit Points, Speed, the six ability scores, then traits and Actions.
  Example: `grep -rn "Nimble Escape" reference/` then read that area of
  the chunk.
- **Cite verbatim.** When a task needs official numbers (statblocks,
  damage dice, weapon properties, condition effects), quote the text —
  don't trust memory. The SRD is the source of truth, and memories of
  the Player's Handbook or Monster Manual are NOT the SRD (they differ
  in real ways: e.g. the SRD goblin's scimitar is 1d6+2 and its ranged
  attack is a shortbow, and the SRD wolf is CR 1 with Str 17).
- **Attribution is required.** Any derived work (data packs, scenario
  content, published adventures) must include the exact attribution
  statement from `LICENSE` (see below). Use it verbatim.
- **SRD-only rule.** Content outside the SRD 5.1 (published adventures,
  setting-specific monsters like "Goblin Boss", named characters) is not
  licensed under CC-BY-4.0 — do not include it in derived work.

## Contents map

See `reference/INDEX.md` for verified locations. In short: races and classes
in chunks 01–03, equipment and the combat chapter in 03, spells from 04,
magic items around 08, the main run of creature statblocks in 08–14
(goblin/skeleton in 12, orc/conditions in 13, bandit/giant rat in 14), and
appendix monster lists in 14–15. Chunk boundaries are arbitrary — grep across
all of `reference/` rather than trusting this table for exact placement.

## Extraction provenance

Downloaded from the official URL
(`https://media.wizards.com/2023/downloads/dnd/SRD_CC_v5.1.pdf`, 403 pages,
verified 2026-12-08) and extracted with `pdftotext -raw`, then reflowed:
paragraphs joined, page markers stripped. Text is verbatim from the PDF
including its typographic quirks (e.g. `‑`-joined hyphens, `−` minus signs).
When precision matters, the PDF is the final authority.
