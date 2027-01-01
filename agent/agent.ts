import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";
import { parseAiConfig } from "../src/config/ai.ts";

// Resolved at call time so building the image needs no credentials. A missing or invalid
// CHATBOT_AI_CONFIG fails the turn; there is no fallback provider.
export default defineAgent({
  model: defineDynamic(() => {
    const config = parseAiConfig(process.env.CHATBOT_AI_CONFIG);
    const provider = createOpenAICompatible({
      name: "chatbot",
      baseURL: config.base_url,
      ...(config.api_key ? { apiKey: config.api_key } : {}),
    });
    return { model: provider(config.model ?? "default") };
  }),
  defaultTools: false,
  experimental: { workflow: { world: "@workflow/world-postgres" } },
  build: { externalDependencies: ["@workflow/world-postgres"] },
});
