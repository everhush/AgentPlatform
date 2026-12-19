import { defineAgent } from "eve";
import { createOpenAI } from "@ai-sdk/openai";

export default defineAgent({
  model: createOpenAI({ baseURL: "http://127.0.0.1:18080/v1", apiKey: "ci-only" }).chat("ci-model"),
  modelContextWindowTokens: 8192,
  experimental: { workflow: { world: "@workflow/world-postgres" } },
});
