import type pg from "pg";
import pgvector from "pgvector";
import type { Embedder } from "../embeddings/embedder";

export interface SearchHit {
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
  /** Cosine similarity in [-1, 1]; higher is more similar. */
  score: number;
}

/**
 * Semantic search within ONE snapshot (one repository revision).
 *
 * The HNSW index is approximate and filters (snapshot_id) are applied after the index scan;
 * `hnsw.iterative_scan` (pgvector >= 0.8) keeps scanning until enough rows pass the filter,
 * so a snapshot never gets fewer than topK hits just because other snapshots crowd the index.
 */
export async function searchChunks(
  pool: pg.Pool,
  embedder: Embedder,
  snapshotId: number,
  query: string,
  topK: number,
): Promise<SearchHit[]> {
  const queryVec = pgvector.toSql(await embedder.embedQuery(query));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
    const { rows } = await client.query(
      `SELECT file_path, start_line, end_line, content, 1 - (embedding <=> $1::vector) AS score
       FROM chunks
       WHERE snapshot_id = $2
       ORDER BY embedding <=> $1::vector
       LIMIT $3`,
      [queryVec, snapshotId, topK],
    );
    await client.query("COMMIT");
    return rows.map((r) => ({
      filePath: r.file_path,
      startLine: r.start_line,
      endLine: r.end_line,
      content: r.content,
      score: Number(r.score),
    }));
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
