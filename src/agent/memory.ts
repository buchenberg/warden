/**
 * Tiered memory: durable facts (add_memory) retrieved into context, plus a
 * rolling summary of turns that fall out of the recent-transcript window.
 */
import { KEEP_RECENT_TURNS, type Llm } from "./llm.js";
import { cosine, type Embedder } from "./embeddings.js";
import type { FactRecall } from "../store/campaign-store.js";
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

/** Importance plus shared words: the plain word-overlap rule's ranking. */
function keywordScore(m: Memory, query: string): number {
  return overlap(m.fact, query) * 2 + m.importance;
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

export interface RecallOptions {
  /** The semantic route; null keeps recall lexical. A failing endpoint degrades to the keyword route. */
  embedder?: Embedder | null;
  /**
   * The campaign's memory index: keyword search, and the place fact
   * vectors are kept. Without one, the plain word-overlap rule stands in for
   * keyword search and vectors are computed but not stored.
   */
  index?: FactRecall | null;
  limit?: number;
}

/**
 * Pick the durable facts most relevant to what is happening right now.
 *
 * Three routes in, one list out. Importance: the Warden flagged it. Words:
 * with an index, it ranks the facts that share a (stemmed) word with the
 * input; without one, the old rule asks for two shared words. Meaning: with
 * an embedding model, the closest facts by cosine — the route that makes a
 * paraphrase work, since "who owes me money?" shares one word with
 * "Magistrate Hale owes Kael ten gold", and the old rule needed two.
 *
 * Each route degrades to the one below it. Without an embedder, or when the
 * endpoint fails or serves a different model than configured, recall is
 * lexical; without an index it is the plain word rule. The turn never breaks
 * on recall. Vectors are stored in the index the first time a committed fact
 * is recalled, tagged with the model that made them, and never compared
 * across models.
 */
export async function retrieveMemories(
  state: Pick<CampaignState, "memories">,
  query: string,
  options: RecallOptions = {},
): Promise<string[]> {
  const { embedder = null, index = null } = options;
  const limit = options.limit ?? MAX_FACTS_IN_CONTEXT;
  const memories = state.memories;
  const byId = new Map(memories.map((m) => [m.id, m]));

  const lexical = new Map<Memory, number>();
  if (index) {
    for (const hit of await index.search([...words(query)], limit)) {
      const m = byId.get(hit.id);
      if (m) lexical.set(m, hit.score);
    }
  } else {
    for (const m of memories) if (overlap(m.fact, query) >= 2) lexical.set(m, keywordScore(m, query));
  }

  const similarity = new Map<Memory, number>();
  if (embedder && memories.length) {
    try {
      const [queryVector] = await embedder.embed([query]);
      if (index) {
        const known = new Map((await index.vectors(embedder.model)).map((v) => [v.id, v.vector]));
        // Only a vector from this model counts: cosine across models means nothing.
        const stale = memories.filter((m) => !known.has(m.id));
        if (stale.length) {
          const vectors = await embedder.embed(stale.map((m) => m.fact));
          for (const [i, m] of stale.entries()) {
            const vector = Float32Array.from(vectors[i]!);
            await index.setVector(m.id, embedder.model, vector);
            known.set(m.id, vector);
          }
        }
        for (const m of memories) {
          const vector = known.get(m.id);
          if (vector) similarity.set(m, cosine(queryVector!, vector));
        }
      } else {
        const vectors = await embedder.embed(memories.map((m) => m.fact));
        memories.forEach((m, i) => similarity.set(m, cosine(queryVector!, vectors[i]!)));
      }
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
  const rank = (m: Memory) => (lexical.get(m) ?? 0) + (similarity.get(m) ?? 0) * 5;
  return memories
    .filter((m) => m.importance >= 4 || lexical.has(m) || semantic.has(m))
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
