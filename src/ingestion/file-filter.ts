import path from "node:path";

/**
 * Single source of truth for which repository files are visible to TracePilot.
 * Used both by ingestion (what gets indexed) and by the read_file tool (what the
 * agent may open), so the agent can never read a file that indexing would skip
 * (.env files, build output, binaries, ...).
 */

/** Directory names skipped anywhere in the tree. Hidden directories (".git", ".idea", ...) are skipped too. */
const IGNORED_DIRS = new Set([
  "node_modules",
  "target",
  "build",
  "out",
  "dist",
  "bin",
  "generated",
  "generated-sources",
  "generated-test-sources",
]);

/** Allowed by extension. */
const INCLUDED_EXTENSIONS = new Set([
  ".java", // source
  ".md", // documentation
  ".yml", ".yaml", ".properties", // configuration
  ".sql", // schema / migrations
  ".gradle", ".kts", // Gradle build scripts (build.gradle, build.gradle.kts, settings.gradle.kts)
]);

/** Allowed by exact file name (build files without a distinctive extension). */
const INCLUDED_FILENAMES = new Set(["pom.xml"]);

/** Names that commonly hold credentials, even with an allowed extension (e.g. secrets.yml, credentials.properties). */
const SECRET_NAME = /(^|[-_.])(secrets?|credentials?|private[-_]?key)([-_.]|$)/i;

export const MAX_FILE_BYTES = 512 * 1024;

/** True if the repository-relative path (posix separators) should be indexed / readable. */
export function isIncludedPath(relPath: string): boolean {
  const segments = relPath.split("/");
  const fileName = segments[segments.length - 1] ?? "";
  for (const dir of segments.slice(0, -1)) {
    if (isIgnoredDirName(dir)) return false;
  }
  if (fileName.startsWith(".")) return false; // .env, .env.local, .gitignore, ...
  // Secret-looking names are excluded for config/data files; a Java class named Credentials.java is code, not a secret store.
  if (SECRET_NAME.test(fileName) && path.extname(fileName).toLowerCase() !== ".java") return false;
  if (fileName.endsWith(".kts") && !fileName.endsWith(".gradle.kts")) return false;
  return INCLUDED_FILENAMES.has(fileName) || INCLUDED_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

export function isIgnoredDirName(name: string): boolean {
  return name.startsWith(".") || IGNORED_DIRS.has(name);
}

/** Heuristic binary check: a NUL byte in the first 8 KiB. */
export function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}
