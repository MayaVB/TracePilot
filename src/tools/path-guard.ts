import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isIncludedPath } from "../ingestion/file-filter";
import { ToolInputError } from "./types";

export interface ResolvedRepoPath {
  absPath: string;
  /** Normalised repository-relative path with posix separators. */
  relPath: string;
}

/**
 * Resolves a model-supplied path to a file inside the repository root, or throws ToolInputError.
 *
 * Model output is untrusted input. Checks, in order:
 *  1. lexical: no absolute paths, NUL bytes, or ".." escaping the root
 *  2. ingestion filter: the file must be one indexing would include (blocks .env, .git/, build output, ...)
 *  3. canonical: after resolving symlinks, the file must still be inside the (canonical) root
 */
export async function resolveRepoPath(rootDir: string, requested: string): Promise<ResolvedRepoPath> {
  if (!requested || requested.includes("\0")) throw new ToolInputError("Invalid path.");
  const cleaned = requested.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (path.posix.isAbsolute(cleaned) || /^[A-Za-z]:\//.test(cleaned)) {
    throw new ToolInputError(`Absolute paths are not allowed: "${requested}". Use a path relative to the repository root.`);
  }
  const relPath = path.posix.normalize(cleaned);
  if (relPath === ".." || relPath.startsWith("../")) {
    throw new ToolInputError(`Path escapes the repository root: "${requested}".`);
  }
  if (!isIncludedPath(relPath)) {
    throw new ToolInputError(
      `"${relPath}" is not readable: it is excluded from the repository index (only source, config, build, SQL and docs files are available).`,
    );
  }

  const canonicalRoot = await realpath(rootDir);
  let absPath: string;
  try {
    absPath = await realpath(path.join(canonicalRoot, relPath));
  } catch {
    throw new ToolInputError(`File not found: "${relPath}".`);
  }
  const rel = path.relative(canonicalRoot, absPath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ToolInputError(`Path escapes the repository root: "${requested}".`);
  }
  if (!(await stat(absPath)).isFile()) throw new ToolInputError(`Not a file: "${relPath}".`);
  return { absPath, relPath };
}
