import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";

export type ModelRequest = MessageCreateParamsBase;

/**
 * The single seam between the agent graph and the LLM. The real implementation calls Claude;
 * deterministic tests substitute a scripted model that returns canned BetaMessages.
 */
export interface ModelClient {
  createMessage(request: ModelRequest): Promise<BetaMessage>;
}

export class AnthropicModelClient implements ModelClient {
  // Reads ANTHROPIC_API_KEY (or an `ant auth login` profile). Retries 408/409/429/5xx with backoff.
  private readonly client = new Anthropic({ maxRetries: 4 });

  async createMessage(request: ModelRequest): Promise<BetaMessage> {
    // Streaming avoids HTTP timeouts on long adaptive-thinking turns; finalMessage() assembles the full response.
    return this.client.beta.messages.stream(request).finalMessage();
  }
}
