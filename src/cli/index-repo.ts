import { parseArgs } from "node:util";
import { loadConfig, loadEnvFile } from "../config";
import { createPool, migrate } from "../db/schema";
import { indexRepository } from "../ingestion/indexer";
import { resolveRepo } from "../ingestion/repo-source";
import { createEmbedder, preflight } from "../providers";

const USAGE = "Usage: npm run index -- --repo <local-path | https://github.com/owner/repo>";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { repo: { type: "string" }, help: { type: "boolean" } } });
  if (values.help || !values.repo) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 1);
  }

  loadEnvFile();
  const config = loadConfig();
  await preflight(config, { llm: false, embeddings: true });
  const pool = createPool(config.databaseUrl);
  try {
    await migrate(pool);
    const repo = await resolveRepo(values.repo);
    console.log(`[Index] ${repo.identifier}${repo.gitCommit ? ` @ ${repo.gitCommit.slice(0, 12)}` : ""}`);
    console.log(`[Index] Embeddings: ${config.embeddingProvider}/${config.embeddingModel}`);
    const result = await indexRepository(pool, createEmbedder(config), repo, (m) => console.log(`[Index] ${m}`));
    console.log(
      `[Index] ${result.status === "unchanged" ? "Unchanged" : "Indexed"}: snapshot ${result.snapshotId}, ` +
        `${result.fileCount} files, ${result.chunkCount} chunks (embedded ${result.embeddedCount}, reused ${result.reusedCount})`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`[Index] Failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
