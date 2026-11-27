import { execFile } from "node:child_process";
import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { WORKSPACES_DIR } from "../config";

const exec = promisify(execFile);

export interface RepoSource {
  /** Stable identity used in the database, e.g. "local:/abs/path" or "github:owner/repo". */
  identifier: string;
  /** Absolute, symlink-resolved root directory on disk. */
  rootDir: string;
  /** HEAD commit if rootDir is the top level of a git work tree (informational only). */
  gitCommit: string | null;
}

const GITHUB_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

/** Accepts a local directory path or a public https://github.com/<owner>/<repo> URL (shallow-cloned into WORKSPACES_DIR). */
export async function resolveRepo(repoArg: string): Promise<RepoSource> {
  const gh = GITHUB_URL.exec(repoArg);
  if (gh) {
    const [, owner, repo] = gh as unknown as [string, string, string];
    const dir = path.join(WORKSPACES_DIR, "github.com", owner, repo);
    await cloneOrUpdate(`https://github.com/${owner}/${repo}.git`, dir);
    const rootDir = await realpath(dir);
    return { identifier: `github:${owner}/${repo}`, rootDir, gitCommit: await gitHead(rootDir) };
  }
  if (/^[a-z]+:\/\//i.test(repoArg)) {
    throw new Error(`Unsupported repository URL: ${repoArg} (only public https://github.com/<owner>/<repo> URLs are supported)`);
  }

  const rootDir = await realpath(path.resolve(repoArg)).catch(() => {
    throw new Error(`Repository path does not exist: ${repoArg}`);
  });
  if (!(await stat(rootDir)).isDirectory()) throw new Error(`Repository path is not a directory: ${repoArg}`);
  return { identifier: `local:${rootDir}`, rootDir, gitCommit: await gitHead(rootDir) };
}

async function cloneOrUpdate(url: string, dir: string): Promise<void> {
  const exists = await stat(path.join(dir, ".git")).then(() => true, () => false);
  // execFile with an argument array: no shell, so the URL cannot inject commands.
  if (!exists) {
    await mkdir(path.dirname(dir), { recursive: true });
    await exec("git", ["clone", "--depth", "1", "--", url, dir], { timeout: 300_000 });
  } else {
    await exec("git", ["-C", dir, "fetch", "--depth", "1", "origin", "HEAD"], { timeout: 300_000 });
    await exec("git", ["-C", dir, "reset", "--hard", "FETCH_HEAD"], { timeout: 60_000 });
  }
}

async function gitHead(rootDir: string): Promise<string | null> {
  try {
    const top = (await exec("git", ["-C", rootDir, "rev-parse", "--show-toplevel"])).stdout.trim();
    if ((await realpath(top)) !== rootDir) return null; // a subdirectory of some other repo: HEAD would be misleading
    return (await exec("git", ["-C", rootDir, "rev-parse", "HEAD"])).stdout.trim();
  } catch {
    return null;
  }
}
