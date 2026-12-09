/**
 * Durable-fact recall on questions phrased the way a player would phrase
 * them — which is rarely the way the fact was written. Three routes, each
 * measured alone on the same facts, scored from what retrieveMemories
 * returns, never from prose:
 *
 *   word rule   the original rule: importance, or two shared content words
 *   FTS5        SQLite's full-text search over the facts (porter stemmer)
 *   semantic    an embedding model's nearest facts, on top of the FTS index
 *
 *   pnpm exec tsx experiments/recall.ts
 *
 * The first two need nothing but the campaign database; the third needs an
 * embedding model configured (embeddingProvider + embeddingModel, or
 * WARDEN_EMBEDDING_*) and is skipped without one.
 */
import { DatabaseSync } from "node:sqlite";
import { resolveEmbedder } from "../src/agent/embeddings.js";
import { retrieveMemories } from "../src/agent/memory.js";
import { MEMORY_SCHEMA, MemoryIndex } from "../src/store/memory-index.js";
import { newState, type Memory } from "../src/store/state.js";
import { saveResults } from "./lib.js";

const FACTS = [
  "Magistrate Hale owes Kael ten gold.",
  "The stolen item is a silver locket belonging to Hale's mother.",
  "Bren is the stablehand at Hollow Bridge.",
  "Kael promised Bren to say nothing to the guard.",
  "Kael took 4 damage from a goblin's dart in the left arm.",
  "The courier Sela, red-haired, headed east to the mill, half a day along the river.",
  "Kael carries a brass earring shaped like a fish.",
  "Kael found a black iron key under the stable hay.",
  "Tracks behind the barn lead toward the Thornwood.",
  "The campaign is set in the March of Aldermere.",
];
/** A question, and every fact it should surface. */
const CASES: [question: string, wanted: number[]][] = [
  ["who owes me money?", [0]],
  ["what did I promise?", [3]],
  ["am I hurt?", [4]],
  ["what am I carrying?", [6, 7]],
  ["where did the courier go?", [5]],
  ["anything about the mill?", [5]],
  ["who is the stablehand?", [2]],
];

const embedder = resolveEmbedder();
const clip = (f: string) => `“${f.slice(0, 38)}${f.length > 38 ? "…" : ""}”`;
const hits = (got: string[], wanted: number[]) => got.length > 0 && wanted.every((w) => got.includes(FACTS[w]!));

console.log(`# Fact recall — three routes on the same seven questions${embedder ? `, semantic via ${embedder.model}` : " (no embedding model configured: semantic column skipped)"}\n`);
console.log("| Player asks | word rule | FTS5 | semantic | wanted |");
console.log("|---|---|---|---|---|");
const rows: { question: string; wanted: string[]; word: string[]; fts: string[]; semantic: string[] }[] = [];
let wordHits = 0;
let ftsHits = 0;
let semanticHits = 0;
for (const [question, wanted] of CASES) {
  // A fresh in-memory index per question, as a campaign's would be after its commit.
  const state = newState("recall");
  state.memories = FACTS.map((fact, i): Memory => ({ id: `m${i}`, fact, importance: 3, turn: i + 1 }));
  const db = new DatabaseSync(":memory:");
  db.exec(MEMORY_SCHEMA);
  const index = new MemoryIndex(db);
  index.sync(state.memories);

  const word = await retrieveMemories(state, question);
  const fts = await retrieveMemories(state, question, { index });
  const semantic = embedder ? await retrieveMemories(state, question, { embedder, index }) : [];
  wordHits += +hits(word, wanted);
  ftsHits += +hits(fts, wanted);
  semanticHits += +hits(semantic, wanted);
  rows.push({ question, wanted: wanted.map((w) => FACTS[w]!), word, fts, semantic });
  const cell = (got: string[], ok: boolean) => `${got.length ? got.map(clip).join("<br>") : "_nothing_"} ${ok ? "✓" : "✗"}`;
  console.log(`| ${question} | ${cell(word, hits(word, wanted))} | ${cell(fts, hits(fts, wanted))} | ${cell(semantic, hits(semantic, wanted))} | ${wanted.map((w) => clip(FACTS[w]!)).join("<br>")} |`);
}
console.log(`\nevery wanted fact recalled — word rule: **${wordHits}/${CASES.length}**, FTS5: **${ftsHits}/${CASES.length}**, semantic: **${semanticHits}/${CASES.length}**`);
const saved = await saveResults("recall", { baseUrl: "", apiKey: "", model: embedder?.model ?? "fts-only" }, 0, { rows, wordHits, ftsHits, semanticHits });
console.log(`\n(saved ${saved})`);
