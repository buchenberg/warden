/**
 * Durable-fact recall: the keyword rule against the configured embedding
 * model, on questions phrased the way a player would phrase them — which is
 * rarely the way the fact was written. Scored from what retrieveMemories
 * returns, never from prose. The keyword rule needs two shared words; a
 * paraphrase usually shares none.
 *
 *   pnpm exec tsx experiments/recall.ts
 *
 * Needs an embedding model configured (embeddingProvider + embeddingModel, or
 * WARDEN_EMBEDDING_*); with none, only the keyword column runs.
 */
import { resolveEmbedder } from "../src/agent/embeddings.js";
import { retrieveMemories } from "../src/agent/memory.js";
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
const state = newState("recall");
state.memories = FACTS.map((fact, i): Memory => ({ id: `m${i}`, fact, importance: 3, turn: i + 1 }));
const clip = (f: string) => `“${f.slice(0, 40)}${f.length > 40 ? "…" : ""}”`;

console.log(`# Fact recall — ${embedder ? `semantic via ${embedder.model}, vs the keyword rule` : "keyword rule only (no embedding model configured)"}\n`);
console.log("| Player asks | keyword rule | semantic route | wanted facts recalled |");
console.log("|---|---|---|---|");
const rows: { question: string; keyword: string[]; semantic: string[]; ok: boolean }[] = [];
let keywordHits = 0;
let semanticHits = 0;
for (const [question, wanted] of CASES) {
  const keyword = await retrieveMemories(state, question, null);
  const semantic = embedder ? await retrieveMemories(state, question, embedder) : [];
  const keywordOk = wanted.length > 0 && wanted.every((w) => keyword.includes(FACTS[w]!));
  const semanticOk = wanted.length > 0 && wanted.every((w) => semantic.includes(FACTS[w]!));
  keywordHits += +keywordOk;
  semanticHits += +semanticOk;
  rows.push({ question, keyword, semantic, ok: semanticOk });
  console.log(`| ${question} | ${keyword.length ? keyword.map(clip).join("<br>") : "_nothing_"} ${keywordOk ? "✓" : "✗"} | ${semantic.length ? semantic.map(clip).join("<br>") : "_nothing_"} ${semanticOk ? "✓" : "✗"} | ${wanted.map((w) => clip(FACTS[w]!)).join("<br>")} |`);
}
console.log(`\nevery wanted fact recalled — keyword: **${keywordHits}/${CASES.length}**, semantic: **${semanticHits}/${CASES.length}**`);
const stored = state.memories.filter((m) => m.embedding?.length).length;
console.log(`vectors stored on facts: ${stored}/${state.memories.length}${stored ? ` (~${Math.round(JSON.stringify(state.memories.find((m) => m.embedding)?.embedding).length / 1024)} KB each)` : ""}`);
const saved = await saveResults("recall", { baseUrl: "", apiKey: "", model: embedder?.model ?? "keyword-only" }, 0, { rows, keywordHits, semanticHits });
console.log(`\n(saved ${saved})`);
