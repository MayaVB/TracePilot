import { defineConfig } from "vitest/config";

// Three test projects, separated by what they need:
//   unit — pure/deterministic, no network, no database (mock model, fake embedder)
//   db   — needs the docker-compose Postgres+pgvector (fake embedder, no API keys)
//   llm  — real Voyage + Claude calls; costs money; opt-in via `npm run test:llm`
export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["tests/unit/**/*.test.ts"] } },
      {
        test: {
          name: "db",
          include: ["tests/db/**/*.test.ts"],
          fileParallelism: false,
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: "llm",
          include: ["tests/llm/**/*.test.ts"],
          fileParallelism: false,
          testTimeout: 600_000,
        },
      },
    ],
  },
});
