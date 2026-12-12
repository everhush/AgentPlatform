// The AI model client: any OpenAI-compatible endpoint. By default CHATBOT_AI_CONFIG; a bot with its
// own validated provider (agent/lib/ai-provider.ts) uses that instead, with no fallback.
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { aiConfig, type AiConfig } from "./config.js";

export function configuredModel(cfg: AiConfig = aiConfig()) {
  const provider = createOpenAICompatible({ name: "chatbot", baseURL: cfg.base_url, ...(cfg.api_key ? { apiKey: cfg.api_key } : {}) });
  return provider.chatModel(cfg.model ?? "default");
}
