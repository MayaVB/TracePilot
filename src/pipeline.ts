import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { runInvestigation, type InvestigationResult } from "./agent/investigate";
import type { ModelClient } from "./agent/model";
import { jsonlWriter, terminalPrinter, TraceRecorder } from "./agent/trace";
import type { Config } from "./config";
import { createPool, migrate } from "./db/schema";
import type { Embedder } from "./embeddings/embedder";
import { indexRepository, type IndexResult } from "./ingestion/indexer";
import { resolveRepo, type RepoSource } from "./ingestion/repo-source";
import { createEmbedder, createModelClient, describeProviders } from "./providers";
import { searchChunks } from "./retrieval/search";
import { createCodeTools } from "./tools";

export interface PipelineOptions {
  repoArg: string;
  errorReport: string;
  config: Config;
  /** Directory for trace.jsonl, report.json and transcript.json. */
  runDir: string;
  log?: (line: string) => void;
  /** Injectable for tests; default to the providers selected in config. */
  model?: ModelClient;
  embedder?: Embedder;
}

export interface PipelineResult {
  repo: RepoSource;
  index: IndexResult;
  result: InvestigationResult;
  trace: TraceRecorder;
  runDir: string;
}

/** resolve repo → ensure the current revision is indexed → run the agent → persist the run. */
export async function investigateRepository(opts: PipelineOptions): Promise<PipelineResult> {
  const log = opts.log ?? console.log;
  const { config } = opts;
  const embedder = opts.embedder ?? createEmbedder(config);
  const pool = createPool(config.databaseUrl);
  try {
    await migrate(pool);
    log(`[Config] ${describeProviders(config)}`);
    const repo = await resolveRepo(opts.repoArg);
    log(`[Index] ${repo.identifier}`);
    // Idempotent: a no-op when this exact content is already indexed.
    const index = await indexRepository(pool, embedder, repo, (m) => log(`[Index] ${m}`));

    await mkdir(opts.runDir, { recursive: true });
    const trace = new TraceRecorder().on(terminalPrinter(log)).on(jsonlWriter(path.join(opts.runDir, "trace.jsonl")));
    const tools = createCodeTools(repo.rootDir, (q, k) => searchChunks(pool, embedder, index.snapshotId, q, k));

    const result = await runInvestigation(
      {
        model: opts.model ?? createModelClient(config, log),
        tools,
        trace,
        modelId: config.model,
        effort: config.effort,
        limits: config.limits,
      },
      { repoLabel: repoLabel(repo), snapshotId: index.snapshotId, errorReport: opts.errorReport },
    );

    await writeFile(
      path.join(opts.runDir, "report.json"),
      JSON.stringify(
        {
          outcome: result.outcome,
          detail: result.detail,
          report: result.report,
          stats: { toolCalls: result.toolCalls, modelCalls: result.modelCalls, totalTokens: result.totalTokens },
          repository: { identifier: repo.identifier, gitCommit: repo.gitCommit, snapshotId: index.snapshotId, revision: index.revision },
          llmProvider: config.llmProvider,
          model: config.model,
          effort: config.llmProvider === "anthropic" ? config.effort : null,
          ollama: config.llmProvider === "ollama" ? config.ollama : null,
          embeddingProvider: config.embeddingProvider,
          embeddingModel: embedder.model,
          limits: config.limits,
        },
        null,
        2,
      ) + "\n",
    );
    await writeFile(path.join(opts.runDir, "transcript.json"), JSON.stringify(sanitizeTranscript(result.messages), null, 2) + "\n");
    return { repo, index, result, trace, runDir: opts.runDir };
  } finally {
    await pool.end();
  }
}

export function repoLabel(repo: RepoSource): string {
  return repo.identifier.startsWith("github:") ? repo.identifier.slice("github:".length) : path.basename(repo.rootDir);
}

/** Thinking-block signatures are opaque blobs needed only by the API; drop them from the saved transcript. */
function sanitizeTranscript(messages: BetaMessageParam[]): unknown[] {
  return messages.map((m) =>
    Array.isArray(m.content)
      ? { ...m, content: m.content.map((b) => (b.type === "thinking" ? { ...b, signature: "<omitted>" } : b)) }
      : m,
  );
}

/** runs/2026-11-11T08-00-00-000Z_qwen3-8b — the model in the name keeps local vs commercial runs easy to compare. */
export function timestampedRunDir(base: string, model?: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(base, model ? `${stamp}_${model.replace(/[^A-Za-z0-9.-]+/g, "-")}` : stamp);
}
