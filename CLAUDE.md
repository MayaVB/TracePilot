# TracePilot — notes for Claude

## Project goal

Portfolio project toward an AI incident-investigation platform (RAG + agents over code, logs, deployments).
**Current milestone (1): a small, genuinely working RAG code-investigation agent**, proven end to end on one
real, reproducible Spring Boot bug. Prefer the smallest credible system over platform features.

Out of scope until later milestones: dashboard, multi-agent, Redis/RabbitMQ/K8s, auth, cloud, PR creation,
automatic code modification, more demo repositories, observability infrastructure.

## Layout

```
src/
  config.ts            env loading (.env via process.loadEnvFile), Zod config, EMBEDDING_DIMENSIONS=1024
  db/schema.ts         idempotent DDL: repositories → snapshots → chunks (vector(1024), HNSW cosine)
  ingestion/           file-filter (shared with read_file), walker+fingerprint, chunker, repo-source (local/GitHub), indexer
  embeddings/          Embedder interface + VoyageEmbedder (document vs query input types)
  retrieval/search.ts  cosine search scoped to one snapshot (hnsw.iterative_scan)
  tools/               search_code, read_file (path-guard), tool definitions, CodeTools registry
  agent/               LangGraph graph, prompts (frozen, generic), report schema + grounding, model seam, trace
  pipeline.ts          resolve → index → investigate → persist run (used by CLI and eval)
  cli/                 index-repo.ts, investigate.ts
demo/spring-app/       Spring Boot 4.1 demo app (BUGGY version: the agent's target)
eval/                  verify-bug.ts (Step A), run-eval.ts (B–D), evaluate.ts, fixtures/ (ground truth — never indexed)
tests/                 unit/ (no deps), db/ (pgvector), llm/ (paid, opt-in), helpers/
```

## Architectural decisions (keep unless there is a reason)

- **LangGraph orchestrates; the official `@anthropic-ai/sdk` makes the model call** (`client.beta.messages.stream().finalMessage()`).
  Not `ChatAnthropic`: Opus 5.5 rejects forced `tool_choice` and requires thinking blocks echoed verbatim.
  Request: `claude-opus-5-5`, adaptive thinking (`display: "summarized"`), `output_config.effort` (default high),
  top-level `cache_control` auto-caching, server-side `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`).
  No `tool_choice`, no `temperature`, no `budget_tokens` (all 400 on current models).
- **`ModelClient` is the only LLM seam**; tests use `tests/helpers/scripted-model.ts`.
- **Providers** (`src/providers.ts`): `TRACEPILOT_LLM_PROVIDER=anthropic|ollama`, `TRACEPILOT_EMBEDDING_PROVIDER=voyage|ollama`.
  `OllamaModelClient` (`src/agent/ollama-model.ts`) translates the Anthropic-format request/response to Ollama `/api/chat`
  (streaming NDJSON — avoids fetch's 5-min header timeout on CPU). Anthropic message format stays the internal format
  (deliberate: smallest change for 2 providers; revisit if a third is added). Ollama safeguards: explicit `num_ctx`,
  pre-flight context-size check (`ContextWindowError` instead of silent truncation), 8192-token per-turn output cap.
  `OllamaEmbedder` requests 1024 dims and adds the Qwen3-Embedding query instruction; no schema change.
  No extra npm dependencies (plain fetch).
- **Final report = `submit_report` strict tool**, hand-written JSON schema + Zod validation (kept in sync by a unit test),
  plus the **grounding check** (cited lines ⊆ lines shown by tools). Rejections go back to the model, max 3.
- **Budgets**: tool calls, model calls, total tokens (config/env); LangGraph recursionLimit is only a backstop.
- **Snapshot identity** = (repo, content fingerprint, embedding model, chunker version). Bump `CHUNKER_VERSION` when chunking changes.
- **Embedding reuse key** includes path + line range + content hash, because the embedded text includes the path and line range.
- **Ground truth isolation**: only `demo/spring-app` is indexed/readable; fixtures live in `eval/`. Never put hints
  (TODOs, comments, test names) about the seeded bug into `demo/spring-app`. Do not change the system prompt to
  mention the bug class; do not edit the fixture to make the agent pass.

## Seeded bug (ground truth — do not leak into demo/spring-app)

`PaymentService.initialStatus` assigns `PaymentStatus.AUTHORIZED` for amounts ≤ 1000.00, but
`chk_payment_status` (V1 migration) allows only PENDING/COMPLETED/FAILED. The fix (`V3__allow_authorized_status.sql`)
is stored as `eval/fixtures/payment-status-constraint/baseline.patch`. `ddl-auto: validate` does not check CHECK
constraints, so the app starts; the INSERT fails deterministically with `CHK_PAYMENT_STATUS`.

## Commands

```bash
npm test / npm run test:db / npm run test:spring / npm run test:llm / npm run typecheck
npm run db:up                          # pgvector on localhost:5433 (5432 is taken by a local Postgres)
npm run index -- --repo <path|github-url>
npm run investigate -- --repo <path|github-url> --error "<text>" | --error-file <file>
npm run eval                           # needs captured error from test:spring
```

Environment quirks on this machine: Node 24 and JDK 21 live in `~/.local/opt/` and may not be on a
non-interactive PATH (`export PATH=$HOME/.local/opt/node-v24.22.2-linux-x64/bin:$PATH`,
`JAVA_HOME=$HOME/.local/opt/jdk-21.0.13+9`). Docker may need `sg docker -c "..."` in sessions started before
the docker group membership took effect. Ollama v0.40.16 (CPU-only build, user-level) is in
`~/.local/opt/ollama-v0.40.16/bin/ollama`; start with
`OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_MAX_LOADED_MODELS=2 ollama serve`. CPU-only machine
(i5-12450H, 15 GiB RAM, no CUDA GPU): qwen3:8b is slow (minutes per turn) and memory-tight.

## Implemented

- Ingestion (filter, chunking with exact line numbers, fingerprinted snapshots, idempotent + resumable indexing, embedding reuse)
- Voyage `voyage-code-3` embeddings, pgvector HNSW cosine retrieval scoped per snapshot
- `search_code` / `read_file` tools with repository-boundary enforcement
- LangGraph investigation agent with budgets, nudges, strict report tool, Zod validation, grounding check
- Live terminal trace + JSONL trace + report/transcript per run
- Demo Spring Boot app with reproducible seeded bug, automated verification, captured real stack trace
- Evaluator + end-to-end eval script; unit/db/llm test split

## Known issues / status

- **Milestone incomplete**: no end-to-end run with a real LLM has finished yet (Steps C–D). Record the verified result in
  README ("Example investigation") and update the README status note once one passes.
  - Step A verified (`npm run test:spring`, identical captured trace across 2 runs).
  - Step B verified with local embeddings (qwen3-embedding:0.6b: 15 files / 18 chunks, re-index is a no-op).
  - First `npm run eval:local` (qwen3:8b) was interrupted by a reboot before its first model turn completed;
    only ~3 GiB RAM was free (qwen3:8b at 32K ctx needs ~8 GB). Re-run with more free RAM, or try qwen3:4b.
  - No Anthropic/Voyage keys configured yet, so the Claude + Voyage path is untested against the real APIs.
- Retrieval finding: with qwen3-embedding:0.6b the neutral query in `tests/llm/e2e.test.ts` ranks PaymentController.java
  4th (test expects top 3), so that real-model test fails with local embeddings. Left unchanged on purpose; compare with Voyage.

## Next steps (later milestones, not now)

Hybrid retrieval (BM25 + dense) and reranking; AST-aware chunking; commit/diff analysis tool; log ingestion;
persistent agent state via a LangGraph checkpointer; more fixtures for a real eval set; React dashboard; tracing/observability.
