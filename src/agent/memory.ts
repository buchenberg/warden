/**
 * Tiered memory: durable facts (add_memory) retrieved into context, plus a
 * rolling summary of turns that fall out of the recent-transcript window.
 */
import { KEEP_RECENT_TURNS, type Llm } from "./llm.js";
import { cosine, roundVector, type Embedder } from "./embeddings.js";
import type { CampaignState, Memory, Turn } from "../store/state.js";

/** Summarize once this many new turns fall out of the verbatim window. */
export const SUMMARY_THRESHOLD = 4;

/**
 * The turns the rolling summary does not cover yet — what the model should
 * still see verbatim. Bounding the window by the summary rather than by a
 * sliding count keeps it append-only between regenerations (so a provider's
 * prefix cache holds through it), and closes the gap where turns fell out of
 * the recent window before the summary had absorbed them.
 */
export function unsummarizedTurns(state: CampaignState): Turn[] {
  return state.transcript.filter((t) => t.number > (state.summaryUpTo ?? 0));
}
/** Max durable facts injected per turn. */
export const MAX_FACTS_IN_CONTEXT = 6;

const SUMMARY_PROMPT = `You are the continuity keeper for a D&D campaign transcript. Summarize the given
turns tersely in third person, under 250 words. Preserve exactly: character and NPC names, locations,
promises and debts, secrets revealed, injuries and status changes, items gained or lost, and any
unfinished threats. Merge with the previous summary if given — the result replaces it. Write plain
prose, no headers or lists.`;

/** Words too common to carry relevance. */
const STOPWORDS = new Set(
  "the and was with for that this from his her their are has have not but all who she him them they you your its is of in on at by to as it he".split(/\s+/),
);

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  );
}

/** Count word overlap between a fact and the query text. */
function overlap(fact: string, query: string): number {
  const q = words(query);
  let n = 0;
  for (const w of words(fact)) if (q.has(w)) n++;
  return n;
}

/** Importance plus shared words: the keyword rule's ranking. */
function keywordScore(m: Memory, query: string): number {
  return overlap(m.fact, query) * 2 + m.importance;
}

/** A stored vector is usable only against a query vector of the same length, all finite. */
function usableVector(v: number[] | undefined, dim: number): v is number[] {
  return Array.isArray(v) && v.length === dim && v.every((x) => typeof x === "number" && Number.isFinite(x));
}

const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.error(`[warden] ${message}`);
}

/** The semantic route takes at most this many of the closest facts... */
export const EMBEDDING_TOP_K = 3;
/** ...provided each is at least this close (0..1 cosine; set from nomic-embed-text-v2-moe on seven paraphrases: true facts 0.21–0.61, nearest distractors ≤ 0.29 — a per-model heuristic, not a universal). */
export const EMBEDDING_MIN_SIMILARITY = 0.2;

/**
 * Pick the durable facts most relevant to what is happening right now.
 * Three routes in, one list out: importance (the Warden flagged it), shared
 * words with the input, and — when an embedder is configured — meaning. The
 * semantic route is what makes a paraphrase work: "who owes me money?" shares
 * no word with "Magistrate Hale owes Kael ten gold", and the keyword rule
 * needs two. Without an embedder, or when the endpoint fails, the keyword rule
 * alone decides, exactly as before: recall degrades, the turn never fails.
 *
 * Vectors are filled in on first recall rather than at write time, so facts
 * saved before an embedder existed — or added by a tool that knows nothing
 * about embeddings — are picked up on their next appearance.
 */
export async function retrieveMemories(
  state: Pick<CampaignState, "memories">,
  query: string,
  embedder: Embedder | null = null,
  limit = MAX_FACTS_IN_CONTEXT,
): Promise<string[]> {
  const memories = state.memories;
  const similarity = new Map<Memory, number>();
  if (embedder && memories.length) {
    try {
      const [queryVector] = await embedder.embed([query]);
      // A vector counts only if this model made it: cosine across models means nothing.
      const stale = memories.filter((m) => m.embeddingModel !== embedder.model || !usableVector(m.embedding, queryVector!.length));
      if (stale.length) {
        const vectors = await embedder.embed(stale.map((m) => m.fact));
        stale.forEach((m, i) => {
          m.embedding = roundVector(vectors[i]!);
          m.embeddingModel = embedder.model;
        });
      }
      for (const m of memories) similarity.set(m, cosine(queryVector!, m.embedding!));
    } catch (err) {
      warnOnce(`fact recall: embedding failed (${err instanceof Error ? err.message : String(err)}) — using keyword recall`);
    }
  }
  const semantic = new Set(
    [...similarity]
      .sort((a, b) => b[1] - a[1])
      .slice(0, EMBEDDING_TOP_K)
      .filter(([, score]) => score >= EMBEDDING_MIN_SIMILARITY)
      .map(([m]) => m),
  );
  const rank = (m: Memory) => keywordScore(m, query) + (similarity.get(m) ?? 0) * 5;
  return memories
    .filter((m) => m.importance >= 4 || overlap(m.fact, query) >= 2 || semantic.has(m))
    .sort((a, b) => rank(b) - rank(a))
    .slice(0, limit)
    .sort((a, b) => a.turn - b.turn)
    .map((m) => m.fact);
}

/**
 * Regenerate the rolling summary when enough turns have fallen out of the
 * verbatim window. Uses the same LLM (a plain chat call, no tools).
 */
export async function maybeSummarize(llm: Llm, state: CampaignState): Promise<boolean> {
  const recent = state.transcript.slice(-KEEP_RECENT_TURNS);
  const older = state.transcript.slice(0, state.transcript.length - KEEP_RECENT_TURNS);
  const unsummarized = older.filter((t) => t.number > (state.summaryUpTo ?? 0));
  if (recent.length < KEEP_RECENT_TURNS || unsummarized.length < SUMMARY_THRESHOLD) return false;

  const turnsText = unsummarized
    .map((t) => `Player: ${t.player}\nWarden: ${t.warden.slice(0, 600)}`)
    .join("\n\n");
  const reply = await llm.chat(
    [
      { role: "system", content: SUMMARY_PROMPT },
      {
        role: "user",
        content:
          (state.summary ? `Previous summary:\n${state.summary}\n\n` : "") +
          `New turns since:\n${turnsText}\n\nMerged summary:`,
      },
    ],
    [],
  );
  const summary = reply.content?.trim();
  if (!summary) return false;
  state.summary = summary;
  state.summaryUpTo = unsummarized[unsummarized.length - 1]!.number;
  return true;
}
