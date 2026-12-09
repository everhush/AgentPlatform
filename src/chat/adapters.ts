import { createDiscordAdapter } from "@chat-adapter/discord";
import { createWhatsAppAdapter } from "@chat-adapter/whatsapp";
import type { Adapter } from "chat";
import type { Platform } from "./capabilities.ts";

type Env = Readonly<Record<string, string | undefined>>;

const required: Record<Platform, readonly string[]> = {
  discord: ["DISCORD_BOT_TOKEN", "DISCORD_PUBLIC_KEY", "DISCORD_APPLICATION_ID"],
  whatsapp: [
    "WHATSAPP_ACCESS_TOKEN",
    "WHATSAPP_APP_SECRET",
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_VERIFY_TOKEN",
  ],
};

// A platform is enabled when any of its variables is set; then all of them must be set. Only
// variable names appear in errors, never values.
export function enabledPlatforms(env: Env = process.env): Platform[] {
  const platforms: Platform[] = [];
  for (const platform of Object.keys(required) as Platform[]) {
    const names = required[platform];
    const present = names.filter((name) => env[name]);
    if (present.length === 0) continue;
    const missing = names.filter((name) => !env[name]);
    if (missing.length > 0) {
      throw new Error(`${platform} is partly configured; missing ${missing.join(", ")}`);
    }
    platforms.push(platform);
  }
  return platforms;
}

// One adapter instance per platform connection. Adapter names equal platform names, so webhooks
// are served at /eve/v1/discord and /eve/v1/whatsapp. Credentials come from the environment
// (Kubernetes Secrets) and are passed explicitly. Per-connection instances for several bots on one platform
// are not supported yet; see docs/research-notes.md.
export function createAdapters(env: Env = process.env): Record<string, Adapter> {
  const adapters: Record<string, Adapter> = {};
  for (const platform of enabledPlatforms(env)) {
    adapters[platform] =
      platform === "discord"
        ? createDiscordAdapter({
            botToken: env.DISCORD_BOT_TOKEN,
            publicKey: env.DISCORD_PUBLIC_KEY,
            applicationId: env.DISCORD_APPLICATION_ID,
            ...(env.DISCORD_MENTION_ROLE_IDS
              ? { mentionRoleIds: env.DISCORD_MENTION_ROLE_IDS.split(",").map((id) => id.trim()) }
              : {}),
          })
        : createWhatsAppAdapter({
            accessToken: env.WHATSAPP_ACCESS_TOKEN,
            appSecret: env.WHATSAPP_APP_SECRET,
            phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
            verifyToken: env.WHATSAPP_VERIFY_TOKEN,
          });
  }
  if (Object.keys(adapters).length === 0) {
    throw new Error("No messaging platform is configured");
  }
  return adapters;
}
