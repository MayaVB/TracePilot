import { createHash } from "node:crypto";
import { EMBEDDING_DIMENSIONS } from "../../src/config";
import type { Embedder } from "../../src/embeddings/embedder";

/**
 * Deterministic, offline stand-in for an embedding model: a hashed bag-of-words vector.
 * Texts sharing identifiers/words get high cosine similarity, which is enough to test the
 * storage + retrieval pipeline end to end without network calls or API keys.
 * It is NOT semantic; real retrieval quality is exercised in tests/llm with Voyage.
 */
export class FakeEmbedder implements Embedder {
  readonly model: string;
  documentCalls = 0;
  embeddedTexts = 0;

  constructor(model = "fake-bow-v1") {
    this.model = model;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    this.documentCalls++;
    this.embeddedTexts += texts.length;
    return texts.map(embed);
  }

  async embedQuery(text: string): Promise<number[]> {
    return embed(text);
  }
}

function tokens(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, "$1 $2") // split camelCase
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2);
}

function embed(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const tok of tokens(text)) {
    const h = createHash("md5").update(tok).digest();
    vec[h.readUInt32BE(0) % EMBEDDING_DIMENSIONS]! += 1;
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (norm === 0) {
    vec[0] = 1; // avoid a zero vector (cosine distance undefined)
    return vec;
  }
  return vec.map((v) => v / norm);
}
