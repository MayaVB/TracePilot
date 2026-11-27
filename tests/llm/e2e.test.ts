/**
 * Real-model tests: the configured embedding and LLM providers (Voyage + Claude, or local Ollama).
 * Opt-in via `npm run test:llm`. Skipped automatically when the configured providers are not
 * available (missing API keys, Ollama not running, models not pulled).
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, loadEnvFile, PROJECT_ROOT } from "../../src/config";
import { createPool, migrate } from "../../src/db/schema";
import { indexRepository } from "../../src/ingestion/indexer";
import { resolveRepo } from "../../src/ingestion/repo-source";
import { createEmbedder, describeProviders, preflight } from "../../src/providers";
import { searchChunks } from "../../src/retrieval/search";
import { formatEvaluation } from "../../eval/evaluate";
import { runEndToEndEval } from "../../eval/run-eval";

loadEnvFile();
const config = loadConfig();
const available = await preflight(config, { llm: true, embeddings: true }).then(
  () => true,
  (err) => {
    console.warn(`Skipping real-model tests (${describeProviders(config)}): ${err.message}`);
    return false;
  },
);

describe.skipIf(!available)(`real models: ${describeProviders(config)}`, () => {
  it("semantic retrieval finds code by meaning, not just keywords", async () => {
    const pool = createPool(config.databaseUrl);
    try {
      await migrate(pool);
      const embedder = createEmbedder(config);
      const repo = await resolveRepo(path.join(PROJECT_ROOT, "demo", "spring-app"));
      const { snapshotId } = await indexRepository(pool, embedder, repo);
      // Deliberately neutral query, unrelated to the seeded bug, worded without the code's identifiers.
      const hits = await searchChunks(pool, embedder, snapshotId, "HTTP handler that accepts a new charge from a client", 3);
      expect(hits.map((h) => h.filePath)).toContain("src/main/java/com/example/payments/payment/PaymentController.java");
    } finally {
      await pool.end();
    }
  });

  it("end to end: the agent identifies the seeded bug with grounded, accurate evidence", async () => {
    const { pipeline, evaluation } = await runEndToEndEval(config, () => {});
    console.log(formatEvaluation(evaluation));
    console.log(`run: ${path.relative(PROJECT_ROOT, pipeline.runDir)}`);
    expect(evaluation.passed).toBe(true);
  });
});
