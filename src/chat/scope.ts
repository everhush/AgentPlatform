import { isPlatform, type Platform } from "./capabilities.ts";

// The trusted identity of the connection an event arrived on. It comes from the registered adapter
// (by name) and server-side configuration, never from message text or model output.
export interface ConnectionScope {
  readonly platform: Platform;
  readonly tenantId: string;
  readonly botId: string;
}

// Distinct per platform, tenant, bot and platform message id, so the same platform message id seen
// by two bots (or two tenants) can never be treated as one delivery.
export function idempotencyKey(scope: ConnectionScope, messageId: string): string {
  return [scope.platform, scope.tenantId, scope.botId, messageId].join(":");
}

type Env = Readonly<Record<string, string | undefined>>;

// Interim, single-connection scope from deployment configuration. The connection registry
// supplies this per connection.
export function scopeFromEnvironment(adapterName: string, env: Env = process.env): ConnectionScope {
  if (!isPlatform(adapterName)) throw new Error(`Adapter ${adapterName} is not a known platform`);
  const { CHATBOT_TENANT_ID: tenantId, CHATBOT_BOT_ID: botId } = env;
  if (!tenantId || !botId) throw new Error("CHATBOT_TENANT_ID and CHATBOT_BOT_ID are required");
  return { platform: adapterName, tenantId, botId };
}
