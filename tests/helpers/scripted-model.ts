import type { BetaContentBlock, BetaMessage, BetaStopReason } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { ModelClient, ModelRequest } from "../../src/agent/model";

export type Turn = { content: BetaContentBlock[]; stop_reason?: BetaStopReason };
/** A scripted turn may inspect the request (e.g. to read the previous tool results). */
export type Step = Turn | ((request: ModelRequest) => Turn);

/**
 * Deterministic stand-in for Claude: returns pre-scripted assistant turns in order.
 * Lets tests drive the real LangGraph workflow, real tools and real validation without network calls.
 */
export class ScriptedModel implements ModelClient {
  readonly requests: ModelRequest[] = [];
  private idCounter = 0;

  constructor(
    private readonly steps: Step[],
    /** Used when the script runs out (e.g. to simulate a model that never stops searching). */
    private readonly fallback?: Step,
  ) {}

  async createMessage(request: ModelRequest): Promise<BetaMessage> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const step = this.steps[this.requests.length - 1] ?? this.fallback;
    if (!step) throw new Error(`ScriptedModel: no step for request #${this.requests.length}`);
    const turn = typeof step === "function" ? step(request) : step;
    const stop = turn.stop_reason ?? (turn.content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn");
    return {
      id: `msg_${++this.idCounter}`,
      type: "message",
      role: "assistant",
      model: "scripted-model",
      content: turn.content,
      stop_reason: stop,
      stop_sequence: null,
      stop_details: null,
      usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    } as unknown as BetaMessage;
  }
}

let toolIds = 0;
export function toolUse(name: string, input: Record<string, unknown>): BetaContentBlock {
  return { type: "tool_use", id: `toolu_${++toolIds}`, name, input } as BetaContentBlock;
}
export function text(t: string): BetaContentBlock {
  return { type: "text", text: t, citations: null } as BetaContentBlock;
}
export function thinking(t: string): BetaContentBlock {
  return { type: "thinking", thinking: t, signature: "sig" } as BetaContentBlock;
}

/** The text of the tool_result blocks in the last user message of a request. */
export function lastToolResults(request: ModelRequest): Array<{ content: string; is_error?: boolean }> {
  const last = request.messages.at(-1);
  if (!last || !Array.isArray(last.content)) return [];
  return last.content
    .filter((b) => b.type === "tool_result")
    .map((b) => ({ content: String((b as { content: unknown }).content), is_error: (b as { is_error?: boolean }).is_error }));
}
