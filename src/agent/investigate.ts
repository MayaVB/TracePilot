import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { buildInvestigationGraph, type AgentDeps, type Outcome } from "./graph";
import { userPrompt } from "./prompts";
import type { InvestigationReport } from "./report";

export interface InvestigationInput {
  repoLabel: string;
  snapshotId: number | null;
  errorReport: string;
}

export interface InvestigationResult {
  outcome: Outcome;
  detail: string | null;
  report: InvestigationReport | null;
  toolCalls: number;
  modelCalls: number;
  totalTokens: number;
  messages: BetaMessageParam[];
}

export async function runInvestigation(deps: AgentDeps, input: InvestigationInput): Promise<InvestigationResult> {
  deps.trace.emit({
    type: "run_start",
    repo: input.repoLabel,
    snapshotId: input.snapshotId,
    model: deps.modelId,
    effort: deps.effort,
    errorReport: input.errorReport,
    limits: deps.limits,
  });

  const graph = buildInvestigationGraph(deps);
  // Each loop iteration visits at most 2 nodes; the recursion limit is a backstop behind the explicit budgets.
  const final = await graph.invoke(
    { messages: [{ role: "user", content: userPrompt(input.repoLabel, input.errorReport) }] },
    { recursionLimit: 2 * (deps.limits.maxModelCalls + 3) + 2 },
  );

  const result: InvestigationResult = {
    outcome: final.outcome ?? "model_error",
    detail: final.outcomeDetail,
    report: final.report,
    toolCalls: final.toolCalls,
    modelCalls: final.modelCalls,
    totalTokens: final.totalTokens,
    messages: final.messages,
  };
  deps.trace.emit({
    type: "run_end",
    outcome: result.outcome,
    detail: result.detail,
    toolCalls: result.toolCalls,
    modelCalls: result.modelCalls,
    totalTokens: result.totalTokens,
  });
  return result;
}
