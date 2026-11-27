import type { SearchHit } from "../retrieval/search";
import { splitLines } from "../ingestion/chunker";
import { formatNumberedLines } from "./read-file";
import type { ToolOutput } from "./types";

export const DEFAULT_TOP_K = 5;
export const MAX_TOP_K = 10;

export interface SearchCodeInput {
  query: string;
  top_k?: number | null;
}

export type SearchFn = (query: string, topK: number) => Promise<SearchHit[]>;

export function clampTopK(topK: number | null | undefined): number {
  if (topK == null || !Number.isFinite(topK)) return DEFAULT_TOP_K;
  return Math.max(1, Math.min(MAX_TOP_K, Math.trunc(topK)));
}

export async function searchCode(search: SearchFn, input: SearchCodeInput): Promise<ToolOutput> {
  const query = input.query.trim();
  if (!query) return { text: "Empty query.", isError: true, observed: [], summary: "empty query" };
  const hits = await search(query, clampTopK(input.top_k));
  if (hits.length === 0) {
    return { text: `No results for "${query}".`, isError: false, observed: [], summary: "no results" };
  }
  const blocks = hits.map(
    (h, i) =>
      `[${i + 1}] ${h.filePath}:${h.startLine}-${h.endLine} (similarity ${h.score.toFixed(3)})\n` +
      formatNumberedLines(splitLines(h.content), h.startLine),
  );
  return {
    text: `${hits.length} results for "${query}" (excerpts; use read_file for full context):\n\n${blocks.join("\n\n")}`,
    isError: false,
    observed: hits.map((h) => ({ file: h.filePath, startLine: h.startLine, endLine: h.endLine })),
    summary: hits.map((h) => `${h.filePath}:${h.startLine}-${h.endLine} (${h.score.toFixed(2)})`).join("\n"),
  };
}
