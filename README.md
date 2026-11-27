# TracePilot

TracePilot is an AI agent that investigates software failures in a code repository. You give it a repository
(local path or public GitHub URL) and an error description or stack trace. It searches the code semantically,
reads the relevant files, and returns a structured report with the likely root cause, file/line evidence, a
suggested fix, and an explicit statement of what it could not verify.

This is **milestone 1**: a small but complete RAG + tool-calling agent, evaluated end to end against a real,
reproducible bug in a Spring Boot application. The longer-term direction (logs, commits, deployments,
dashboard) is deliberately not built yet.

> **Status: in progress.** Verified so far: the seeded bug reproduces deterministically (baseline passes, buggy
> version fails for the intended reason, identical stack trace across runs), the demo repository indexes into
> pgvector with real local embeddings, and 116 deterministic tests pass. **The end-to-end investigation with a
> real LLM has not been completed yet**, so there is no verified example report. Until it is, the milestone is incomplete.

## Architecture

```mermaid
flowchart LR
  subgraph Ingestion
    R[Repo<br/>local path / GitHub clone] --> F[File filter<br/>java, md, yml, sql, pom, gradle<br/>no .env / build / binaries]
    F --> C[Line chunker<br/>60 lines, 10 overlap,<br/>exact line numbers]
    C --> E[Voyage voyage-code-3<br/>1024-d embeddings]
  end
  E --> DB[(Postgres + pgvector<br/>repositories → snapshots → chunks<br/>HNSW cosine)]

  subgraph Agent [LangGraph agent]
    A[agent node<br/>Claude Opus 5.5] -->|tool_use| T[tools node]
    T -->|tool_result| A
    A -->|no tool call| N[nudge] --> A
    T -->|submit_report accepted| END((report))
  end
  T -- search_code --> DB
  T -- read_file<br/>root-confined --> R
  T --> V{Zod schema +<br/>grounding check}
  V -- rejected --> A
```

Key design decisions:

| Decision | Why |
|---|---|
| **Snapshot = content fingerprint** of all indexed files (not git HEAD) | Uncommitted edits count as a new revision. Retrieval is always scoped to one snapshot, so code from different versions never mixes. Re-indexing unchanged content writes nothing; unchanged chunks reuse their embeddings. |
| **LangGraph for orchestration, official Anthropic SDK inside the nodes** | Current Claude models reject forced `tool_choice` (which LangChain's structured-output helper relies on) and require thinking blocks to be passed back verbatim. Owning the request keeps those correct; LangGraph still owns state, routing and budgets. |
| **Final report via a `submit_report` tool**, validated with Zod | Invalid reports get concrete error messages back and the model can correct them (bounded retries). |
| **Grounding check** | Every evidence line must have been shown to the model by `search_code` or `read_file` during the run. Reports citing unseen lines are rejected in-graph. "Evidence comes from tools" is enforced, not just requested. |
| **Shared file filter** for indexing and `read_file` | The agent can never open a file indexing would skip (`.env`, `.git/`, `target/`, binaries). `read_file` also rejects absolute paths, `..`, and symlinks resolving outside the root. |
| **Budgets** on tool calls, model requests and total tokens | No infinite loops; the model sees its remaining tool budget in each tool result. |
| **System prompt written before the bug existed** | The prompt describes a generic investigation method, not this bug class, so the evaluation is not tuned to the answer. |

## Setup

Requirements: Node.js ≥ 22, Docker (for Postgres), Java 21 (only to reproduce the demo bug).

```bash
npm install
cp .env.example .env      # then fill in the two API keys
npm run db:up             # Postgres 17 + pgvector on localhost:5433
```

### Required API keys

| Variable | Used for | Where |
|---|---|---|
| `ANTHROPIC_API_KEY` | the investigation agent (`claude-opus-5-5` by default) | https://platform.claude.com |
| `VOYAGE_API_KEY` | code embeddings (`voyage-code-3`) | https://dashboard.voyageai.com |

`.env` is gitignored. Optional overrides (model, effort, budgets) are listed in `.env.example`.

### Run locally for free (Ollama)

The same agent, tools and evaluation run on local models through [Ollama](https://ollama.com); no API keys
needed. A GPU is not required (CPU works, just slower).

```bash
ollama serve                                   # or the Ollama desktop/systemd service
ollama pull qwen3:8b                           # agent (5.2 GB)
ollama pull qwen3-embedding:0.6b               # embeddings (0.6 GB, 1024-d like voyage-code-3)

# in .env (or per command):
TRACEPILOT_LLM_PROVIDER=ollama
TRACEPILOT_EMBEDDING_PROVIDER=ollama

npm run eval:local                             # = npm run eval with both providers set to ollama
```

Providers are independent: e.g. local embeddings with Claude is `TRACEPILOT_EMBEDDING_PROVIDER=ollama` alone.
Indexes are keyed by embedding model, so Voyage and Ollama indexes of the same repository coexist without mixing.

How it works: `OllamaModelClient` implements the same `ModelClient` interface as the Claude client. It translates
the agent's requests to Ollama's `/api/chat` (tool calls, tool results, system prompt) and the replies back,
so the LangGraph graph, tools, report validation, grounding check and evaluator are shared. Local-specific
safeguards: an explicit context window (`TRACEPILOT_OLLAMA_NUM_CTX`, default 32768), since Ollama would
otherwise silently drop the start of the conversation; a pre-flight size check that fails the run instead of
truncating; and a per-turn output cap (8192 tokens).

On a CPU-only laptop (e.g. 8-core i5, 16 GB RAM) expect roughly 15–30 minutes per investigation with
`qwen3:8b`, which needs ~8 GB of free RAM at a 32K context. `qwen3:4b` is about twice as fast.

## Usage

### Index a repository

```bash
npm run index -- --repo ./demo/spring-app
npm run index -- --repo https://github.com/<owner>/<repo>   # shallow clone into .tracepilot/workspaces/
```

Running it again on unchanged content reports `Unchanged` and makes no embedding calls.

### Run an investigation

```bash
npm run investigate -- \
  --repo ./demo/spring-app \
  --error "Creating a payment fails with a database constraint violation"

# or pass a full stack trace from a file
npm run investigate -- --repo ./demo/spring-app --error-file path/to/stacktrace.txt
```

The repository is indexed automatically if its current content is not indexed yet. The trace prints live
(`[Tool] search_code`, `[Result] ...`, `[Final Report]`), and each run is saved to `runs/<timestamp>/`:

- `trace.jsonl` — every model response, tool call and full tool result, in order (written incrementally)
- `report.json` — outcome, validated report, token/tool statistics, snapshot and model info
- `transcript.json` — the exact Claude conversation (thinking signatures omitted)

Exit code `0` means a validated report was produced; `2` means the run ended without one (budget exhausted,
refusal, or repeated invalid reports). The outcome is printed either way.

## The demo bug and the end-to-end experiment

`demo/spring-app` is a small Spring Boot 4.1 payments service (REST controller, service, JPA entity,
repository, Flyway migrations, H2). It ships with one seeded defect. The ground truth and the fix live in
`eval/fixtures/payment-status-constraint/`, **outside** the repository root the agent can read.

```bash
npm run test:spring   # Step A: reproduce the bug (needs Java 21 on PATH or JAVA_HOME)
npm run eval          # Steps B–D: index → investigate with only the captured error → score
```

`test:spring` copies the app twice, applies `baseline.patch` (the fix) to one copy and runs `./mvnw test` in
both. It asserts that the baseline passes and that the buggy version compiles, starts, and fails exactly one
test with a `DataIntegrityViolationException` on `CHK_PAYMENT_STATUS`. It then saves the real stack trace to
`captured/`. That stack trace is the only input the agent gets.

`eval` checks the report against `ground-truth.json`:

- the root cause names the mechanism
- both required locations are cited with tight, correct line ranges (resolved from patterns at evaluation time)
- every citation is within file bounds
- both tools were used
- every cited line appeared in a tool result (re-checked from the trace)
- the fix addresses the mechanism
- the report makes no claims of having run code

Results are saved to `eval/results/<timestamp>/` whether the agent passes or fails.

## Tests

| Command | What | Needs |
|---|---|---|
| `npm test` | file filtering, chunk line numbers, path traversal, report schema + grounding, the LangGraph workflow driven by a scripted mock model (budgets, nudges, rejections, refusals), evaluator | nothing |
| `npm run test:db` | idempotent indexing, change detection, embedding reuse, interrupted-run recovery, retrieval, snapshot isolation (fake embedder, real pgvector) | `npm run db:up` |
| `npm run test:spring` | the reproducible Spring Boot bug (baseline passes, buggy fails for the intended reason) | Java 21 |
| `npm run test:llm` | real retrieval + the full end-to-end investigation with the configured providers (**costs money** with Claude/Voyage; free but slow with Ollama; skipped when the providers are unavailable) | keys or Ollama, DB |
| `npm run typecheck` | `tsc --noEmit` | |

## Current limitations

- **One bug, one repository.** The evaluation shows the agent can solve this seeded bug. It is not a benchmark, and the bug was designed by the same author as the agent.
- Retrieval is single-stage dense search over fixed line windows: no hybrid/keyword search, no reranking, no AST-aware chunking.
- The agent can only read code. It cannot run tests, query databases, or read logs, commits or deployments.
- Only Java/Spring-style repositories are covered by the file filter (Java, Markdown, YAML, properties, SQL, Maven/Gradle files).
- The token budget counts all tokens processed per request (including cache reads), so it is conservative relative to cost.
- GitHub support is public repositories over HTTPS only, shallow clone of the default branch.
