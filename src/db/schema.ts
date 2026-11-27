import pg from "pg";
import { EMBEDDING_DIMENSIONS } from "../config";

export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl, max: 5 });
}

/**
 * Idempotent schema setup. A full migration tool is unnecessary at this size;
 * every statement is IF NOT EXISTS so this runs on each CLI start.
 *
 *   repositories  one row per repo (local path or GitHub URL)
 *   snapshots     one row per indexed *content revision* of a repo, per embedding model + chunker version
 *   chunks        line-ranged slices of files in a snapshot, with their embedding
 *
 * Retrieval is always scoped to a single snapshot, so code from different revisions never mixes.
 */
export async function migrate(pool: pg.Pool): Promise<void> {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS vector;

    CREATE TABLE IF NOT EXISTS repositories (
      id          BIGSERIAL PRIMARY KEY,
      identifier  TEXT NOT NULL UNIQUE,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id               BIGSERIAL PRIMARY KEY,
      repository_id    BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      revision         TEXT NOT NULL,
      git_commit       TEXT,
      embedding_model  TEXT NOT NULL,
      chunker_version  TEXT NOT NULL,
      status           TEXT NOT NULL CHECK (status IN ('indexing', 'complete')),
      file_count       INT,
      chunk_count      INT,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at     TIMESTAMPTZ,
      UNIQUE (repository_id, revision, embedding_model, chunker_version)
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id            BIGSERIAL PRIMARY KEY,
      snapshot_id   BIGINT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
      file_path     TEXT NOT NULL,
      start_line    INT NOT NULL CHECK (start_line >= 1),
      end_line      INT NOT NULL CHECK (end_line >= start_line),
      content       TEXT NOT NULL,
      content_hash  TEXT NOT NULL,
      embedding     vector(${EMBEDDING_DIMENSIONS}) NOT NULL,
      UNIQUE (snapshot_id, file_path, start_line, end_line)
    );

    CREATE INDEX IF NOT EXISTS chunks_embedding_hnsw ON chunks USING hnsw (embedding vector_cosine_ops);
    CREATE INDEX IF NOT EXISTS chunks_content_hash ON chunks (content_hash);
  `);
}
