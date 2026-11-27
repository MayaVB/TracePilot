/**
 * Steps B–D of the end-to-end experiment:
 *   B. index the buggy demo repository into pgvector (idempotent)
 *   C. run the real Claude agent with ONLY the repository and the captured error report
 *   D. score the report against the ground truth (which the agent cannot read: it lives
 *      outside the repository root that read_file is confined to)
 *
 * Results (trace.jsonl, report.json, transcript.json, evaluation.json) go to eval/results/<timestamp>/,
 * kept whether the agent passes or fails.
 *
 * Usage: npm run eval     (requires ANTHROPIC_API_KEY, VOYAGE_API_KEY, `npm run db:up`, and a prior `npm run test:spring`)
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, loadEnvFile, PROJECT_ROOT, type Config } from "../src/config";
import { formatReport } from "../src/agent/trace";
import { investigateRepository, timestampedRunDir, type PipelineResult } from "../src/pipeline";
import { preflight } from "../src/providers";
import { evaluateInvestigation, formatEvaluation, type Evaluation, type GroundTruth } from "./evaluate";

export const FIXTURE_DIR = path.join(PROJECT_ROOT, "eval", "fixtures", "payment-status-constraint");

export async function runEndToEndEval(config: Config, log: (l: string) => void = console.log): Promise<{ pipeline: PipelineResult; evaluation: Evaluation }> {
  const groundTruth = JSON.parse(await readFile(path.join(FIXTURE_DIR, "ground-truth.json"), "utf8")) as GroundTruth;
  const errorReport = await readFile(path.join(FIXTURE_DIR, "captured", "error-report.txt"), "utf8").catch(() => {
    throw new Error("No captured error report. Run `npm run test:spring` first (it reproduces the bug and captures the real stack trace).");
  });
  const repoRoot = path.join(PROJECT_ROOT, groundTruth.repo);
  const runDir = timestampedRunDir(path.join(PROJECT_ROOT, "eval", "results"), config.model);

  const pipeline = await investigateRepository({ repoArg: repoRoot, errorReport, config, runDir, log });
  const evaluation = await evaluateInvestigation({
    outcome: pipeline.result.outcome,
    report: pipeline.result.report,
    trace: pipeline.trace.events,
    groundTruth,
    repoRoot: pipeline.repo.rootDir,
  });
  await writeFile(path.join(runDir, "evaluation.json"), JSON.stringify({ groundTruthId: groundTruth.id, ...evaluation }, null, 2) + "\n");
  return { pipeline, evaluation };
}

async function main(): Promise<number> {
  loadEnvFile();
  const config = loadConfig();
  await preflight(config, { llm: true, embeddings: true });
  const { pipeline, evaluation } = await runEndToEndEval(config);
  console.log("");
  if (pipeline.result.report) console.log(formatReport(pipeline.result.report) + "\n");
  console.log(formatEvaluation(evaluation));
  console.log(`\nRun saved to ${path.relative(PROJECT_ROOT, pipeline.runDir)}`);
  return evaluation.passed ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`[Eval] Failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
