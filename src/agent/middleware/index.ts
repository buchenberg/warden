/**
 * The default pipeline: the same behavior the loop had before the
 * middleware refactor, expressed as ordered units. Order matters —
 * recording precedes summarization because the summarizer reads the
 * transcript the recorder just extended.
 */
import type { TurnMiddleware } from "../pipeline.js";
import type { Llm } from "../llm.js";
import { contextAssembly } from "./context-assembly.js";
import { transcriptRecorder } from "./transcript-recorder.js";
import { rollingSummary } from "./rolling-summary.js";
import { debugLog } from "./debug-log.js";

export function defaultPipeline(llm: Llm, env: NodeJS.ProcessEnv = process.env): TurnMiddleware[] {
  return [contextAssembly(), debugLog(env), transcriptRecorder(), rollingSummary(llm)];
}
