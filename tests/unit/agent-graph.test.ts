import { beforeAll, describe, expect, it } from "vitest";
import { MAX_NUDGES, MAX_REPORT_REJECTIONS } from "../../src/agent/graph";
import { runInvestigation } from "../../src/agent/investigate";
import type { InvestigationReport } from "../../src/agent/report";
import { TraceRecorder } from "../../src/agent/trace";
import type { InvestigationLimits } from "../../src/config";
import { chunkFile } from "../../src/ingestion/chunker";
import { listRepoFiles } from "../../src/ingestion/walker";
import type { SearchHit } from "../../src/retrieval/search";
import { createCodeTools } from "../../src/tools";
import { FakeEmbedder } from "../helpers/fake-embedder";
import { lastToolResults, ScriptedModel, text, thinking, toolUse, type Step } from "../helpers/scripted-model";
import { makeTempRepo } from "../helpers/temp-repo";

const SERVICE = `package demo;

public class OrderService {
    public Order create(OrderRequest req) {
        Order order = new Order(req.total());
        order.setState("SHIPPED");
        return repository.save(order);
    }
}
`;
const SCHEMA = `CREATE TABLE orders (
    id BIGINT PRIMARY KEY,
    state VARCHAR(10) NOT NULL CHECK (state IN ('NEW', 'PAID'))
);
`;

let root: string;
const searchFn = async (query: string, topK: number): Promise<SearchHit[]> => {
  // In-memory retrieval over the real chunker output, scored with the fake embedder.
  const embedder = new FakeEmbedder();
  const chunks = (await listRepoFiles(root)).flatMap((f) => chunkFile(f));
  const q = await embedder.embedQuery(query);
  const vecs = await embedder.embedDocuments(chunks.map((c) => c.content));
  return chunks
    .map((c, i) => ({ ...c, score: vecs[i]!.reduce((s, v, j) => s + v * q[j]!, 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map(({ filePath, startLine, endLine, content, score }) => ({ filePath, startLine, endLine, content, score }));
};

beforeAll(async () => {
  root = await makeTempRepo({
    "src/main/java/demo/OrderService.java": SERVICE,
    "src/main/resources/db/migration/V1__orders.sql": SCHEMA,
    ".env": "SECRET=never\n",
  });
});

const LIMITS: InvestigationLimits = { maxToolCalls: 6, maxModelCalls: 10, maxTotalTokens: 1_000_000 };

function goodReport(): InvestigationReport {
  return {
    summary: "Order creation violates the state check constraint.",
    likely_root_cause: "OrderService sets state SHIPPED, which the CHECK constraint does not allow.",
    evidence: [
      { file: "src/main/java/demo/OrderService.java", start_line: 6, end_line: 6, explanation: "Sets SHIPPED." },
      { file: "src/main/resources/db/migration/V1__orders.sql", start_line: 3, end_line: 3, explanation: "Allows NEW, PAID." },
    ],
    suggested_fix: "Initialise new orders as NEW.",
    confidence: "high",
    limitations: [],
  };
}

async function run(steps: Step[], opts: { limits?: InvestigationLimits; fallback?: Step } = {}) {
  const model = new ScriptedModel(steps, opts.fallback);
  const trace = new TraceRecorder();
  const result = await runInvestigation(
    { model, tools: createCodeTools(root, searchFn), trace, modelId: "test-model", effort: "high", limits: opts.limits ?? LIMITS },
    { repoLabel: "demo", snapshotId: 1, errorReport: "Check constraint violation on ORDERS" },
  );
  return { result, trace, model };
}

const investigate: Step[] = [
  { content: [thinking("Look for the constraint."), toolUse("search_code", { query: "orders state check constraint", top_k: 3 })] },
  { content: [toolUse("read_file", { path: "src/main/java/demo/OrderService.java" })] },
  { content: [toolUse("read_file", { path: "src/main/resources/db/migration/V1__orders.sql" })] },
];

describe("investigation graph (scripted model)", () => {
  it("runs search → read → submit, executing real tools and accepting a grounded report", async () => {
    const { result, trace, model } = await run([...investigate, { content: [text("Done."), toolUse("submit_report", goodReport())] }]);

    expect(result.outcome).toBe("reported");
    expect(result.report).toEqual(goodReport());
    expect(result.toolCalls).toBe(3);
    expect(result.modelCalls).toBe(4);

    // Real tool output reached the model: the read_file result contains the actual line.
    const readResult = lastToolResults(model.requests[2]!)[0]!;
    expect(readResult.content).toContain('6 |         order.setState("SHIPPED");');
    expect(readResult.content).toContain("[4 of 6 tool calls remaining]");

    expect(trace.toolCalls().map((t) => t.name)).toEqual(["search_code", "read_file", "read_file", "submit_report"]);
    expect(trace.events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["run_start", "thinking", "tool_call", "tool_result", "report_accepted", "run_end"]),
    );
  });

  it("sends a request shape valid for current Claude models", async () => {
    const { model } = await run([...investigate, { content: [toolUse("submit_report", goodReport())] }]);
    const req = model.requests[0]!;
    expect(req.tools!.map((t) => ("name" in t ? t.name : ""))).toEqual(["search_code", "read_file", "submit_report"]);
    expect(req.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(req.output_config).toEqual({ effort: "high" });
    expect(req.tool_choice).toBeUndefined(); // forced tool_choice is rejected by current models
    expect(req.cache_control).toEqual({ type: "ephemeral" });
    expect(req.messages[0]).toMatchObject({ role: "user" });
    expect(String(req.messages[0]!.content)).toContain("<error_report>\nCheck constraint violation on ORDERS\n</error_report>");
    // Tools and system prompt are identical on every turn (prompt-cache friendly).
    expect(model.requests.every((r) => r.system === req.system && r.tools === req.tools)).toBe(true);
  });

  it("rejects a diagnosis before any evidence was gathered", async () => {
    const { result, model, trace } = await run([
      { content: [toolUse("submit_report", goodReport())] },
      ...investigate,
      { content: [toolUse("submit_report", goodReport())] },
    ]);
    expect(lastToolResults(model.requests[1]!)[0]).toMatchObject({ is_error: true });
    expect(lastToolResults(model.requests[1]!)[0]!.content).toMatch(/Investigate first/);
    expect(trace.events.filter((e) => e.type === "report_rejected")).toHaveLength(1);
    expect(result.outcome).toBe("reported");
  });

  it("rejects evidence citing lines the agent never saw, then accepts the corrected report", async () => {
    // Only OrderService.java is read; the report also cites the migration (never shown) and a guessed file.
    const ungrounded = goodReport();
    ungrounded.evidence.push({ file: "src/main/java/demo/Order.java", start_line: 1, end_line: 5, explanation: "Guessed." });
    const { result, model, trace } = await run([
      investigate[1]!,
      { content: [toolUse("submit_report", ungrounded)] },
      investigate[2]!,
      { content: [toolUse("submit_report", goodReport())] },
    ]);
    const rejection = lastToolResults(model.requests[2]!)[0]!;
    expect(rejection.is_error).toBe(true);
    expect(rejection.content).toMatch(/V1__orders\.sql" was never returned/);
    expect(rejection.content).toMatch(/Order\.java" was never returned/);
    expect(rejection.content).not.toMatch(/OrderService\.java/); // the grounded item is not flagged
    expect(trace.events.filter((e) => e.type === "report_rejected")).toHaveLength(1);
    expect(result.outcome).toBe("reported");
    expect(result.report).toEqual(goodReport());
  });

  it("returns schema problems to the model instead of accepting an invalid report", async () => {
    const { model, result } = await run([
      ...investigate,
      { content: [toolUse("submit_report", { ...goodReport(), confidence: "certain" })] },
      { content: [toolUse("submit_report", goodReport())] },
    ]);
    expect(lastToolResults(model.requests[4]!)[0]!.content).toMatch(/confidence/);
    expect(result.outcome).toBe("reported");
  });

  it("gives up after repeated invalid reports", async () => {
    const bad = { content: [toolUse("submit_report", { ...goodReport(), confidence: "certain" })] };
    const { result } = await run([investigate[0]!, bad, bad, bad, bad]);
    expect(result.outcome).toBe("invalid_report");
    expect(result.report).toBeNull();
    expect(result.modelCalls).toBe(1 + MAX_REPORT_REJECTIONS);
  });

  it("enforces the tool-call budget", async () => {
    const search = (q: string): Step => ({ content: [toolUse("search_code", { query: q, top_k: 2 })] });
    const { result, model } = await run(
      [search("a orders"), search("b orders"), search("c orders"), { content: [toolUse("submit_report", { ...goodReport(), evidence: [], confidence: "low" })] }],
      { limits: { ...LIMITS, maxToolCalls: 2 } },
    );
    expect(result.toolCalls).toBe(2);
    const third = lastToolResults(model.requests[3]!)[0]!;
    expect(third.is_error).toBe(true);
    expect(third.content).toMatch(/Tool budget exhausted/);
    expect(result.outcome).toBe("reported");
  });

  it("stops a model that never finishes once the model-call budget is reached (no infinite loop)", async () => {
    let n = 0;
    const forever: Step = () => ({ content: [toolUse("search_code", { query: `orders ${n++}`, top_k: 1 })] });
    const { result } = await run([], { fallback: forever, limits: { maxToolCalls: 100, maxModelCalls: 5, maxTotalTokens: 1_000_000 } });
    expect(result.outcome).toBe("budget_exhausted");
    expect(result.modelCalls).toBe(5);
    expect(result.report).toBeNull();
  });

  it("stops at the token budget", async () => {
    const forever: Step = { content: [toolUse("search_code", { query: "orders", top_k: 1 })] };
    // Each scripted response reports 1200 tokens.
    const { result } = await run([], { fallback: forever, limits: { maxToolCalls: 100, maxModelCalls: 100, maxTotalTokens: 3000 } });
    expect(result.outcome).toBe("budget_exhausted");
    expect(result.detail).toMatch(/tokens/);
    expect(result.modelCalls).toBe(3);
  });

  it("nudges a model that answers in plain text, then ends without a report", async () => {
    const { result, trace } = await run([], { fallback: { content: [text("I think it is the database.")] } });
    expect(trace.events.filter((e) => e.type === "nudge")).toHaveLength(MAX_NUDGES);
    expect(result.outcome).toBe("no_report");
    expect(result.modelCalls).toBe(MAX_NUDGES + 1);
  });

  it("returns path-traversal attempts as tool errors without leaking file contents", async () => {
    const { model } = await run([
      { content: [toolUse("read_file", { path: "../../../../etc/passwd" }), toolUse("read_file", { path: ".env" })] },
      ...investigate,
      { content: [toolUse("submit_report", goodReport())] },
    ]);
    const results = lastToolResults(model.requests[1]!);
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.is_error)).toBe(true);
    expect(results.map((r) => r.content).join("\n")).not.toMatch(/root:x:0|SECRET=never/);
  });

  it("ends on a refusal without executing tools", async () => {
    const { result, trace } = await run([{ content: [toolUse("search_code", { query: "x", top_k: 1 })], stop_reason: "refusal" }]);
    expect(result.outcome).toBe("refused");
    expect(trace.events.some((e) => e.type === "tool_result")).toBe(false);
  });
});
