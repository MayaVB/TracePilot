import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { formatReport } from "../agent/trace";
import { loadConfig, loadEnvFile, PROJECT_ROOT } from "../config";
import { investigateRepository, timestampedRunDir } from "../pipeline";
import { preflight } from "../providers";

const USAGE = `Usage: npm run investigate -- --repo <local-path | https://github.com/owner/repo> (--error "<text>" | --error-file <path>)
  Options:
    --out <dir>              run directory (default: runs/<timestamp>)
    --max-tool-calls <n>     override TRACEPILOT_MAX_TOOL_CALLS
    --max-model-calls <n>    override TRACEPILOT_MAX_MODEL_CALLS`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      repo: { type: "string" },
      error: { type: "string" },
      "error-file": { type: "string" },
      out: { type: "string" },
      "max-tool-calls": { type: "string" },
      "max-model-calls": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const errorReport = values["error-file"] ? await readFile(values["error-file"], "utf8") : values.error;
  if (!values.repo || !errorReport?.trim()) {
    console.error(USAGE);
    return 1;
  }

  loadEnvFile();
  const config = loadConfig({
    ...process.env,
    ...(values["max-tool-calls"] ? { TRACEPILOT_MAX_TOOL_CALLS: values["max-tool-calls"] } : {}),
    ...(values["max-model-calls"] ? { TRACEPILOT_MAX_MODEL_CALLS: values["max-model-calls"] } : {}),
  });
  await preflight(config, { llm: true, embeddings: true });

  const runDir = values.out ? path.resolve(values.out) : timestampedRunDir(path.join(PROJECT_ROOT, "runs"), config.model);
  const { result } = await investigateRepository({ repoArg: values.repo, errorReport, config, runDir });

  console.log("");
  if (result.report) console.log(formatReport(result.report));
  else console.log(`[Final Report] none — investigation ended with outcome "${result.outcome}"${result.detail ? `: ${result.detail}` : ""}`);
  console.log(`\nTrace and report saved to ${path.relative(process.cwd(), runDir) || runDir}`);
  return result.outcome === "reported" ? 0 : 2;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`[Investigate] Failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
