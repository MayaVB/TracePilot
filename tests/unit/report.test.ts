import { describe, expect, it } from "vitest";
import { checkGrounding, InvestigationReportSchema, SUBMIT_REPORT_TOOL, type InvestigationReport } from "../../src/agent/report";

const valid: InvestigationReport = {
  summary: "Creating a payment fails.",
  likely_root_cause: "Column mismatch.",
  evidence: [{ file: "src/A.java", start_line: 10, end_line: 12, explanation: "The insert." }],
  suggested_fix: "Add a migration.",
  confidence: "medium",
  limitations: ["Did not run the code."],
};

describe("InvestigationReportSchema", () => {
  it("accepts a well-formed report", () => {
    expect(InvestigationReportSchema.parse(valid)).toEqual(valid);
  });

  it.each([
    ["missing field", { ...valid, suggested_fix: undefined }],
    ["confidence outside the enum", { ...valid, confidence: "certain" }],
    ["numeric confidence", { ...valid, confidence: 0.93 }],
    ["inverted line range", { ...valid, evidence: [{ ...valid.evidence[0]!, start_line: 12, end_line: 10 }] }],
    ["line 0", { ...valid, evidence: [{ ...valid.evidence[0]!, start_line: 0 }] }],
    ["fractional line", { ...valid, evidence: [{ ...valid.evidence[0]!, end_line: 11.5 }] }],
    ["empty root cause", { ...valid, likely_root_cause: "" }],
    ["no evidence but high confidence", { ...valid, evidence: [], confidence: "high" }],
  ])("rejects %s", (_label, input) => {
    expect(InvestigationReportSchema.safeParse(input).success).toBe(false);
  });

  it("allows an evidence-free report only with low confidence", () => {
    expect(InvestigationReportSchema.safeParse({ ...valid, evidence: [], confidence: "low" }).success).toBe(true);
  });

  it("stays in sync with the submit_report tool's JSON schema", () => {
    const schema = SUBMIT_REPORT_TOOL.input_schema as { properties: Record<string, any>; required: string[] };
    const zodShape = InvestigationReportSchema.def.shape ?? (InvestigationReportSchema as any).shape;
    expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(zodShape).sort());
    expect([...schema.required].sort()).toEqual(Object.keys(zodShape).sort());
    expect(schema.properties.confidence.enum).toEqual(["low", "medium", "high"]);
    expect(Object.keys(schema.properties.evidence.items.properties).sort()).toEqual(["end_line", "explanation", "file", "start_line"]);
  });
});

describe("checkGrounding", () => {
  const observed = [
    { file: "src/A.java", startLine: 1, endLine: 60 },
    { file: "src/A.java", startLine: 51, endLine: 110 },
    { file: "db/V1.sql", startLine: 1, endLine: 8 },
  ];

  it("accepts evidence inside ranges the agent saw, including across adjacent observations", () => {
    const report = { ...valid, evidence: [{ ...valid.evidence[0]!, start_line: 55, end_line: 105 }] };
    expect(checkGrounding(report, observed)).toEqual([]);
  });

  it("normalises ./ prefixes in cited paths", () => {
    expect(checkGrounding({ ...valid, evidence: [{ ...valid.evidence[0]!, file: "./src/A.java" }] }, observed)).toEqual([]);
  });

  it("rejects files the agent never saw", () => {
    const problems = checkGrounding({ ...valid, evidence: [{ ...valid.evidence[0]!, file: "src/Other.java" }] }, observed);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/never returned/);
  });

  it("rejects line ranges extending beyond what the agent saw", () => {
    const report = { ...valid, evidence: [{ ...valid.evidence[0]!, file: "db/V1.sql", start_line: 5, end_line: 12 }] };
    const problems = checkGrounding(report, observed);
    expect(problems[0]).toMatch(/lines you have not seen \(9-12\)/);
  });
});
