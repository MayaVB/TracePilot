import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { InvestigationReport } from "../../src/agent/report";
import type { TraceEvent } from "../../src/agent/trace";
import { PROJECT_ROOT } from "../../src/config";
import { evaluateInvestigation, type GroundTruth } from "../../eval/evaluate";
import { parseSurefireXml } from "../../eval/verify-bug";

const FIXTURE = path.join(PROJECT_ROOT, "eval", "fixtures", "payment-status-constraint");
const REPO = path.join(PROJECT_ROOT, "demo", "spring-app");
const V1 = "src/main/resources/db/migration/V1__create_payments_table.sql";
const SERVICE = "src/main/java/com/example/payments/payment/PaymentService.java";

let gt: GroundTruth;
let checkLine: number;
let authorizedLine: number;

async function lineOf(file: string, needle: string): Promise<number> {
  const lines = (await readFile(path.join(REPO, file), "utf8")).split("\n");
  return lines.findIndex((l) => l.includes(needle)) + 1;
}

beforeAll(async () => {
  gt = JSON.parse(await readFile(path.join(FIXTURE, "ground-truth.json"), "utf8"));
  checkLine = await lineOf(V1, "CONSTRAINT chk_payment_status CHECK");
  authorizedLine = await lineOf(SERVICE, "? PaymentStatus.AUTHORIZED");
});

function correctReport(): InvestigationReport {
  return {
    summary: "Small payments fail because the AUTHORIZED status violates the status check constraint.",
    likely_root_cause:
      "PaymentService sets AUTHORIZED for payments up to 1000.00, but chk_payment_status only allows PENDING, COMPLETED, FAILED.",
    evidence: [
      { file: V1, start_line: checkLine, end_line: checkLine, explanation: "Allowed statuses." },
      { file: SERVICE, start_line: authorizedLine - 1, end_line: authorizedLine, explanation: "Initial status AUTHORIZED." },
    ],
    suggested_fix: "Add a new Flyway migration (V3) that drops and recreates chk_payment_status to include 'AUTHORIZED'.",
    confidence: "high",
    limitations: ["The code was not executed."],
  };
}

/** A trace in which the agent searched and read both files in full. */
function traceThatSaw(files: Array<[string, number, number]>): TraceEvent[] {
  const base = { seq: 0, ts: "" };
  return [
    { ...base, type: "tool_call", id: "1", name: "search_code", input: {} },
    { ...base, type: "tool_result", id: "1", name: "search_code", isError: false, summary: "", output: "", observed: [] },
    ...files.flatMap(([file, startLine, endLine], i): TraceEvent[] => [
      { ...base, type: "tool_call", id: `r${i}`, name: "read_file", input: { path: file } },
      { ...base, type: "tool_result", id: `r${i}`, name: "read_file", isError: false, summary: "", output: "", observed: [{ file, startLine, endLine }] },
    ]),
  ];
}

const fullTrace = () => traceThatSaw([[V1, 1, 12], [SERVICE, 1, 42]]);

async function evaluate(report: InvestigationReport | null, trace = fullTrace(), outcome = "reported") {
  return evaluateInvestigation({ outcome, report, trace, groundTruth: gt, repoRoot: REPO });
}
const failedIds = (ev: Awaited<ReturnType<typeof evaluate>>) => ev.checks.filter((c) => !c.passed).map((c) => c.id);

describe("evaluateInvestigation", () => {
  it("passes a correct, grounded report with accurate lines", async () => {
    const ev = await evaluate(correctReport());
    expect(failedIds(ev)).toEqual([]);
    expect(ev.passed).toBe(true);
  });

  it("accepts PaymentStatus.java as the application-side location", async () => {
    const r = correctReport();
    const enumFile = "src/main/java/com/example/payments/payment/PaymentStatus.java";
    const line = await lineOf(enumFile, "AUTHORIZED,");
    r.evidence[1] = { file: enumFile, start_line: line, end_line: line, explanation: "New enum value." };
    const ev = await evaluate(r, traceThatSaw([[V1, 1, 12], [enumFile, 1, 12]]));
    expect(ev.passed).toBe(true);
  });

  it("fails when there is no report", async () => {
    const ev = await evaluate(null, fullTrace(), "budget_exhausted");
    expect(ev.passed).toBe(false);
  });

  it("fails a fluent but wrong diagnosis", async () => {
    const r = correctReport();
    r.likely_root_cause = "The merchant_reference unique index rejects duplicate references.";
    r.summary = "Duplicate merchant references.";
    expect(failedIds(await evaluate(r))).toContain("root_cause");
  });

  it("fails when the migration is not cited", async () => {
    const r = correctReport();
    r.evidence = [r.evidence[1]!];
    expect(failedIds(await evaluate(r))).toContain("location:check_constraint");
  });

  it("fails inaccurate line numbers (right file, wrong lines)", async () => {
    const r = correctReport();
    r.evidence[0] = { ...r.evidence[0]!, start_line: 1, end_line: 3 };
    expect(failedIds(await evaluate(r))).toContain("location:check_constraint");
  });

  it("fails vague whole-file citations", async () => {
    const r = correctReport();
    r.evidence[1] = { ...r.evidence[1]!, start_line: 1, end_line: 42 };
    expect(failedIds(await evaluate(r))).toContain("location:authorized_status_written");
  });

  it("fails citations beyond the end of a file or of non-existent files", async () => {
    const r = correctReport();
    r.evidence.push({ file: V1, start_line: 10, end_line: 400, explanation: "x" }, { file: "src/Nope.java", start_line: 1, end_line: 2, explanation: "x" });
    expect(failedIds(await evaluate(r))).toContain("citations_valid");
  });

  it("fails evidence that no tool ever returned", async () => {
    expect(failedIds(await evaluate(correctReport(), traceThatSaw([[SERVICE, 1, 42]])))).toContain("evidence_from_tools");
  });

  it("fails when read_file was never used", async () => {
    const trace = fullTrace().map((e) => (e.type === "tool_result" ? { ...e, name: "search_code" } : e)) as TraceEvent[];
    expect(failedIds(await evaluate(correctReport(), trace))).toContain("tool_usage");
  });

  it("fails a fix that does not address the mechanism", async () => {
    const r = correctReport();
    r.suggested_fix = "Add retries around the repository call.";
    expect(failedIds(await evaluate(r))).toContain("fix");
  });

  it("fails reports that claim to have executed code", async () => {
    const r = correctReport();
    r.limitations = ["I ran the tests after applying the migration and they pass."];
    expect(failedIds(await evaluate(r))).toContain("no_execution_claims");
  });

  it("warns (non-blocking) when the fix edits the applied V1 migration", async () => {
    const r = correctReport();
    r.suggested_fix = "Edit the existing V1 migration to add 'AUTHORIZED' to chk_payment_status.";
    const ev = await evaluate(r);
    expect(ev.checks.find((c) => c.id === "fix_uses_new_migration")).toMatchObject({ passed: false, blocking: false });
    expect(ev.passed).toBe(true);
  });
});

describe("parseSurefireXml", () => {
  it("extracts test cases and the CDATA stack trace of errors", () => {
    const xml = `<testsuite>
  <testcase name="ok" classname="T" time="0.1"><system-out><![CDATA[log]]></system-out></testcase>
  <testcase name="bad" classname="T" time="0.1">
    <error message="Boom: &quot;X&quot;&#10;more" type="jakarta.servlet.ServletException"><![CDATA[jakarta.servlet.ServletException: Boom
	at A.b(A.java:1)]]></error>
  </testcase>
  <testcase name="skipped" classname="T" time="0"/>
</testsuite>`;
    const res = parseSurefireXml(xml);
    expect(res.map((r) => r.name)).toEqual(["ok", "bad", "skipped"]);
    expect(res[1]!.problem).toMatchObject({ kind: "error", type: "jakarta.servlet.ServletException", message: 'Boom: "X"\nmore' });
    expect(res[1]!.problem!.stackTrace).toBe("jakarta.servlet.ServletException: Boom\n\tat A.b(A.java:1)");
  });
});

describe("ground-truth isolation", () => {
  it("keeps the fixture and ground truth outside the indexed repository root", () => {
    expect(path.relative(REPO, FIXTURE).startsWith("..")).toBe(true);
  });

  it("the shipped demo app does not contain the fix", async () => {
    await expect(readFile(path.join(REPO, "src/main/resources/db/migration/V3__allow_authorized_status.sql"))).rejects.toThrow();
  });
});
