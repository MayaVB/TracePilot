import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { splitLines } from "../../src/ingestion/chunker";
import { indexRepository } from "../../src/ingestion/indexer";
import { resolveRepo } from "../../src/ingestion/repo-source";
import { searchChunks } from "../../src/retrieval/search";
import { FakeEmbedder } from "../helpers/fake-embedder";
import { makeTempRepo, numberedLines } from "../helpers/temp-repo";
import { createTestPool, resetTestDb } from "../helpers/test-db";

let pool: pg.Pool;

beforeAll(async () => {
  pool = await createTestPool();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetTestDb(pool);
});

const PAYMENT_SERVICE = `package com.example;

public class PaymentService {
    private final PaymentRepository repository;

    public Payment createPayment(CreatePaymentRequest request) {
        Payment payment = new Payment(request.amount(), request.currency());
        return repository.save(payment);
    }
}
`;

const SCHEMA = `CREATE TABLE payments (
    id BIGINT PRIMARY KEY,
    amount NUMERIC(19, 2) NOT NULL,
    currency VARCHAR(3) NOT NULL
);
`;

async function demoRepo() {
  return makeTempRepo({
    "src/main/java/com/example/PaymentService.java": PAYMENT_SERVICE,
    "src/main/resources/db/migration/V1__payments.sql": SCHEMA,
    "src/main/resources/application.yml": "spring:\n  application:\n    name: demo\n",
    "README.md": "# Demo\nA payments service.\n",
    "docs/long.md": numberedLines(130, "docs line"),
    ".env": "API_KEY=should-never-be-indexed\n",
    "target/classes/application.yml": "generated: true\n",
  });
}

async function countRows(table: string): Promise<number> {
  return Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
}

describe("indexRepository", () => {
  it("indexes only included files, with metadata matching the file contents", async () => {
    const root = await demoRepo();
    const repo = await resolveRepo(root);
    const result = await indexRepository(pool, new FakeEmbedder(), repo);

    expect(result.status).toBe("indexed");
    expect(result.fileCount).toBe(5);
    const { rows } = await pool.query(
      `SELECT c.file_path, c.start_line, c.end_line, c.content, c.content_hash, r.identifier, vector_dims(c.embedding) AS dims
       FROM chunks c JOIN snapshots s ON s.id = c.snapshot_id JOIN repositories r ON r.id = s.repository_id
       ORDER BY c.file_path COLLATE "C", c.start_line`,
    );
    const paths = [...new Set(rows.map((r) => r.file_path))];
    expect(paths).toEqual([
      "README.md",
      "docs/long.md",
      "src/main/java/com/example/PaymentService.java",
      "src/main/resources/application.yml",
      "src/main/resources/db/migration/V1__payments.sql",
    ]);
    expect(rows.some((r) => r.content.includes("should-never-be-indexed"))).toBe(false);

    // Every stored chunk's content must equal the exact line range of the file on disk.
    const { readFile } = await import("node:fs/promises");
    for (const r of rows) {
      const lines = splitLines(await readFile(path.join(root, r.file_path), "utf8"));
      expect(r.content).toBe(lines.slice(r.start_line - 1, r.end_line).join("\n"));
      expect(r.identifier).toBe(repo.identifier);
      expect(r.dims).toBe(1024);
      expect(r.content_hash).toMatch(/^[0-9a-f]{64}$/);
    }
    // The 130-line doc spans several chunks.
    expect(rows.filter((r) => r.file_path === "docs/long.md").length).toBeGreaterThan(1);
  });

  it("is idempotent: re-indexing unchanged content writes nothing and calls no embeddings", async () => {
    const repo = await resolveRepo(await demoRepo());
    const first = await indexRepository(pool, new FakeEmbedder(), repo);
    const chunksAfterFirst = await countRows("chunks");

    const embedder = new FakeEmbedder();
    const second = await indexRepository(pool, embedder, repo);

    expect(second.status).toBe("unchanged");
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(embedder.embeddedTexts).toBe(0);
    expect(await countRows("chunks")).toBe(chunksAfterFirst);
    expect(await countRows("snapshots")).toBe(1);
    expect(await countRows("repositories")).toBe(1);
  });

  it("creates a new snapshot for changed content and re-embeds only changed chunks", async () => {
    const root = await demoRepo();
    const repo = await resolveRepo(root);
    const first = await indexRepository(pool, new FakeEmbedder(), repo);

    await appendFile(path.join(root, "README.md"), "Now with refunds.\n");
    const embedder = new FakeEmbedder();
    const second = await indexRepository(pool, embedder, repo);

    expect(second.status).toBe("indexed");
    expect(second.snapshotId).not.toBe(first.snapshotId);
    expect(second.embeddedCount).toBe(1); // only README.md's single chunk changed
    expect(second.reusedCount).toBe(second.chunkCount - 1);
    expect(embedder.embeddedTexts).toBe(1);
    expect(await countRows("snapshots")).toBe(2);
  });

  it("rebuilds a snapshot left incomplete by an interrupted run without duplicating chunks", async () => {
    const repo = await resolveRepo(await demoRepo());
    const first = await indexRepository(pool, new FakeEmbedder(), repo);
    await pool.query("UPDATE snapshots SET status = 'indexing' WHERE id = $1", [first.snapshotId]);

    const again = await indexRepository(pool, new FakeEmbedder(), repo);
    expect(again.status).toBe("indexed");
    expect(again.snapshotId).toBe(first.snapshotId);
    expect(await countRows("chunks")).toBe(first.chunkCount);
  });
});

describe("searchChunks", () => {
  it("returns the most similar chunks with file paths, line ranges and scores", async () => {
    const repo = await resolveRepo(await demoRepo());
    const embedder = new FakeEmbedder();
    const { snapshotId } = await indexRepository(pool, embedder, repo);

    const hits = await searchChunks(pool, embedder, snapshotId, "createPayment repository save payment", 3);
    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({
      filePath: "src/main/java/com/example/PaymentService.java",
      startLine: 1,
      endLine: 10,
    });
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);

    const sqlHits = await searchChunks(pool, embedder, snapshotId, "CREATE TABLE payments currency NOT NULL", 1);
    expect(sqlHits[0]!.filePath).toBe("src/main/resources/db/migration/V1__payments.sql");
  });

  it("never mixes chunks from different snapshots (revisions)", async () => {
    const root = await demoRepo();
    const repo = await resolveRepo(root);
    const embedder = new FakeEmbedder();
    const v1 = await indexRepository(pool, embedder, repo);
    await writeFile(path.join(root, "src/main/java/com/example/Refund.java"), "class RefundService { void refund() {} }\n");
    const v2 = await indexRepository(pool, embedder, repo);

    const inV1 = await searchChunks(pool, embedder, v1.snapshotId, "RefundService refund", 10);
    const inV2 = await searchChunks(pool, embedder, v2.snapshotId, "RefundService refund", 10);
    expect(inV1.map((h) => h.filePath)).not.toContain("src/main/java/com/example/Refund.java");
    expect(inV2[0]!.filePath).toBe("src/main/java/com/example/Refund.java");
    expect(inV1.length).toBe(v1.chunkCount); // topK larger than the snapshot: returns all of it, nothing from v2
  });
});
