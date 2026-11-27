import { readFile } from "node:fs/promises";
import { MAX_FILE_BYTES, looksBinary } from "../ingestion/file-filter";
import { splitLines } from "../ingestion/chunker";
import { resolveRepoPath } from "./path-guard";
import { ToolInputError, type ToolOutput } from "./types";

/** Keeps a single read from flooding the context window; the agent can page with start_line/end_line. */
export const MAX_LINES_PER_READ = 400;

export interface ReadFileInput {
  path: string;
  start_line?: number | null;
  end_line?: number | null;
}

export function formatNumberedLines(lines: string[], firstLineNo: number): string {
  const width = String(firstLineNo + lines.length - 1).length;
  return lines.map((l, i) => `${String(firstLineNo + i).padStart(width)} | ${l}`).join("\n");
}

export async function readRepoFile(rootDir: string, input: ReadFileInput): Promise<ToolOutput> {
  const { absPath, relPath } = await resolveRepoPath(rootDir, input.path);
  const buf = await readFile(absPath);
  if (buf.length > MAX_FILE_BYTES || looksBinary(buf)) throw new ToolInputError(`"${relPath}" is binary or too large to read.`);
  const lines = splitLines(buf.toString("utf8"));
  const total = lines.length;
  if (total === 0) {
    return { text: `${relPath} is empty.`, isError: false, observed: [], summary: `${relPath} (empty)` };
  }

  const start = input.start_line ?? 1;
  const requestedEnd = input.end_line ?? total;
  if (start < 1 || start > total) throw new ToolInputError(`start_line ${start} is out of range: ${relPath} has ${total} lines.`);
  if (requestedEnd < start) throw new ToolInputError(`end_line (${requestedEnd}) must be >= start_line (${start}).`);
  const end = Math.min(requestedEnd, total, start + MAX_LINES_PER_READ - 1);

  let header = `${relPath} — lines ${start}-${end} of ${total}`;
  if (end < Math.min(requestedEnd, total)) {
    header += ` (truncated to ${MAX_LINES_PER_READ} lines; call read_file again with start_line=${end + 1} to continue)`;
  }
  return {
    text: `${header}\n${formatNumberedLines(lines.slice(start - 1, end), start)}`,
    isError: false,
    observed: [{ file: relPath, startLine: start, endLine: end }],
    summary: `${relPath}:${start}-${end} (of ${total})`,
  };
}
