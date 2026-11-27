import type { BetaTool } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import type { ObservedRange } from "../tools/types";

export const EvidenceSchema = z
  .object({
    file: z.string().min(1),
    start_line: z.number().int().min(1),
    end_line: z.number().int().min(1),
    explanation: z.string().min(1),
  })
  .refine((e) => e.end_line >= e.start_line, { message: "end_line must be >= start_line" });

export const InvestigationReportSchema = z
  .object({
    summary: z.string().min(1),
    likely_root_cause: z.string().min(1),
    evidence: z.array(EvidenceSchema),
    suggested_fix: z.string().min(1),
    confidence: z.enum(["low", "medium", "high"]),
    limitations: z.array(z.string()),
  })
  .refine((r) => r.evidence.length > 0 || r.confidence === "low", {
    message: "A report without evidence must have confidence 'low'",
    path: ["confidence"],
  });

export type InvestigationReport = z.infer<typeof InvestigationReportSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;

/**
 * Tool through which the agent delivers its final report. A tool (instead of free text or
 * forced tool_choice, which current Claude models reject) lets the graph validate the report and
 * send concrete corrections back to the model. The JSON schema is hand-written to stay within
 * strict-mode features; Zod enforces the remaining constraints after the call. A unit test keeps
 * the two in sync.
 */
export const SUBMIT_REPORT_TOOL: BetaTool = {
  name: "submit_report",
  description:
    "Submit the final investigation report. Call this exactly once, when you are done investigating. " +
    "Every evidence item must cite a file path and a line range that you saw in a search_code or read_file result.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "Two or three sentences: what fails and why." },
      likely_root_cause: { type: "string", description: "The most likely root cause, specific to this code base." },
      evidence: {
        type: "array",
        description: "Code locations supporting the diagnosis. Keep line ranges tight: the lines that matter.",
        items: {
          type: "object",
          properties: {
            file: { type: "string", description: "Repository-relative path exactly as returned by the tools." },
            start_line: { type: "integer", description: "First relevant line (1-based)." },
            end_line: { type: "integer", description: "Last relevant line (inclusive)." },
            explanation: { type: "string", description: "What these lines show and how they relate to the error." },
          },
          required: ["file", "start_line", "end_line", "explanation"],
          additionalProperties: false,
        },
      },
      suggested_fix: { type: "string", description: "A concrete, technically reasonable fix. You have not applied or tested it." },
      confidence: {
        type: "string",
        enum: ["low", "medium", "high"],
        description: "Qualitative confidence in the root cause given the evidence. Not a probability.",
      },
      limitations: {
        type: "array",
        items: { type: "string" },
        description: "Missing evidence, unverified assumptions, alternative explanations not ruled out.",
      },
    },
    required: ["summary", "likely_root_cause", "evidence", "suggested_fix", "confidence", "limitations"],
    additionalProperties: false,
  },
};

/** Normalise "./src/A.java" and "src\\A.java" to "src/A.java" so citations compare equal to tool paths. */
export function normalizeCitedPath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
}

/**
 * Grounding check: every cited line must have been shown to the agent by a tool during this run.
 * Returns human-readable problems (empty = grounded). This makes "evidence comes from tool results"
 * an enforced property instead of a prompt instruction.
 */
export function checkGrounding(report: InvestigationReport, observed: ObservedRange[]): string[] {
  const seen = new Map<string, ObservedRange[]>();
  for (const r of observed) seen.set(r.file, [...(seen.get(r.file) ?? []), r]);

  const problems: string[] = [];
  report.evidence.forEach((e, i) => {
    const file = normalizeCitedPath(e.file);
    const ranges = seen.get(file);
    if (!ranges) {
      problems.push(`evidence[${i}]: "${e.file}" was never returned by search_code or read_file in this investigation.`);
      return;
    }
    const unseen: number[] = [];
    for (let line = e.start_line; line <= e.end_line; line++) {
      if (!ranges.some((r) => line >= r.startLine && line <= r.endLine)) unseen.push(line);
    }
    if (unseen.length > 0) {
      const shown = ranges.map((r) => `${r.startLine}-${r.endLine}`).join(", ");
      problems.push(
        `evidence[${i}]: ${file}:${e.start_line}-${e.end_line} includes lines you have not seen (${compressRanges(unseen)}); ` +
          `lines seen for this file: ${shown}. Read those lines first or narrow the range.`,
      );
    }
  });
  return problems;
}

function compressRanges(lines: number[]): string {
  const parts: string[] = [];
  let start = lines[0]!;
  let prev = start;
  for (const l of [...lines.slice(1), Number.NaN]) {
    if (l === prev + 1) {
      prev = l;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = prev = l;
  }
  return parts.join(", ");
}
