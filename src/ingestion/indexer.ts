import type pg from "pg";
import pgvector from "pgvector";
import type { Embedder } from "../embeddings/embedder";
import { CHUNKER_VERSION, chunkFile, embeddingText, type Chunk } from "./chunker";
import type { RepoSource } from "./repo-source";
import { fingerprint, listRepoFiles } from "./walker";

export interface IndexResult {
  repositoryId: number;
  snapshotId: number;
  revision: string;
  /** "unchanged": a complete snapshot for this exact content already existed; nothing was written. */
  status: "indexed" | "unchanged";
  fileCount: number;
  chunkCount: number;
  /** Chunks sent to the embedding API in this run. */
  embeddedCount: number;
  /** Chunks whose embedding was reused from an earlier snapshot (same file path + content + model). */
  reusedCount: number;
}

export type IndexProgress = (msg: string) => void;

/**
 * Indexes the current content of a repository into one snapshot.
 *
 * Idempotency: the snapshot key is (repository, content fingerprint, embedding model, chunker version).
 * Re-running on unchanged content finds the complete snapshot and writes nothing. An interrupted run
 * leaves a snapshot in status 'indexing', which the next run clears and rebuilds.
 */
export async function indexRepository(
  pool: pg.Pool,
  embedder: Embedder,
  repo: RepoSource,
  onProgress: IndexProgress = () => {},
): Promise<IndexResult> {
  const files = await listRepoFiles(repo.rootDir);
  const revision = fingerprint(files);
  onProgress(`Found ${files.length} indexable files (revision ${revision.slice(0, 12)})`);

  const repositoryId = Number(
    (
      await pool.query<{ id: string }>(
        `INSERT INTO repositories (identifier) VALUES ($1)
         ON CONFLICT (identifier) DO UPDATE SET identifier = EXCLUDED.identifier
         RETURNING id`,
        [repo.identifier],
      )
    ).rows[0]!.id,
  );

  const existing = await findSnapshot(pool, repositoryId, revision, embedder.model);
  if (existing?.status === "complete") {
    onProgress(`Snapshot ${existing.id} already indexed; nothing to do`);
    return {
      repositoryId,
      snapshotId: existing.id,
      revision,
      status: "unchanged",
      fileCount: existing.fileCount,
      chunkCount: existing.chunkCount,
      embeddedCount: 0,
      reusedCount: 0,
    };
  }

  const chunks = files.flatMap((f) => chunkFile(f));
  const reused = await findReusableEmbeddings(pool, embedder.model, chunks);
  const toEmbed = chunks.filter((c) => !reused.has(reuseKey(c)));
  onProgress(`${chunks.length} chunks: ${reused.size} reusable embeddings, ${toEmbed.length} to embed with ${embedder.model}`);
  // Embed before opening the transaction: network calls should not hold a DB transaction open.
  const vectors = await embedder.embedDocuments(toEmbed.map(embeddingText));
  const embeddings = new Map(reused);
  toEmbed.forEach((c, i) => embeddings.set(reuseKey(c), pgvector.toSql(vectors[i]!)!));

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const snapshotId = Number(
      (
        await client.query<{ id: string }>(
          `INSERT INTO snapshots (repository_id, revision, git_commit, embedding_model, chunker_version, status)
           VALUES ($1, $2, $3, $4, $5, 'indexing')
           ON CONFLICT (repository_id, revision, embedding_model, chunker_version)
           DO UPDATE SET status = 'indexing'
           RETURNING id`,
          [repositoryId, revision, repo.gitCommit, embedder.model, CHUNKER_VERSION],
        )
      ).rows[0]!.id,
    );
    await client.query("DELETE FROM chunks WHERE snapshot_id = $1", [snapshotId]); // leftovers of an interrupted run

    for (const c of chunks) {
      await client.query(
        `INSERT INTO chunks (snapshot_id, file_path, start_line, end_line, content, content_hash, embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
         ON CONFLICT (snapshot_id, file_path, start_line, end_line) DO NOTHING`,
        [snapshotId, c.filePath, c.startLine, c.endLine, c.content, c.contentHash, embeddings.get(reuseKey(c))],
      );
    }
    await client.query(
      `UPDATE snapshots SET status = 'complete', completed_at = now(), file_count = $2, chunk_count = $3 WHERE id = $1`,
      [snapshotId, files.length, chunks.length],
    );
    await client.query("COMMIT");
    onProgress(`Snapshot ${snapshotId} complete`);
    return {
      repositoryId,
      snapshotId,
      revision,
      status: "indexed",
      fileCount: files.length,
      chunkCount: chunks.length,
      embeddedCount: toEmbed.length,
      reusedCount: reused.size,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

interface SnapshotRow {
  id: number;
  status: "indexing" | "complete";
  fileCount: number;
  chunkCount: number;
}

export async function findSnapshot(
  pool: pg.Pool,
  repositoryId: number,
  revision: string,
  embeddingModel: string,
): Promise<SnapshotRow | null> {
  const { rows } = await pool.query(
    `SELECT id, status, file_count, chunk_count FROM snapshots
     WHERE repository_id = $1 AND revision = $2 AND embedding_model = $3 AND chunker_version = $4`,
    [repositoryId, revision, embeddingModel, CHUNKER_VERSION],
  );
  const r = rows[0];
  return r ? { id: Number(r.id), status: r.status, fileCount: r.file_count ?? 0, chunkCount: r.chunk_count ?? 0 } : null;
}

/** The embedded text includes the file path, so reuse requires the same path *and* content. */
function reuseKey(c: Chunk): string {
  return `${c.filePath}\0${c.startLine}\0${c.endLine}\0${c.contentHash}`;
}

async function findReusableEmbeddings(pool: pg.Pool, model: string, chunks: Chunk[]): Promise<Map<string, string>> {
  if (chunks.length === 0) return new Map();
  const { rows } = await pool.query<{ file_path: string; start_line: number; end_line: number; content_hash: string; embedding: string }>(
    `SELECT DISTINCT ON (c.file_path, c.start_line, c.end_line, c.content_hash)
            c.file_path, c.start_line, c.end_line, c.content_hash, c.embedding::text AS embedding
     FROM chunks c JOIN snapshots s ON s.id = c.snapshot_id
     WHERE s.status = 'complete' AND s.embedding_model = $1 AND c.content_hash = ANY($2)`,
    [model, [...new Set(chunks.map((c) => c.contentHash))]],
  );
  const wanted = new Set(chunks.map(reuseKey));
  const map = new Map<string, string>();
  for (const r of rows) {
    const key = `${r.file_path}\0${r.start_line}\0${r.end_line}\0${r.content_hash}`;
    if (wanted.has(key)) map.set(key, r.embedding);
  }
  return map;
}
