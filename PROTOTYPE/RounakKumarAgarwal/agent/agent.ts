// The agent definition. Tools are the files in agent/tools/, instructions in agent/instructions/.
import { defineAgent, defineDynamic } from "eve";
import { storedAiProvider, toAiConfig } from "./lib/ai-provider.js";
import { modelContextWindow } from "./lib/config.js";
import { configuredModel } from "./lib/model.js";
import { maybeScope } from "./lib/turn-auth.js";

export default defineAgent({
  // Chosen per model call: the bot's own validated AI provider if it has one, otherwise
  // CHATBOT_AI_CONFIG. Models outside eve's catalog need the context size stated.
  model: defineDynamic(async (ctx) => {
    const scope = maybeScope(ctx.session.auth.current);
    // Read once per turn. Only the encrypted key is cached; it is decrypted here, server-side.
    const stored = scope
      ? await ctx.memo(["ai-provider", scope.botId, ctx.turn?.id ?? null], () => storedAiProvider(scope.tenantId, scope.botId))
      : null;
    return { model: configuredModel(stored ? toAiConfig(stored) : undefined), modelContextWindowTokens: modelContextWindow() };
  }),
  // No shell, file or web tools: only our own tools.
  defaultTools: false,
  // eve stores its sessions in the same PostgreSQL as our data.
  experimental: { workflow: { world: "@workflow/world-postgres" } },
});
