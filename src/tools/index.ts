import type { BetaTool } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import { readRepoFile } from "./read-file";
import { MAX_TOP_K, searchCode, type SearchFn } from "./search-code";
import { ToolInputError, type ToolOutput } from "./types";

export type { ObservedRange, ToolOutput } from "./types";

const SearchCodeInput = z.object({ query: z.string(), top_k: z.number().int().nullish() });
const ReadFileInput = z.object({
  path: z.string(),
  start_line: z.number().int().nullish(),
  end_line: z.number().int().nullish(),
});

export const EVIDENCE_TOOL_NAMES = ["search_code", "read_file"] as const;
export type EvidenceToolName = (typeof EVIDENCE_TOOL_NAMES)[number];

export const EVIDENCE_TOOL_DEFINITIONS: BetaTool[] = [
  {
    name: "search_code",
    description:
      "Semantic search over the indexed repository: source code, configuration, build files, SQL schema/migrations and docs. " +
      "Returns the most relevant line-numbered excerpts with file paths and similarity scores. Query with natural language " +
      "or with identifiers taken from the error (class, method, table or column names, message text). Results are " +
      "excerpts of fixed-size chunks; use read_file to see the full context before relying on them.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for." },
        top_k: { type: "integer", description: `Number of results to return (1-${MAX_TOP_K}). 5 is a good default.` },
      },
      required: ["query", "top_k"],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description:
      "Read a file from the repository, returned with line numbers. The path is relative to the repository root, exactly " +
      "as shown in search results. Optionally pass start_line and end_line (1-based, inclusive) to read a range. At most " +
      "400 lines are returned per call. Only indexed file types (source, config, build, SQL, docs) can be read.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repository-relative file path, e.g. src/main/java/com/example/App.java" },
        start_line: { type: "integer", description: "First line to return (1-based). Omit to start at line 1." },
        end_line: { type: "integer", description: "Last line to return (inclusive). Omit to read to the end." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

/** The two evidence-gathering tools, bound to one repository root and one index snapshot. */
export interface CodeTools {
  execute(name: EvidenceToolName, input: unknown): Promise<ToolOutput>;
}

export function createCodeTools(rootDir: string, search: SearchFn): CodeTools {
  return {
    async execute(name, input) {
      try {
        if (name === "search_code") {
          const parsed = SearchCodeInput.safeParse(input);
          if (!parsed.success) return invalidInput(name, parsed.error);
          return await searchCode(search, parsed.data);
        }
        const parsed = ReadFileInput.safeParse(input);
        if (!parsed.success) return invalidInput(name, parsed.error);
        return await readRepoFile(rootDir, parsed.data);
      } catch (err) {
        if (err instanceof ToolInputError) return { text: err.message, isError: true, observed: [], summary: err.message };
        throw err; // infrastructure failures (DB down, embedding API error) abort the run instead of misleading the model
      }
    },
  };
}

function invalidInput(name: string, error: z.ZodError): ToolOutput {
  const msg = `Invalid input for ${name}: ${z.prettifyError(error)}`;
  return { text: msg, isError: true, observed: [], summary: "invalid input" };
}
