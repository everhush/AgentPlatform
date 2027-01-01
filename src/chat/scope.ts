import { createHash } from "node:crypto";
import { isPlatform, type Platform } from "./capabilities.ts";

// Identity of the connection an event arrived on: from the adapter name and server configuration,
// never from message text or model output.
export interface ConnectionScope {
  readonly platform: Platform;
  readonly tenantId: string;
  readonly botId: string;
}

// EVE accepts delivery idempotency keys of 1 to 256 characters.
export const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

// Per platform, tenant, bot and message id, so two bots never share a delivery. Parts are
// percent-encoded so a ":" in a value cannot shift a boundary. Over EVE's limit, the key becomes a
// SHA-256 of the encoded key, which stays deterministic.
export function idempotencyKey(scope: ConnectionScope, messageId: string): string {
  const key = [scope.platform, scope.tenantId, scope.botId, messageId]
    .map((part) => encodeURIComponent(part))
    .join(":");
  if (key.length <= MAX_IDEMPOTENCY_KEY_LENGTH) return key;
  return `sha256:${createHash("sha256").update(key).digest("hex")}`;
}

type Env = Readonly<Record<string, string | undefined>>;

// Interim single-connection scope; the connection registry replaces it. A missing variable is
// logged by name only, so the failure shows in the logs and not just in the error.
export function scopeFromEnvironment(
  adapterName: string,
  env: Env = process.env,
  log: (message: string) => void = (message) => console.error(message),
): ConnectionScope {
  if (!isPlatform(adapterName)) throw new Error(`Adapter ${adapterName} is not a known platform`);
  const { CHATBOT_TENANT_ID: tenantId, CHATBOT_BOT_ID: botId } = env;
  if (!tenantId || !botId) {
    const missing = [
      ...(tenantId ? [] : ["CHATBOT_TENANT_ID"]),
      ...(botId ? [] : ["CHATBOT_BOT_ID"]),
    ];
    log(`Chat event dropped: missing configuration ${missing.join(", ")}`);
    throw new Error("CHATBOT_TENANT_ID and CHATBOT_BOT_ID are required");
  }
  return { platform: adapterName, tenantId, botId };
}
