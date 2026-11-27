import { AnthropicModelClient, type ModelClient } from "./agent/model";
import { OllamaModelClient } from "./agent/ollama-model";
import type { Config } from "./config";
import { OllamaEmbedder, VoyageEmbedder, type Embedder } from "./embeddings/embedder";

/** Provider selection: TRACEPILOT_LLM_PROVIDER / TRACEPILOT_EMBEDDING_PROVIDER (see .env.example). */

export function createModelClient(config: Config, onProgress?: (msg: string) => void): ModelClient {
  switch (config.llmProvider) {
    case "anthropic":
      return new AnthropicModelClient();
    case "ollama":
      return new OllamaModelClient({ baseUrl: config.ollama.url, numCtx: config.ollama.numCtx, think: config.ollama.think, onProgress });
  }
}

export function createEmbedder(config: Config): Embedder {
  switch (config.embeddingProvider) {
    case "voyage":
      return new VoyageEmbedder(config.embeddingModel);
    case "ollama":
      return new OllamaEmbedder(config.embeddingModel, config.ollama.url);
  }
}

/**
 * Fails fast with an actionable message before any work starts: missing API keys for hosted providers,
 * or an unreachable Ollama server / model that has not been pulled.
 */
export async function preflight(config: Config, needs: { llm: boolean; embeddings: boolean }): Promise<void> {
  const problems: string[] = [];
  const ollamaModels: string[] = [];
  if (needs.llm && config.llmProvider === "anthropic") requireKey("ANTHROPIC_API_KEY", problems);
  if (needs.embeddings && config.embeddingProvider === "voyage") requireKey("VOYAGE_API_KEY", problems);
  if (needs.llm && config.llmProvider === "ollama") ollamaModels.push(config.model);
  if (needs.embeddings && config.embeddingProvider === "ollama") ollamaModels.push(config.embeddingModel);

  if (ollamaModels.length > 0) {
    let installed: string[] | null = null;
    try {
      const res = await fetch(`${config.ollama.url}/api/tags`, { signal: AbortSignal.timeout(5000) });
      installed = ((await res.json()) as { models?: Array<{ name: string }> }).models?.map((m) => m.name) ?? [];
    } catch {
      problems.push(`Ollama is not reachable at ${config.ollama.url}. Start it with \`ollama serve\` (see README → Run locally).`);
    }
    for (const m of installed ? ollamaModels : []) {
      const tagged = m.includes(":") ? m : `${m}:latest`;
      if (!installed!.includes(tagged)) problems.push(`Ollama model "${m}" is not installed. Run: ollama pull ${m}`);
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

function requireKey(name: string, problems: string[]): void {
  if (!process.env[name]) problems.push(`${name} is not set. Copy .env.example to .env and fill it in, or select a local provider (README → Run locally).`);
}

export function describeProviders(config: Config): string {
  return `LLM ${config.llmProvider}/${config.model}, embeddings ${config.embeddingProvider}/${config.embeddingModel}`;
}
