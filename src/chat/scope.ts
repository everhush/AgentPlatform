import { createHash } from "node:crypto";
import { isPlatform, type Platform } from "./capabilities.ts";

// The trusted identity of the connection an event arrived on. It comes from the registered adapter
// (by name) and server-side configuration, never from message text or model output.
export interface ConnectionScope {
  readonly platform: Platform;
  readonly tenantId: string;
  readonly botId: string;
}

// EVE accepts delivery idempotency keys of 1 to 256 characters.
export const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

// Distinct per platform, tenant, bot and platform message id, so the same platform message id seen
// by two bots (or two tenants) can never be treated as one delivery. Each part is percent-encoded
// before joining, so a ":" inside a value cannot shift a boundary. A key that would exceed EVE's
// limit is replaced by a SHA-256 of the encoded key, which keeps it deterministic.
export function idempotencyKey(scope: ConnectionScope, messageId: string): string {
  const key = [scope.platform, scope.tenantId, scope.botId, messageId]
    .map((part) => encodeURIComponent(part))
    .join(":");
  if (key.length <= MAX_IDEMPOTENCY_KEY_LENGTH) return key;
  return `sha256:${createHash("sha256").update(key).digest("hex")}`;
}

type Env = Readonly<Record<string, string | undefined>>;

// Interim, single-connection scope from deployment configuration. The connection registry
// supplies this per connection. A missing variable is logged by name (never by value) so the
// failure is visible in the logs, not only in the thrown error.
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
