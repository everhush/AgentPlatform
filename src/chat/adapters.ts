import { createDiscordAdapter } from "@chat-adapter/discord";
import { createWhatsAppAdapter } from "@chat-adapter/whatsapp";
import type { Adapter } from "chat";
import type { Platform } from "./capabilities.ts";
import { lazyAdapter } from "./lazy.ts";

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
    if (!names.some((name) => env[name])) continue;
    const missing = names.filter((name) => !env[name]);
    if (missing.length > 0) {
      throw new Error(`${platform} is partly configured; missing ${missing.join(", ")}`);
    }
    platforms.push(platform);
  }
  return platforms;
}

// Undefined when the platform has no configuration. Credentials come from the environment
// (Kubernetes Secrets) and are passed explicitly.
export function createPlatformAdapter(platform: Platform, env: Env = process.env) {
  if (!enabledPlatforms(env).includes(platform)) return undefined;
  if (platform === "discord") {
    return createDiscordAdapter({
      botToken: env.DISCORD_BOT_TOKEN,
      publicKey: env.DISCORD_PUBLIC_KEY,
      applicationId: env.DISCORD_APPLICATION_ID,
      ...(env.DISCORD_MENTION_ROLE_IDS
        ? { mentionRoleIds: env.DISCORD_MENTION_ROLE_IDS.split(",").map((id) => id.trim()) }
        : {}),
    });
  }
  return createWhatsAppAdapter({
    accessToken: env.WHATSAPP_ACCESS_TOKEN,
    appSecret: env.WHATSAPP_APP_SECRET,
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
    verifyToken: env.WHATSAPP_VERIFY_TOKEN,
  });
}

// Both platforms are always declared, so the webhook routes /eve/v1/discord and /eve/v1/whatsapp
// exist whatever the build environment holds. A platform without configuration answers 404.
export function createAdapters(env?: Env): Record<Platform, Adapter> {
  const lookup = () => env ?? process.env;
  return {
    discord: lazyAdapter("discord", () => createPlatformAdapter("discord", lookup())),
    whatsapp: lazyAdapter("whatsapp", () => createPlatformAdapter("whatsapp", lookup())),
  };
}
