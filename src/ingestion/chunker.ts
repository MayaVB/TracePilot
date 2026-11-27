import { sha256, type RepoFile } from "./walker";

/** Bump when chunking behaviour changes: a new version produces a new snapshot instead of mixing chunk styles. */
export const CHUNKER_VERSION = "lines-v1";

export interface ChunkOptions {
  /** Maximum lines per chunk. */
  maxLines: number;
  /** Lines repeated at the start of the next chunk, so code near a boundary appears whole in at least one chunk. */
  overlap: number;
  /** How far back from the window end to look for a natural boundary (blank line / closing brace). */
  boundarySearch: number;
}

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxLines: 60, overlap: 10, boundarySearch: 15 };

export interface Chunk {
  filePath: string;
  /** 1-based, inclusive. */
  startLine: number;
  /** 1-based, inclusive. */
  endLine: number;
  content: string;
  contentHash: string;
}

/** Splits text into lines; a trailing newline does not create an extra empty line. */
export function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** A line where cutting a chunk is unlikely to split a statement: blank, or a closing brace at low indentation. */
function isBoundary(line: string): boolean {
  return line.trim() === "" || /^\s{0,4}[})\]];?\s*$/.test(line);
}

/**
 * Line-based chunking with overlap. "Source-aware" only in a lightweight sense:
 * a window may end a few lines early at a blank line or a top-level closing brace,
 * so Java methods/classes are less often cut mid-body. Line numbers are preserved
 * exactly, which is what evidence citations depend on.
 */
export function chunkFile(file: RepoFile, opts: ChunkOptions = DEFAULT_CHUNK_OPTIONS): Chunk[] {
  if (opts.overlap >= opts.maxLines) throw new Error("overlap must be smaller than maxLines");
  const lines = splitLines(file.content);
  const chunks: Chunk[] = [];
  let start = 0; // 0-based index of the first line of the current chunk

  while (start < lines.length) {
    let end = Math.min(start + opts.maxLines, lines.length); // exclusive
    if (end < lines.length) {
      // Look back for a natural boundary, but never shrink below overlap+1 lines (guarantees progress).
      const floor = Math.max(start + opts.overlap + 1, end - opts.boundarySearch);
      for (let i = end - 1; i >= floor; i--) {
        if (isBoundary(lines[i]!)) {
          end = i + 1;
          break;
        }
      }
    }
    const content = lines.slice(start, end).join("\n");
    if (content.trim() !== "") {
      chunks.push({
        filePath: file.relPath,
        startLine: start + 1,
        endLine: end,
        content,
        contentHash: sha256(content),
      });
    }
    if (end >= lines.length) break;
    start = end - opts.overlap;
  }
  return chunks;
}

/** Text sent to the embedding model: the file path gives the model context the bare snippet lacks. */
export function embeddingText(chunk: Chunk): string {
  return `File: ${chunk.filePath} (lines ${chunk.startLine}-${chunk.endLine})\n\n${chunk.content}`;
}
