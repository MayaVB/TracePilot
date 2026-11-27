import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isIgnoredDirName, isIncludedPath, looksBinary, MAX_FILE_BYTES } from "./file-filter";

export interface RepoFile {
  /** Repository-relative path with posix separators, e.g. "src/main/java/App.java". */
  relPath: string;
  content: string;
  sha256: string;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Lists indexable files under `root`, sorted by path for deterministic output.
 * Symlinks are not followed, so indexing can never escape the repository root.
 */
export async function listRepoFiles(root: string): Promise<RepoFile[]> {
  const files: RepoFile[] = [];

  async function walk(dirAbs: string, dirRel: string): Promise<void> {
    const entries = await readdir(dirAbs, { withFileTypes: true });
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      const abs = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (!isIgnoredDirName(entry.name)) await walk(abs, rel);
      } else if (entry.isFile() && isIncludedPath(rel)) {
        if ((await stat(abs)).size > MAX_FILE_BYTES) continue;
        const buf = await readFile(abs);
        if (looksBinary(buf)) continue;
        const content = buf.toString("utf8");
        files.push({ relPath: rel, content, sha256: sha256(content) });
      }
    }
  }

  await walk(root, "");
  return files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

/**
 * Content fingerprint of a repository: changes whenever any indexed file is added,
 * removed, renamed or edited. Used as the snapshot revision instead of the git HEAD
 * SHA, because uncommitted working-tree changes must count as a different revision.
 */
export function fingerprint(files: RepoFile[]): string {
  return sha256(files.map((f) => `${f.relPath}\0${f.sha256}`).join("\n"));
}
