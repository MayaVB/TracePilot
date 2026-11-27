import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Where cloned GitHub repositories are kept (gitignored). */
export const WORKSPACES_DIR = path.join(PROJECT_ROOT, ".tracepilot", "workspaces");

/** Embedding width stored in pgvector. voyage-code-3 supports 256/512/1024/2048; 1024 is its default. */
export const EMBEDDING_DIMENSIONS = 1024;

/** Loads PROJECT_ROOT/.env if present. Variables already set in the environment win. */
export function loadEnvFile(): void {
  try {
    process.loadEnvFile(path.join(PROJECT_ROOT, ".env"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

const LLM_PROVIDERS = ["anthropic", "ollama"] as const;
const EMBEDDING_PROVIDERS = ["voyage", "ollama"] as const;

/** Model defaults per provider; TRACEPILOT_MODEL / TRACEPILOT_EMBEDDING_MODEL override them. */
const DEFAULT_MODELS = { anthropic: "claude-opus-5-5", ollama: "qwen3:8b" } as const;
const DEFAULT_EMBEDDING_MODELS = { voyage: "voyage-code-3", ollama: "qwen3-embedding:0.6b" } as const;

const ConfigSchema = z.object({
  databaseUrl: z.string().min(1),
  llmProvider: z.enum(LLM_PROVIDERS),
  embeddingProvider: z.enum(EMBEDDING_PROVIDERS),
  model: z.string().min(1),
  /** Claude reasoning effort. Not used by Ollama models. */
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
  embeddingModel: z.string().min(1),
  ollama: z.object({
    url: z.url(),
    /** Context window requested from Ollama. Its default is far too small for an agent conversation. */
    numCtx: z.coerce.number().int().min(4096),
    /** Thinking mode for models that support it (qwen3, ...). Set false for models that reject `think`. */
    think: z.boolean(),
  }),
  limits: z.object({
    maxToolCalls: z.coerce.number().int().positive(),
    maxModelCalls: z.coerce.number().int().positive(),
    maxTotalTokens: z.coerce.number().int().positive(),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;
export type InvestigationLimits = Config["limits"];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const llmProvider = z.enum(LLM_PROVIDERS).parse(env.TRACEPILOT_LLM_PROVIDER ?? "anthropic");
  const embeddingProvider = z.enum(EMBEDDING_PROVIDERS).parse(env.TRACEPILOT_EMBEDDING_PROVIDER ?? "voyage");
  return ConfigSchema.parse({
    databaseUrl: env.DATABASE_URL ?? "postgres://tracepilot:tracepilot@localhost:5433/tracepilot",
    llmProvider,
    embeddingProvider,
    model: env.TRACEPILOT_MODEL ?? DEFAULT_MODELS[llmProvider],
    effort: env.TRACEPILOT_EFFORT ?? "high",
    embeddingModel: env.TRACEPILOT_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODELS[embeddingProvider],
    ollama: {
      url: env.TRACEPILOT_OLLAMA_URL ?? "http://localhost:11434",
      numCtx: env.TRACEPILOT_OLLAMA_NUM_CTX ?? 32_768,
      think: (env.TRACEPILOT_OLLAMA_THINK ?? "true").toLowerCase() !== "false",
    },
    limits: {
      maxToolCalls: env.TRACEPILOT_MAX_TOOL_CALLS ?? 15,
      maxModelCalls: env.TRACEPILOT_MAX_MODEL_CALLS ?? 20,
      maxTotalTokens: env.TRACEPILOT_MAX_TOTAL_TOKENS ?? 600_000,
    },
  });
}
