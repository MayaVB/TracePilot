import type {
  BetaMessage,
  BetaMessageParam,
  BetaToolResultBlockParam,
  BetaToolUseBlockParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import type { Config, InvestigationLimits } from "../config";
import { EVIDENCE_TOOL_DEFINITIONS, EVIDENCE_TOOL_NAMES, type CodeTools, type EvidenceToolName } from "../tools";
import type { ObservedRange } from "../tools/types";
import type { ModelClient, ModelRequest } from "./model";
import { NUDGE_MESSAGE, systemPrompt } from "./prompts";
import { checkGrounding, InvestigationReportSchema, SUBMIT_REPORT_TOOL, type InvestigationReport } from "./report";
import type { TokenUsage, TraceRecorder } from "./trace";

export type Outcome =
  | "reported" // a validated, grounded report was accepted
  | "budget_exhausted" // model-call or token budget hit before a report
  | "no_report" // the model kept ending its turn without calling submit_report
  | "invalid_report" // submit_report was rejected too many times
  | "refused" // the model declined (stop_reason "refusal")
  | "model_error"; // API failure after SDK retries, or a truncated response

const sum = (a: number, b: number) => a + b;
const replace = <T>(_: T, b: T) => b;

/**
 * Graph state. `messages` is the exact Claude conversation (assistant turns are appended unchanged,
 * including thinking blocks, which the API requires). Counters enforce the budgets; `observed`
 * records every line range a tool showed the model, for the grounding check.
 */
export const InvestigationState = Annotation.Root({
  messages: Annotation<BetaMessageParam[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  observed: Annotation<ObservedRange[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  toolCalls: Annotation<number>({ reducer: sum, default: () => 0 }),
  modelCalls: Annotation<number>({ reducer: sum, default: () => 0 }),
  totalTokens: Annotation<number>({ reducer: sum, default: () => 0 }),
  reportRejections: Annotation<number>({ reducer: sum, default: () => 0 }),
  nudges: Annotation<number>({ reducer: sum, default: () => 0 }),
  report: Annotation<InvestigationReport | null>({ reducer: replace, default: () => null }),
  outcome: Annotation<Outcome | null>({ reducer: replace, default: () => null }),
  outcomeDetail: Annotation<string | null>({ reducer: replace, default: () => null }),
});

export type State = typeof InvestigationState.State;
type Update = typeof InvestigationState.Update;

export interface AgentDeps {
  model: ModelClient;
  tools: CodeTools;
  trace: TraceRecorder;
  modelId: string;
  effort: Config["effort"];
  limits: InvestigationLimits;
}

export const MAX_NUDGES = 2;
export const MAX_REPORT_REJECTIONS = 3;
const MAX_OUTPUT_TOKENS = 32_000;
const TOOLS = [...EVIDENCE_TOOL_DEFINITIONS, SUBMIT_REPORT_TOOL];

export function buildRequest(deps: Pick<AgentDeps, "modelId" | "effort" | "limits">, messages: BetaMessageParam[]): ModelRequest {
  return {
    model: deps.modelId,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: systemPrompt(deps.limits),
    tools: TOOLS, // fixed order and content every turn: keeps the cached prefix valid
    messages,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: deps.effort },
    // Top-level automatic caching: caches the growing conversation prefix, so each turn re-reads earlier turns cheaply.
    cache_control: { type: "ephemeral" },
    // If the model declines for policy reasons, the API re-runs the turn on its default fallback model.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  };
}

function usageOf(m: BetaMessage): TokenUsage {
  return {
    input: m.usage.input_tokens,
    output: m.usage.output_tokens,
    cacheRead: m.usage.cache_read_input_tokens ?? 0,
    cacheWrite: m.usage.cache_creation_input_tokens ?? 0,
  };
}

function toolUsesOf(message: BetaMessageParam | undefined): BetaToolUseBlockParam[] {
  if (!message || message.role !== "assistant" || typeof message.content === "string") return [];
  return message.content.filter((b): b is BetaToolUseBlockParam => b.type === "tool_use");
}

export function buildInvestigationGraph(deps: AgentDeps) {
  const { model, tools, trace, limits } = deps;

  async function callModel(state: State): Promise<Update> {
    if (state.modelCalls >= limits.maxModelCalls) {
      return { outcome: "budget_exhausted", outcomeDetail: `reached the limit of ${limits.maxModelCalls} model requests` };
    }
    if (state.totalTokens >= limits.maxTotalTokens) {
      return { outcome: "budget_exhausted", outcomeDetail: `reached the limit of ${limits.maxTotalTokens} tokens` };
    }

    let response: BetaMessage;
    try {
      response = await model.createMessage(buildRequest(deps, state.messages));
    } catch (err) {
      return { outcome: "model_error", outcomeDetail: err instanceof Error ? err.message : String(err) };
    }

    const usage = usageOf(response);
    const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    trace.emit({ type: "model_response", call: state.modelCalls + 1, stopReason: response.stop_reason, usage, servedBy: response.model });
    for (const block of response.content) {
      if (block.type === "thinking") trace.emit({ type: "thinking", text: block.thinking });
      else if (block.type === "text") trace.emit({ type: "assistant_text", text: block.text });
      else if (block.type === "fallback") trace.emit({ type: "fallback", from: block.from.model, to: block.to.model });
      else if (block.type === "tool_use") trace.emit({ type: "tool_call", id: block.id, name: block.name, input: block.input });
    }

    const update: Update = {
      messages: [{ role: "assistant", content: response.content }],
      modelCalls: 1,
      totalTokens: tokens,
    };
    if (response.stop_reason === "refusal") {
      return { ...update, outcome: "refused", outcomeDetail: response.stop_details?.explanation ?? null };
    }
    if (response.stop_reason === "max_tokens") {
      // A tool_use cut off at max_tokens may carry a truncated input; never execute it.
      return { ...update, outcome: "model_error", outcomeDetail: "response truncated at max_tokens" };
    }
    return update;
  }

  async function runTools(state: State): Promise<Update> {
    const toolUses = toolUsesOf(state.messages.at(-1));
    const results = new Map<string, BetaToolResultBlockParam>();
    const observed: ObservedRange[] = [];
    let executed = 0;
    let report: InvestigationReport | null = null;
    let rejections = 0;

    const result = (id: string, content: string, isError: boolean) =>
      results.set(id, { type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) });

    // 1. Evidence tools, in the order the model asked for them.
    for (const use of toolUses) {
      if (use.name === SUBMIT_REPORT_TOOL.name) continue;
      if (!(EVIDENCE_TOOL_NAMES as readonly string[]).includes(use.name)) {
        result(use.id, `Unknown tool "${use.name}".`, true);
        trace.emit({ type: "tool_result", id: use.id, name: use.name, isError: true, summary: "unknown tool", output: "", observed: [] });
        continue;
      }
      const used = state.toolCalls + executed;
      if (used >= limits.maxToolCalls) {
        const msg =
          `Tool budget exhausted (${limits.maxToolCalls}/${limits.maxToolCalls} calls used). Do not call search_code or ` +
          `read_file again. Call submit_report now with the evidence you have; list what you could not check under limitations.`;
        result(use.id, msg, true);
        trace.emit({ type: "tool_result", id: use.id, name: use.name, isError: true, summary: "tool budget exhausted", output: msg, observed: [] });
        continue;
      }
      executed++;
      const out = await tools.execute(use.name as EvidenceToolName, use.input);
      const remaining = limits.maxToolCalls - (used + 1);
      result(use.id, `${out.text}\n\n[${remaining} of ${limits.maxToolCalls} tool calls remaining]`, out.isError);
      observed.push(...out.observed);
      trace.emit({ type: "tool_result", id: use.id, name: use.name, isError: out.isError, summary: out.summary, output: out.text, observed: out.observed });
    }

    // 2. The final report, validated and grounding-checked before it is accepted.
    const evidenceCallsThisTurn = toolUses.some((u) => u.name !== SUBMIT_REPORT_TOOL.name);
    for (const use of toolUses.filter((u) => u.name === SUBMIT_REPORT_TOOL.name)) {
      let problems: string[];
      if (report) {
        problems = ["A report was already accepted in this turn; submit_report must be called once."];
      } else if (evidenceCallsThisTurn) {
        problems = ["Submit the report in a separate turn, after you have seen the results of your search_code/read_file calls."];
      } else if (state.toolCalls === 0) {
        problems = ["Investigate first: call search_code or read_file at least once before submitting a report."];
      } else {
        const parsed = InvestigationReportSchema.safeParse(use.input);
        problems = parsed.success
          ? checkGrounding(parsed.data, [...state.observed, ...observed])
          : parsed.error.issues.map((i) => `${i.path.join(".") || "report"}: ${i.message}`);
        if (parsed.success && problems.length === 0) report = parsed.data;
      }

      if (report && problems.length === 0) {
        result(use.id, "Report accepted.", false);
        trace.emit({ type: "report_accepted", id: use.id, report });
      } else {
        rejections++;
        result(use.id, `Report rejected:\n- ${problems.join("\n- ")}\nFix these problems and call submit_report again.`, true);
        trace.emit({ type: "report_rejected", id: use.id, problems });
      }
    }

    const update: Update = {
      // One user message holding every tool_result, in tool_use order (required by the API for parallel calls).
      messages: [{ role: "user", content: toolUses.map((u) => results.get(u.id)!) }],
      toolCalls: executed,
      observed,
      reportRejections: rejections,
    };
    if (report) return { ...update, report, outcome: "reported" };
    if (state.reportRejections + rejections >= MAX_REPORT_REJECTIONS) {
      return { ...update, outcome: "invalid_report", outcomeDetail: `report rejected ${MAX_REPORT_REJECTIONS} times` };
    }
    return update;
  }

  function nudge(state: State): Update {
    if (state.nudges >= MAX_NUDGES) {
      return { outcome: "no_report", outcomeDetail: "the model stopped without calling submit_report" };
    }
    trace.emit({ type: "nudge", message: NUDGE_MESSAGE });
    return { messages: [{ role: "user", content: NUDGE_MESSAGE }], nudges: 1 };
  }

  function routeAfterAgent(state: State): "tools" | "nudge" | typeof END {
    if (state.outcome) return END;
    return toolUsesOf(state.messages.at(-1)).length > 0 ? "tools" : "nudge";
  }

  const continueUnlessDone = (state: State) => (state.outcome ? END : "agent");

  return new StateGraph(InvestigationState)
    .addNode("agent", callModel)
    .addNode("tools", runTools)
    .addNode("nudge", nudge)
    .addEdge(START, "agent")
    .addConditionalEdges("agent", routeAfterAgent, ["tools", "nudge", END])
    .addConditionalEdges("tools", continueUnlessDone, ["agent", END])
    .addConditionalEdges("nudge", continueUnlessDone, ["agent", END])
    .compile();
}
