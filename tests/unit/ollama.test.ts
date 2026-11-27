import { describe, expect, it } from "vitest";
import { buildRequest } from "../../src/agent/graph";
import { runInvestigation } from "../../src/agent/investigate";
import { ContextWindowError, LOCAL_MAX_OUTPUT_TOKENS, OllamaModelClient, toOllamaMessages } from "../../src/agent/ollama-model";
import { TraceRecorder } from "../../src/agent/trace";
import { EMBEDDING_DIMENSIONS, loadConfig } from "../../src/config";
import { OllamaEmbedder } from "../../src/embeddings/embedder";
import { createCodeTools } from "../../src/tools";
import { makeTempRepo } from "../helpers/temp-repo";

type Chunk = Record<string, unknown>;

/** A fake Ollama server: records request bodies and streams scripted NDJSON replies. */
function fakeOllama(replies: Array<Chunk[] | { status: number; body: unknown }>) {
  const requests: any[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    const reply = replies[requests.length - 1];
    if (!reply) throw new Error(`no scripted reply for request ${requests.length}`);
    if (!Array.isArray(reply)) return new Response(JSON.stringify(reply.body), { status: reply.status });
    return new Response(reply.map((c) => JSON.stringify(c)).join("\n") + "\n", { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, requests };
}

const done = (extra: Chunk = {}): Chunk => ({ model: "qwen3:8b", done: true, done_reason: "stop", prompt_eval_count: 900, eval_count: 120, ...extra });
const say = (message: Chunk): Chunk => ({ model: "qwen3:8b", message: { role: "assistant", content: "", ...message }, done: false });

const LIMITS = { maxToolCalls: 5, maxModelCalls: 6, maxTotalTokens: 1_000_000 };
const request = (messages: any[]) => buildRequest({ modelId: "qwen3:8b", effort: "high", limits: LIMITS }, messages);

describe("toOllamaMessages", () => {
  it("translates the Anthropic-format conversation, including tool calls and results", () => {
    const out = toOllamaMessages({
      system: "You are TracePilot.",
      messages: [
        { role: "user", content: "Investigate X" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "" },
            { type: "text", text: "Searching." },
            { type: "tool_use", id: "t1", name: "search_code", input: { query: "x", top_k: 3 } },
            { type: "tool_use", id: "t2", name: "read_file", input: { path: "A.java" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "3 results" },
            { type: "tool_result", tool_use_id: "t2", content: "File not found", is_error: true },
          ],
        },
      ] as any,
    });
    expect(out).toEqual([
      { role: "system", content: "You are TracePilot." },
      { role: "user", content: "Investigate X" },
      {
        role: "assistant",
        content: "Searching.",
        tool_calls: [
          { function: { name: "search_code", arguments: { query: "x", top_k: 3 } } },
          { function: { name: "read_file", arguments: { path: "A.java" } } },
        ],
      },
      { role: "tool", tool_name: "search_code", content: "3 results" },
      { role: "tool", tool_name: "read_file", content: "Error: File not found" },
    ]);
  });
});

describe("OllamaModelClient", () => {
  const opts = { baseUrl: "http://ollama.test", numCtx: 32_768, think: true };

  it("sends a streaming chat request with tools, context size and thinking, and maps the reply back", async () => {
    const { fetchFn, requests } = fakeOllama([
      [
        say({ thinking: "Let me " }),
        say({ thinking: "search." }),
        say({ content: "Looking." }),
        say({ tool_calls: [{ function: { name: "search_code", arguments: { query: "payment", top_k: 5 } } }] }),
        say({ tool_calls: [{ function: { name: "read_file", arguments: '{"path":"A.java"}' } }] }),
        done(),
      ],
    ]);
    const client = new OllamaModelClient({ ...opts, fetchFn });
    const msg = await client.createMessage(request([{ role: "user", content: "Investigate" }]));

    const body = requests[0];
    expect(body).toMatchObject({ model: "qwen3:8b", stream: true, think: true, options: { num_ctx: 32_768, num_predict: LOCAL_MAX_OUTPUT_TOKENS } });
    expect(body.tools.map((t: any) => [t.type, t.function.name])).toEqual([
      ["function", "search_code"],
      ["function", "read_file"],
      ["function", "submit_report"],
    ]);
    expect(body.tools[0].function.parameters.required).toEqual(["query", "top_k"]);
    expect(body.messages[0].role).toBe("system");
    expect(body.cache_control).toBeUndefined(); // Anthropic-only fields are not forwarded

    expect(msg.stop_reason).toBe("tool_use");
    expect(msg.usage).toMatchObject({ input_tokens: 900, output_tokens: 120 });
    expect(msg.content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use", "tool_use"]);
    expect(msg.content[0]).toMatchObject({ thinking: "Let me search." });
    const [a, b] = msg.content.filter((c) => c.type === "tool_use") as any[];
    expect(a).toMatchObject({ name: "search_code", input: { query: "payment", top_k: 5 } });
    expect(b).toMatchObject({ name: "read_file", input: { path: "A.java" } }); // string arguments parsed
    expect(a.id).not.toBe(b.id);
  });

  it("maps done_reason=length to max_tokens and plain answers to end_turn", async () => {
    const { fetchFn } = fakeOllama([[say({ content: "partial" }), done({ done_reason: "length" })], [say({ content: "It is X." }), done()]]);
    const client = new OllamaModelClient({ ...opts, fetchFn });
    expect((await client.createMessage(request([{ role: "user", content: "q" }]))).stop_reason).toBe("max_tokens");
    expect((await client.createMessage(request([{ role: "user", content: "q" }]))).stop_reason).toBe("end_turn");
  });

  it("surfaces Ollama errors (e.g. model not pulled)", async () => {
    const { fetchFn } = fakeOllama([{ status: 404, body: { error: "model 'qwen3:8b' not found" } }]);
    const client = new OllamaModelClient({ ...opts, fetchFn });
    await expect(client.createMessage(request([{ role: "user", content: "q" }]))).rejects.toThrow(/HTTP 404.*not found/);
  });

  it("refuses a conversation that would overflow the context window instead of letting Ollama truncate it", async () => {
    const { fetchFn, requests } = fakeOllama([]);
    const client = new OllamaModelClient({ ...opts, numCtx: 9000, fetchFn });
    const huge = "x".repeat(30_000);
    await expect(client.createMessage(request([{ role: "user", content: huge }]))).rejects.toBeInstanceOf(ContextWindowError);
    expect(requests).toHaveLength(0);
  });

  it("drives the unchanged LangGraph agent end to end (read_file → submit_report)", async () => {
    const root = await makeTempRepo({ "src/App.java": "class App {\n    int x = 1;\n}\n" });
    const report = {
      summary: "s",
      likely_root_cause: "r",
      evidence: [{ file: "src/App.java", start_line: 2, end_line: 2, explanation: "e" }],
      suggested_fix: "f",
      confidence: "medium",
      limitations: [],
    };
    const { fetchFn, requests } = fakeOllama([
      [say({ tool_calls: [{ function: { name: "read_file", arguments: { path: "src/App.java" } } }] }), done()],
      [say({ tool_calls: [{ function: { name: "submit_report", arguments: report } }] }), done()],
    ]);
    const trace = new TraceRecorder();
    const result = await runInvestigation(
      { model: new OllamaModelClient({ ...opts, fetchFn }), tools: createCodeTools(root, async () => []), trace, modelId: "qwen3:8b", effort: "high", limits: LIMITS },
      { repoLabel: "demo", snapshotId: 1, errorReport: "boom" },
    );
    expect(result.outcome).toBe("reported");
    expect(result.report?.evidence[0]?.file).toBe("src/App.java");
    // The second request carried the real read_file output back as a role:"tool" message.
    const toolMsg = requests[1].messages.find((m: any) => m.role === "tool");
    expect(toolMsg).toMatchObject({ tool_name: "read_file" });
    expect(toolMsg.content).toContain("2 |     int x = 1;");
  });
});

describe("OllamaEmbedder", () => {
  const vec = (n = EMBEDDING_DIMENSIONS) => Array.from({ length: n }, (_, i) => (i === 0 ? 1 : 0));

  function fakeEmbed(dims = EMBEDDING_DIMENSIONS) {
    const requests: any[] = [];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      return new Response(JSON.stringify({ embeddings: body.input.map(() => vec(dims)) }), { status: 200 });
    }) as unknown as typeof fetch;
    return { fetchFn, requests };
  }

  it("batches documents and requests the index dimension", async () => {
    const { fetchFn, requests } = fakeEmbed();
    const e = new OllamaEmbedder("qwen3-embedding:0.6b", "http://ollama.test", fetchFn);
    const out = await e.embedDocuments(Array.from({ length: 40 }, (_, i) => `doc ${i}`));
    expect(out).toHaveLength(40);
    expect(requests.map((r) => r.input.length)).toEqual([32, 8]);
    expect(requests[0]).toMatchObject({ model: "qwen3-embedding:0.6b", dimensions: EMBEDDING_DIMENSIONS });
    expect(requests[0].input[0]).toBe("doc 0"); // documents are embedded as-is
  });

  it("adds the retrieval instruction to queries for qwen3-embedding", async () => {
    const { fetchFn, requests } = fakeEmbed();
    await new OllamaEmbedder("qwen3-embedding:0.6b", "http://ollama.test", fetchFn).embedQuery("where are payments saved");
    expect(requests[0].input[0]).toMatch(/^Instruct: .+\nQuery: where are payments saved$/);
  });

  it("rejects models whose dimension does not match the index", async () => {
    const { fetchFn } = fakeEmbed(768);
    await expect(new OllamaEmbedder("nomic-embed-text", "http://ollama.test", fetchFn).embedQuery("x")).rejects.toThrow(/768-dimensional/);
  });
});

describe("provider configuration", () => {
  it("defaults to Anthropic + Voyage", () => {
    const c = loadConfig({});
    expect([c.llmProvider, c.model, c.embeddingProvider, c.embeddingModel]).toEqual(["anthropic", "claude-opus-5-5", "voyage", "voyage-code-3"]);
  });

  it("selects local defaults for Ollama and honours overrides", () => {
    const c = loadConfig({ TRACEPILOT_LLM_PROVIDER: "ollama", TRACEPILOT_EMBEDDING_PROVIDER: "ollama", TRACEPILOT_OLLAMA_THINK: "false" });
    expect([c.model, c.embeddingModel, c.ollama.think, c.ollama.numCtx]).toEqual(["qwen3:8b", "qwen3-embedding:0.6b", false, 32_768]);
    expect(loadConfig({ TRACEPILOT_LLM_PROVIDER: "ollama", TRACEPILOT_MODEL: "qwen3:4b" }).model).toBe("qwen3:4b");
  });

  it("rejects unknown providers", () => {
    expect(() => loadConfig({ TRACEPILOT_LLM_PROVIDER: "gpt" })).toThrow();
  });
});
