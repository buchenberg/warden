/**
 * The tool error contract: tools either return a successful ToolResult or
 * throw ToolError — never a "failure result" shape. The dispatcher in
 * index.ts is the only place that catches and serializes them for the
 * model, so every failure reaching the LLM has one predictable shape and
 * an error code the caller can reason about.
 */

export type ToolErrorCode =
  | "invalid_args" // the call's arguments are malformed or out of range
  | "not_found" // a named target (entity, item, weapon, campaign) does not exist
  | "invalid_operation" // the operation is well-formed but cannot apply now
  | "unavailable"; // the tool exists but is not loaded in this phase of play (see exposure.ts)

export class ToolError extends Error {
  constructor(message: string, public readonly code: ToolErrorCode = "invalid_operation") {
    super(message);
    this.name = "ToolError";
  }
}
