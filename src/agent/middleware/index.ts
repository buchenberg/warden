/**
 * The default pipeline: the same behavior the loop had before the
 * middleware refactor, expressed as ordered units. Order matters —
 * recording precedes persistence (the persister commits what the recorder
 * wrote), and persistence precedes summarization (durability first).
 */
import type { TurnMiddleware } from "../pipeline.js";
import type { Llm } from "../llm.js";
import type { Embedder } from "../embeddings.js";
import type { Tool } from "../../tools/index.js";
import type { CampaignStore } from "../../store/campaign-store.js";
import { contextAssembly } from "./context-assembly.js";
import { transcriptRecorder } from "./transcript-recorder.js";
import { rollingSummary } from "./rolling-summary.js";
import { debugLog } from "./debug-log.js";
import { turnPersister } from "./turn-persister.js";
import { gameEvents } from "./events.js";
import { bookkeeper as bookkeeperUnit } from "./bookkeeper.js";

export function defaultPipeline(
  llm: Llm,
  opts: {
    store?: CampaignStore;
    env?: NodeJS.ProcessEnv;
    /** Semantic fact recall when an embedding model is configured; null keeps the keyword rule. */
    embedder?: Embedder | null;
    /** Present when a bookkeeper model is configured: the split is active. */
    bookkeeper?: { llm: Llm; tools: Map<string, Tool> };
  } = {},
): TurnMiddleware[] {
  const pipeline = [
    contextAssembly({
      embedder: opts.embedder ?? null,
      indexFor: opts.store ? (state) => opts.store!.memoryIndex(state) : null,
    }),
    debugLog(opts.env ?? process.env),
  ];
  // Before the transcript recorder: its calls belong to this turn's recorded
  // tool log; before the persister: the commit includes them.
  if (opts.bookkeeper) pipeline.push(bookkeeperUnit(opts.bookkeeper.llm, opts.bookkeeper.tools));
  pipeline.push(transcriptRecorder());
  if (opts.store) pipeline.push(turnPersister(opts.store));
  // events after the persister: narration is announced once the turn is
  // durable, but before the summarizer's extra LLM call delays the render.
  pipeline.push(gameEvents());
  pipeline.push(rollingSummary(llm));
  return pipeline;
}
