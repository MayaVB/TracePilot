import { symlink } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { MAX_LINES_PER_READ, readRepoFile } from "../../src/tools/read-file";
import { ToolInputError } from "../../src/tools/types";
import { makeTempRepo, numberedLines } from "../helpers/temp-repo";

let root: string;
let outside: string;

beforeAll(async () => {
  outside = await makeTempRepo({ "Secret.java": "class Secret { String key = \"outside\"; }\n" });
  root = await makeTempRepo({
    "src/main/java/App.java": "package demo;\n\nclass App {\n    void run() {}\n}\n",
    "docs/big.md": numberedLines(1000),
    ".env": "API_KEY=topsecret\n",
    "target/classes/app.yml": "built: true\n",
    "src/main/resources/application.yml": "server:\n  port: 8080\n",
  });
  await symlink(outside, path.join(root, "src/linked"));
  await symlink(path.join(outside, "Secret.java"), path.join(root, "src/main/java/Escape.java"));
});

describe("readRepoFile", () => {
  it("returns the file with line numbers and records the observed range", async () => {
    const out = await readRepoFile(root, { path: "src/main/java/App.java" });
    expect(out.isError).toBe(false);
    expect(out.text).toBe(
      "src/main/java/App.java — lines 1-5 of 5\n1 | package demo;\n2 | \n3 | class App {\n4 |     void run() {}\n5 | }",
    );
    expect(out.observed).toEqual([{ file: "src/main/java/App.java", startLine: 1, endLine: 5 }]);
  });

  it("supports line ranges and normalises ./ prefixes", async () => {
    const out = await readRepoFile(root, { path: "./src/main/java/App.java", start_line: 3, end_line: 4 });
    expect(out.text).toContain("lines 3-4 of 5");
    expect(out.text).toContain("3 | class App {");
    expect(out.text).not.toContain("package demo");
    expect(out.observed).toEqual([{ file: "src/main/java/App.java", startLine: 3, endLine: 4 }]);
  });

  it("caps very long reads and tells the agent how to continue", async () => {
    const out = await readRepoFile(root, { path: "docs/big.md" });
    expect(out.observed[0]).toMatchObject({ startLine: 1, endLine: MAX_LINES_PER_READ });
    expect(out.text).toContain(`start_line=${MAX_LINES_PER_READ + 1}`);
  });

  it("rejects out-of-range and inverted line ranges", async () => {
    await expect(readRepoFile(root, { path: "src/main/java/App.java", start_line: 99 })).rejects.toThrow(/out of range/);
    await expect(readRepoFile(root, { path: "src/main/java/App.java", start_line: 4, end_line: 2 })).rejects.toThrow(/end_line/);
  });

  describe("repository boundary", () => {
    it.each([
      ["parent traversal", "../../etc/passwd"],
      ["nested traversal", "src/../../outside.java"],
      ["absolute path", "/etc/passwd"],
      ["absolute path to a repo file", "/src/main/java/App.java"],
      ["windows absolute path", "C:\\Windows\\win.ini"],
      ["NUL byte", "src/main/java/App.java\0.md"],
    ])("rejects %s", async (_label, p) => {
      await expect(readRepoFile(root, { path: p })).rejects.toBeInstanceOf(ToolInputError);
    });

    it("rejects symlinks that resolve outside the repository", async () => {
      await expect(readRepoFile(root, { path: "src/main/java/Escape.java" })).rejects.toThrow(/escapes the repository root/);
      await expect(readRepoFile(root, { path: "src/linked/Secret.java" })).rejects.toThrow(/escapes the repository root/);
    });

    it.each([".env", "target/classes/app.yml", ".git/config"])("rejects files excluded from the index: %s", async (p) => {
      await expect(readRepoFile(root, { path: p })).rejects.toThrow(/excluded from the repository index/);
    });

    it("reports missing files without leaking anything", async () => {
      await expect(readRepoFile(root, { path: "src/main/java/Missing.java" })).rejects.toThrow(/File not found/);
    });
  });
});
