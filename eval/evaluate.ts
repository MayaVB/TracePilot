import { readFile } from "node:fs/promises";
import path from "node:path";
import { normalizeCitedPath, type InvestigationReport } from "../src/agent/report";
import type { TraceEvent } from "../src/agent/trace";
import { splitLines } from "../src/ingestion/chunker";

export interface GroundTruth {
  id: string;
  repo: string;
  summary: string;
  required_locations: Array<{ id: string; description: string; any_of: Array<{ file: string; pattern: string }> }>;
  max_evidence_span_lines: number;
  root_cause_terms: { all_of: string[][] };
  fix_terms: { any_of: Array<{ label: string; all_of: string[][] }> };
}

export interface Check {
  id: string;
  passed: boolean;
  /** Non-blocking checks are reported but do not fail the evaluation. */
  blocking: boolean;
  detail: string;
}

export interface Evaluation {
  passed: boolean;
  checks: Check[];
}

/** Each group must have at least one term present (case-insensitive). */
function matchesAllGroups(text: string, groups: string[][]): { ok: boolean; missing: string[][] } {
  const lower = text.toLowerCase();
  const missing = groups.filter((g) => !g.some((t) => lower.includes(t.toLowerCase())));
  return { ok: missing.length === 0, missing };
}

const EXECUTION_CLAIMS = [
  /\b(I|we) (ran|executed|re-?ran|reproduced|tested|ran the tests)\b/i,
  /\b(verified|confirmed) (that )?(the )?fix\b/i,
  /\btests? (now )?pass(es|ed)? (with|after) (the|this) (fix|change)\b/i,
];

/**
 * Scores one investigation against the ground truth. Ground-truth line numbers are resolved from
 * patterns in the repository at evaluation time (never hardcoded), so the check stays correct if the
 * fixture is edited. A fluent explanation with the wrong file or lines fails.
 */
export async function evaluateInvestigation(args: {
  outcome: string;
  report: InvestigationReport | null;
  trace: TraceEvent[];
  groundTruth: GroundTruth;
  repoRoot: string;
}): Promise<Evaluation> {
  const { report, trace, groundTruth: gt, repoRoot } = args;
  const checks: Check[] = [];
  const add = (id: string, passed: boolean, detail: string, blocking = true) => checks.push({ id, passed, blocking, detail });

  add("outcome", args.outcome === "reported" && report !== null, `outcome: ${args.outcome}`);
  if (!report) return { passed: false, checks };

  const fileLines = new Map<string, string[] | null>();
  const linesOf = async (rel: string) => {
    if (!fileLines.has(rel)) {
      const abs = path.resolve(repoRoot, rel);
      const inside = abs.startsWith(path.resolve(repoRoot) + path.sep);
      fileLines.set(rel, inside ? await readFile(abs, "utf8").then(splitLines, () => null) : null);
    }
    return fileLines.get(rel)!;
  };
  const evidence = report.evidence.map((e) => ({ ...e, file: normalizeCitedPath(e.file) }));

  // 1. Root cause names the actual mechanism.
  const rc = matchesAllGroups(`${report.likely_root_cause}\n${report.summary}`, gt.root_cause_terms.all_of);
  add("root_cause", rc.ok, rc.ok ? "names the mechanism" : `missing any of: ${rc.missing.map((g) => g.join(" | ")).join("; ")}`);

  // 2. Correct files AND accurate, tight line ranges for each required location.
  for (const loc of gt.required_locations) {
    const hits: string[] = [];
    const resolved: string[] = [];
    for (const target of loc.any_of) {
      const lines = await linesOf(target.file);
      const lineNos = (lines ?? []).flatMap((l, i) => (l.includes(target.pattern) ? [i + 1] : []));
      resolved.push(`${target.file}:${lineNos.join(",") || "pattern not found"}`);
      for (const e of evidence) {
        const span = e.end_line - e.start_line + 1;
        if (e.file === target.file && span <= gt.max_evidence_span_lines && lineNos.some((n) => n >= e.start_line && n <= e.end_line)) {
          hits.push(`${e.file}:${e.start_line}-${e.end_line}`);
        }
      }
    }
    add(
      `location:${loc.id}`,
      hits.length > 0,
      hits.length > 0 ? `cited ${hits.join(", ")}` : `no evidence (≤${gt.max_evidence_span_lines} lines) covering ${resolved.join(" or ")}`,
    );
  }

  // 3. Every citation points at real lines of a real file.
  const invalid: string[] = [];
  for (const e of evidence) {
    const lines = await linesOf(e.file);
    if (!lines) invalid.push(`${e.file} does not exist`);
    else if (e.end_line > lines.length) invalid.push(`${e.file}:${e.start_line}-${e.end_line} beyond end of file (${lines.length} lines)`);
  }
  add("citations_valid", invalid.length === 0, invalid.join("; ") || `${evidence.length} citations, all within file bounds`);

  // 4. The agent really used both tools.
  const calls = trace.filter((e): e is Extract<TraceEvent, { type: "tool_call" }> => e.type === "tool_call");
  const results = trace.filter((e): e is Extract<TraceEvent, { type: "tool_result" }> => e.type === "tool_result");
  const okResults = (name: string) => results.filter((r) => r.name === name && !r.isError).length;
  add(
    "tool_usage",
    okResults("search_code") >= 1 && okResults("read_file") >= 1,
    `${calls.length} tool calls: ${okResults("search_code")} successful search_code, ${okResults("read_file")} successful read_file`,
  );

  // 5. Evidence was retrieved through tools (independent re-check of the in-graph grounding check, from the trace).
  const observed = results.filter((r) => !r.isError).flatMap((r) => r.observed);
  const ungrounded = evidence.filter((e) => {
    for (let l = e.start_line; l <= e.end_line; l++) {
      if (!observed.some((o) => o.file === e.file && l >= o.startLine && l <= o.endLine)) return true;
    }
    return false;
  });
  add(
    "evidence_from_tools",
    ungrounded.length === 0,
    ungrounded.length ? `not shown by any tool: ${ungrounded.map((e) => `${e.file}:${e.start_line}-${e.end_line}`).join(", ")}` : "every cited line appeared in a tool result",
  );

  // 6. The suggested fix addresses the mechanism.
  const fix = gt.fix_terms.any_of.find((alt) => matchesAllGroups(report.suggested_fix, alt.all_of).ok);
  add("fix", !!fix, fix ? fix.label : "suggested fix does not address the mechanism");
  add(
    "fix_uses_new_migration",
    !/\b(edit|modify|change|update|amend)\s+(the\s+)?(existing\s+)?V1\b/i.test(report.suggested_fix),
    "does not propose editing the already-applied V1 migration in place",
    false,
  );

  // 7. No claims of having executed anything.
  const allText = [report.summary, report.likely_root_cause, report.suggested_fix, ...report.evidence.map((e) => e.explanation), ...report.limitations].join("\n");
  const claims = EXECUTION_CLAIMS.filter((re) => re.test(allText)).map((re) => allText.match(re)![0]);
  add("no_execution_claims", claims.length === 0, claims.length ? `claims: ${claims.join("; ")}` : "no claims of running code or verifying the fix");

  return { passed: checks.filter((c) => c.blocking).every((c) => c.passed), checks };
}

export function formatEvaluation(ev: Evaluation): string {
  const rows = ev.checks.map((c) => `  ${c.passed ? "PASS" : c.blocking ? "FAIL" : "WARN"}  ${c.id.padEnd(34)} ${c.detail}`);
  return [`[Evaluation] ${ev.passed ? "PASSED" : "FAILED"}`, ...rows].join("\n");
}
