import { describe, expect, it } from "vitest";
import { chunkFile, embeddingText, splitLines } from "../../src/ingestion/chunker";
import { sha256, type RepoFile } from "../../src/ingestion/walker";
import { numberedLines } from "../helpers/temp-repo";

function file(content: string, relPath = "src/Foo.java"): RepoFile {
  return { relPath, content, sha256: sha256(content) };
}

describe("chunkFile", () => {
  it("keeps a small file in a single chunk with exact line numbers", () => {
    const chunks = chunkFile(file("a\nb\nc\n"));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ filePath: "src/Foo.java", startLine: 1, endLine: 3, content: "a\nb\nc" });
  });

  it("splits long files into overlapping windows whose content matches the cited line numbers", () => {
    const content = numberedLines(150);
    const lines = splitLines(content);
    const chunks = chunkFile(file(content), { maxLines: 60, overlap: 10, boundarySearch: 0 });

    expect(chunks.map((c) => [c.startLine, c.endLine])).toEqual([
      [1, 60],
      [51, 110],
      [101, 150],
    ]);
    for (const c of chunks) {
      // The core invariant evidence citations depend on: content == lines[startLine..endLine].
      expect(c.content).toBe(lines.slice(c.startLine - 1, c.endLine).join("\n"));
      expect(c.contentHash).toBe(sha256(c.content));
    }
  });

  it("covers every line of the file", () => {
    const content = numberedLines(237);
    const chunks = chunkFile(file(content));
    const covered = new Set<number>();
    for (const c of chunks) for (let l = c.startLine; l <= c.endLine; l++) covered.add(l);
    expect(covered.size).toBe(237);
    expect(chunks[0]!.startLine).toBe(1);
    expect(chunks.at(-1)!.endLine).toBe(237);
  });

  it("prefers to end a chunk at a closing brace near the window end", () => {
    const body = Array.from({ length: 52 }, (_, i) => `        int v${i} = ${i};`);
    const content = ["class Foo {", "    void a() {", ...body, "    }", "", ...body, "    }", "}"].join("\n");
    const chunks = chunkFile(file(content), { maxLines: 60, overlap: 5, boundarySearch: 15 });
    // Line 56 is blank (after "    }" on line 55): the first chunk should stop there instead of at line 60.
    expect(chunks[0]!.endLine).toBe(56);
    expect(splitLines(content)[chunks[0]!.endLine - 1]!.trim()).toBe("");
  });

  it("handles CRLF line endings and files without a trailing newline", () => {
    const chunks = chunkFile(file("a\r\nb\r\nc"));
    expect(chunks[0]).toMatchObject({ startLine: 1, endLine: 3, content: "a\nb\nc" });
  });

  it("produces no chunks for empty or whitespace-only files", () => {
    expect(chunkFile(file(""))).toEqual([]);
    expect(chunkFile(file("\n\n  \n"))).toEqual([]);
  });

  it("includes the file path and line range in the embedded text", () => {
    const [c] = chunkFile(file("class Foo {}\n", "src/main/java/Foo.java"));
    expect(embeddingText(c!)).toBe("File: src/main/java/Foo.java (lines 1-1)\n\nclass Foo {}");
  });
});
