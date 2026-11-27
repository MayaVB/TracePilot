import { VoyageAIClient } from "voyageai";
import { EMBEDDING_DIMENSIONS } from "../config";

/**
 * Embedding provider boundary. Documents and queries are embedded separately because
 * retrieval-tuned models (like voyage-code-3) use different prompts for each side.
 */
export interface Embedder {
  /** Stored on each snapshot: switching models produces a new snapshot rather than mixing vector spaces. */
  readonly model: string;
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

/** voyage-code-3 limits: 1,000 inputs and 120K tokens per request. 64 chunks of <=60 lines stays far below both. */
const BATCH_SIZE = 64;

export class VoyageEmbedder implements Embedder {
  private readonly client: VoyageAIClient;

  constructor(readonly model: string, apiKey = process.env.VOYAGE_API_KEY) {
    this.client = new VoyageAIClient({ apiKey, maxRetries: 3, timeoutInSeconds: 60 });
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      out.push(...(await this.embed(texts.slice(i, i + BATCH_SIZE), "document")));
    }
    return out;
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vec] = await this.embed([text], "query");
    return vec!;
  }

  private async embed(input: string[], inputType: "document" | "query"): Promise<number[][]> {
    if (input.length === 0) return [];
    const res = await this.client.embed({
      input,
      model: this.model,
      inputType,
      outputDimension: EMBEDDING_DIMENSIONS,
    });
    const data = [...(res.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (data.length !== input.length) {
      throw new Error(`Voyage returned ${data.length} embeddings for ${input.length} inputs`);
    }
    return data.map((d) => {
      const vec = d.embedding;
      if (!vec || vec.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(`Voyage returned an embedding of length ${vec?.length ?? 0}, expected ${EMBEDDING_DIMENSIONS}`);
      }
      return vec;
    });
  }
}

/**
 * Asymmetric retrieval models expect an instruction on the query side only (documents are embedded as-is).
 * Format from the Qwen3-Embedding model card; models not listed get the raw query.
 */
function queryInstruction(model: string): string {
  if (model.startsWith("qwen3-embedding")) {
    return "Instruct: Given a code search query, retrieve relevant source code, configuration or documentation\nQuery: ";
  }
  return "";
}

/** Local embeddings through Ollama's /api/embed. The model must produce (or truncate to) EMBEDDING_DIMENSIONS. */
export class OllamaEmbedder implements Embedder {
  private readonly fetchFn: typeof fetch;

  constructor(
    readonly model: string,
    private readonly baseUrl: string,
    fetchFn?: typeof fetch,
  ) {
    this.fetchFn = fetchFn ?? fetch;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 32) out.push(...(await this.embed(texts.slice(i, i + 32))));
    return out;
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vec] = await this.embed([queryInstruction(this.model) + text]);
    return vec!;
  }

  private async embed(input: string[]): Promise<number[][]> {
    if (input.length === 0) return [];
    const res = await this.fetchFn(`${this.baseUrl}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        input,
        dimensions: EMBEDDING_DIMENSIONS,
        options: { num_ctx: 8192 }, // chunks are <= 60 lines; avoids silent truncation under a small default context
        keep_alive: "30m",
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { embeddings?: number[][]; error?: string };
    if (!res.ok) throw new Error(`Ollama /api/embed failed (HTTP ${res.status}): ${body.error ?? "unknown error"}`);
    const vecs = body.embeddings ?? [];
    if (vecs.length !== input.length) throw new Error(`Ollama returned ${vecs.length} embeddings for ${input.length} inputs`);
    for (const v of vecs) {
      if (v.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `${this.model} returned ${v.length}-dimensional embeddings; the index stores ${EMBEDDING_DIMENSIONS}. ` +
            `Use a model that supports ${EMBEDDING_DIMENSIONS} dimensions (e.g. qwen3-embedding:0.6b).`,
        );
      }
    }
    return vecs;
  }
}
