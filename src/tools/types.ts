/** A line range of a repository file whose content was shown to the agent by a tool. */
export interface ObservedRange {
  file: string;
  startLine: number;
  endLine: number;
}

export interface ToolOutput {
  /** Text returned to the model as the tool_result content. */
  text: string;
  isError: boolean;
  /** Line ranges this output showed (used to verify that report evidence was actually seen). */
  observed: ObservedRange[];
  /** One-line summary for the terminal trace. */
  summary: string;
}

/** Raised for bad tool input (invalid path, out-of-range lines). Becomes an is_error tool_result, not a crash. */
export class ToolInputError extends Error {}
