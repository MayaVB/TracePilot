import { appendFileSync } from "node:fs";
import type { InvestigationReport } from "./report";
import type { ObservedRange } from "../tools/types";

/**
 * Investigation trace: every model response, tool call and tool result, in order.
 * Listeners render it live (terminal) and persist it (JSONL, appended per event so a crash
 * still leaves a usable partial trace). Contains no credentials: only prompts, model output
 * and repository content that passed the ingestion filter.
 */
export type TraceEventBody =
  | { type: "run_start"; repo: string; snapshotId: number | null; model: string; effort: string; errorReport: string; limits: object }
  | { type: "model_response"; call: number; stopReason: string | null; usage: TokenUsage; servedBy: string }
  | { type: "thinking"; text: string }
  | { type: "assistant_text"; text: string }
  | { type: "fallback"; from: string; to: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; isError: boolean; summary: string; output: string; observed: ObservedRange[] }
  | { type: "report_rejected"; id: string; problems: string[] }
  | { type: "report_accepted"; id: string; report: InvestigationReport }
  | { type: "nudge"; message: string }
  | { type: "run_end"; outcome: string; detail: string | null; toolCalls: number; modelCalls: number; totalTokens: number };

export type TraceEvent = TraceEventBody & { seq: number; ts: string };

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export class TraceRecorder {
  readonly events: TraceEvent[] = [];
  private readonly listeners: Array<(e: TraceEvent) => void> = [];

  on(listener: (e: TraceEvent) => void): this {
    this.listeners.push(listener);
    return this;
  }

  emit(body: TraceEventBody): void {
    const event = { ...body, seq: this.events.length + 1, ts: new Date().toISOString() } as TraceEvent;
    this.events.push(event);
    for (const l of this.listeners) l(event);
  }

  /** Tool calls actually executed, in order (for evaluation). */
  toolCalls(): Array<Extract<TraceEvent, { type: "tool_call" }>> {
    return this.events.filter((e): e is Extract<TraceEvent, { type: "tool_call" }> => e.type === "tool_call");
  }
}

export function jsonlWriter(filePath: string): (e: TraceEvent) => void {
  return (e) => appendFileSync(filePath, JSON.stringify(e) + "\n");
}

const indent = (text: string, prefix = "  ") => text.split("\n").map((l) => prefix + l).join("\n");
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Human-readable live trace. */
export function terminalPrinter(log: (line: string) => void = console.log): (e: TraceEvent) => void {
  return (e) => {
    switch (e.type) {
      case "run_start":
        log(`[Agent] Starting investigation of ${e.repo} (${e.model}, effort ${e.effort})`);
        break;
      case "thinking":
        if (e.text.trim()) log(`\n[Thinking]\n${indent(clip(e.text.trim(), 1200))}`);
        break;
      case "assistant_text":
        if (e.text.trim()) log(`\n[Agent]\n${indent(e.text.trim())}`);
        break;
      case "fallback":
        log(`\n[Model] ${e.from} declined; continued on ${e.to}`);
        break;
      case "tool_call": {
        const input = e.input as Record<string, unknown>;
        if (e.name === "search_code") log(`\n[Tool] search_code\n  Query: ${input.query} (top_k=${input.top_k})`);
        else if (e.name === "read_file") {
          const range = input.start_line || input.end_line ? ` lines ${input.start_line ?? 1}-${input.end_line ?? "end"}` : "";
          log(`\n[Tool] read_file\n  Path: ${input.path}${range}`);
        } else if (e.name === "submit_report") log(`\n[Tool] submit_report`);
        else log(`\n[Tool] ${e.name} ${JSON.stringify(e.input)}`);
        break;
      }
      case "tool_result":
        log(`[Result${e.isError ? " ERROR" : ""}]\n${indent(e.summary)}`);
        break;
      case "report_rejected":
        log(`[Report rejected]\n${indent(e.problems.join("\n"))}`);
        break;
      case "report_accepted":
        log(`[Report accepted]`);
        break;
      case "nudge":
        log(`\n[Harness] ${e.message}`);
        break;
      case "model_response":
        break;
      case "run_end":
        log(
          `\n[Agent] Finished: ${e.outcome}${e.detail ? ` (${e.detail})` : ""} — ` +
            `${e.toolCalls} tool calls, ${e.modelCalls} model calls, ${e.totalTokens.toLocaleString("en-US")} tokens`,
        );
        break;
    }
  };
}

export function formatReport(report: InvestigationReport): string {
  const lines = [
    "[Final Report]",
    `Summary: ${report.summary}`,
    "",
    `Likely root cause: ${report.likely_root_cause}`,
    "",
    "Evidence:",
    ...report.evidence.map((e) => `  - ${e.file}:${e.start_line}-${e.end_line}\n${indent(e.explanation, "      ")}`),
    "",
    `Suggested fix: ${report.suggested_fix}`,
    "",
    `Confidence: ${report.confidence}`,
    "Limitations:",
    ...(report.limitations.length ? report.limitations.map((l) => `  - ${l}`) : ["  (none stated)"]),
  ];
  return lines.join("\n");
}
