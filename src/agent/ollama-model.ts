import type {
  BetaContentBlock,
  BetaMessage,
  BetaMessageParam,
  BetaToolUnion,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { ModelClient, ModelRequest } from "./model";

/**
 * Runs the agent on a local model through Ollama's /api/chat.
 *
 * The graph speaks the Anthropic Messages format (the format it was built on). This adapter
 * translates that request to Ollama's chat format and the reply back, so the graph, tools,
 * report validation, grounding check and evaluation are identical for both providers.
 * Anthropic-only request fields (cache_control, fallbacks, betas, effort) are ignored.
 */

interface OllamaToolCall {
  id?: string;
  function: { name: string; arguments: Record<string, unknown> | string };
}

interface OllamaMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  thinking?: string;
  tool_calls?: OllamaToolCall[];
  tool_name?: string;
}

interface OllamaChatChunk {
  model?: string;
  message?: { role: string; content?: string; thinking?: string; tool_calls?: OllamaToolCall[] };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

export interface OllamaModelOptions {
  baseUrl: string;
  numCtx: number;
  think: boolean;
  /** Called about every 30 s while a (slow, CPU) generation is running. */
  onProgress?: (msg: string) => void;
  fetchFn?: typeof fetch;
}

/**
 * Per-turn output cap. A tool-calling turn needs a few hundred tokens plus thinking; the cap stops a
 * runaway generation on CPU (a hit ends the run as "response truncated" instead of stalling for an hour).
 */
export const LOCAL_MAX_OUTPUT_TOKENS = 8192;

/** Raised instead of letting Ollama silently drop the start of the conversation (system prompt, error report). */
export class ContextWindowError extends Error {}

/** Conservative token estimate for code-heavy text (Qwen-style tokenizers average >3 chars/token on code). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

export function toOllamaTools(tools: BetaToolUnion[] | undefined) {
  return (tools ?? []).flatMap((t) =>
    "input_schema" in t
      ? [{ type: "function" as const, function: { name: t.name, description: t.description ?? "", parameters: t.input_schema } }]
      : [],
  );
}

export function toOllamaMessages(request: Pick<ModelRequest, "system" | "messages">): OllamaMessage[] {
  const out: OllamaMessage[] = [];
  const system = typeof request.system === "string" ? request.system : (request.system ?? []).map((b) => b.text).join("\n");
  if (system) out.push({ role: "system", content: system });

  const toolNames = new Map<string, string>(); // tool_use id → tool name, for tool_result messages
  for (const m of request.messages as BetaMessageParam[]) {
    if (typeof m.content === "string" || !Array.isArray(m.content)) {
      out.push({ role: m.role, content: String(m.content ?? "") });
      continue;
    }
    if (m.role === "assistant") {
      const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
      const toolCalls = m.content.flatMap((b) => {
        if (b.type !== "tool_use") return [];
        toolNames.set(b.id, b.name);
        return [{ function: { name: b.name, arguments: (b.input ?? {}) as Record<string, unknown> } }];
      });
      // Earlier turns' thinking is not replayed: Qwen-style chat templates drop it anyway.
      out.push({ role: "assistant", content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      continue;
    }
    // user (or mid-conversation system) message: text blocks and tool results, in order
    for (const b of m.content) {
      if (b.type === "text") out.push({ role: m.role === "system" ? "system" : "user", content: b.text });
      else if (b.type === "tool_result") {
        const body =
          typeof b.content === "string"
            ? b.content
            : (b.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
        out.push({ role: "tool", tool_name: toolNames.get(b.tool_use_id) ?? "unknown", content: b.is_error ? `Error: ${body}` : body });
      }
    }
  }
  return out;
}

export class OllamaModelClient implements ModelClient {
  private toolCallCounter = 0;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: OllamaModelOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async createMessage(request: ModelRequest): Promise<BetaMessage> {
    const messages = toOllamaMessages(request);
    const tools = toOllamaTools(request.tools);
    const numPredict = Math.min(request.max_tokens, LOCAL_MAX_OUTPUT_TOKENS);

    const promptTokens = estimateTokens(JSON.stringify(messages) + JSON.stringify(tools));
    if (promptTokens + numPredict > this.opts.numCtx) {
      throw new ContextWindowError(
        `conversation (~${promptTokens} tokens) plus output budget (${numPredict}) exceeds the Ollama context window ` +
          `(${this.opts.numCtx}); raise TRACEPILOT_OLLAMA_NUM_CTX or lower TRACEPILOT_MAX_TOOL_CALLS`,
      );
    }

    // Streaming: headers arrive immediately, so long CPU generations do not hit fetch's 5-minute header timeout.
    const res = await this.fetchFn(`${this.opts.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: request.model,
        messages,
        tools,
        stream: true,
        think: this.opts.think,
        options: { num_ctx: this.opts.numCtx, num_predict: numPredict },
        keep_alive: "30m",
      }),
    });
    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Ollama /api/chat failed (HTTP ${res.status}): ${parseError(detail)}`);
    }

    let content = "";
    let thinking = "";
    const toolCalls: OllamaToolCall[] = [];
    let final: OllamaChatChunk = {};
    let model = request.model;
    const started = Date.now();
    let lastProgress = started;
    let chunks = 0;

    for await (const chunk of readNdjson(res.body)) {
      if (chunk.error) throw new Error(`Ollama error: ${chunk.error}`);
      model = chunk.model ?? model;
      content += chunk.message?.content ?? "";
      thinking += chunk.message?.thinking ?? "";
      toolCalls.push(...(chunk.message?.tool_calls ?? []));
      chunks++;
      if (chunk.done) final = chunk;
      if (this.opts.onProgress && Date.now() - lastProgress > 30_000) {
        lastProgress = Date.now();
        this.opts.onProgress(`[Ollama] generating… ${Math.round((lastProgress - started) / 1000)}s, ~${chunks} tokens so far`);
      }
    }

    const blocks: BetaContentBlock[] = [];
    if (thinking.trim()) blocks.push({ type: "thinking", thinking, signature: "" } as BetaContentBlock);
    if (content.trim()) blocks.push({ type: "text", text: content, citations: null } as BetaContentBlock);
    for (const tc of toolCalls) {
      blocks.push({
        type: "tool_use",
        id: tc.id || `toolu_local_${++this.toolCallCounter}`,
        name: tc.function.name,
        input: parseArguments(tc.function.arguments),
      } as BetaContentBlock);
    }

    // Shaped like a Claude response so the graph handles both providers identically.
    return {
      id: `ollama_${Date.now()}`,
      type: "message",
      role: "assistant",
      model,
      content: blocks,
      stop_reason: final.done_reason === "length" ? "max_tokens" : toolCalls.length > 0 ? "tool_use" : "end_turn",
      stop_sequence: null,
      stop_details: null,
      usage: {
        input_tokens: final.prompt_eval_count ?? 0,
        output_tokens: final.eval_count ?? 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    } as unknown as BetaMessage;
  }
}

function parseArguments(args: Record<string, unknown> | string): unknown {
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args);
  } catch {
    return { _unparseable_arguments: args }; // fails the tool's input validation → error result back to the model
  }
}

function parseError(body: string): string {
  try {
    return (JSON.parse(body) as { error?: string }).error ?? body;
  } catch {
    return body;
  }
}

async function* readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<OllamaChatChunk> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(part, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield JSON.parse(line) as OllamaChatChunk;
    }
  }
  if (buffer.trim()) yield JSON.parse(buffer) as OllamaChatChunk;
}
