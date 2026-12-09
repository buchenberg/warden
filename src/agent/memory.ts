/**
 * Tiered memory: durable facts (add_memory) retrieved into context, plus a
 * rolling summary of turns that fall out of the recent-transcript window.
 */
import { KEEP_RECENT_TURNS, type Llm } from "./llm.js";
import type { CampaignState, Turn } from "../store/state.js";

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

/** Pick the durable facts most relevant to what is happening right now. */
export function retrieveMemories(
  state: Pick<CampaignState, "memories">,
  query: string,
  limit = MAX_FACTS_IN_CONTEXT,
): string[] {
  return [...state.memories]
    .filter((m) => m.importance >= 4 || overlap(m.fact, query) >= 2)
    .sort((a, b) => overlap(b.fact, query) * 2 + b.importance - (overlap(a.fact, query) * 2 + a.importance))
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
