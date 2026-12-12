// Per-bot AI provider (spec §7.3): a bot may use its own OpenAI-compatible endpoint, model and
// API key instead of the deployment-wide CHATBOT_AI_CONFIG.
// - Saving validates the endpoint with a real request first; an invalid override is never activated.
// - The API key is stored encrypted (same AES-256-GCM key as the vault) and never returned.
// - A saved override always wins for its bot. If it fails at runtime, the turn fails and the
//   failure is reported: there is no silent fallback to the shared provider.
// - Removing the override restores the shared configuration.
import { and, eq } from "drizzle-orm";
import { db, schema } from "./db/client.js";
import type { AiConfig } from "./config.js";
import { decrypt, encrypt } from "./vault.js";

const { botAiProviders } = schema;

export interface AiProviderInput {
  baseUrl: string;
  model?: string | null;
  /** undefined: keep the saved key; null: remove it; string: set or rotate it. */
  apiKey?: string | null;
}

/** What the dashboard may see: never the key itself. */
export interface AiProviderView {
  baseUrl: string;
  model: string | null;
  hasApiKey: boolean;
  validatedAt: string;
}

const VALIDATE_TIMEOUT_MS = 15_000;

function cleanBaseUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null; // credentials belong in the key field, not the URL
    return u.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Sends one tiny chat completion to the endpoint, exactly as the agent would call it
 * (POST {base}/chat/completions with the model and key). Error messages never include the key.
 */
export async function validateAiProvider(cfg: AiConfig): Promise<{ ok: true } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VALIDATE_TIMEOUT_MS);
  try {
    const res = await fetch(`${cfg.base_url}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json", ...(cfg.api_key ? { authorization: `Bearer ${cfg.api_key}` } : {}) },
      body: JSON.stringify({ model: cfg.model ?? "default", messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 5, stream: false }),
    });
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? " (check the API key)" : res.status === 404 ? " (check the base URL and model)" : "";
      return { ok: false, error: `The endpoint answered HTTP ${res.status}${hint}` };
    }
    const json = (await res.json().catch(() => null)) as { choices?: unknown[] } | null;
    if (!json || !Array.isArray(json.choices) || json.choices.length === 0) {
      return { ok: false, error: "The endpoint did not return an OpenAI-compatible chat completion" };
    }
    return { ok: true };
  } catch (e) {
    const aborted = (e as Error).name === "AbortError";
    return { ok: false, error: aborted ? "The endpoint did not answer within 15 seconds" : "Could not reach the endpoint" };
  } finally {
    clearTimeout(timer);
  }
}

async function row(tenantId: string, botId: string) {
  const [r] = await db()
    .select()
    .from(botAiProviders)
    .where(and(eq(botAiProviders.tenantId, tenantId), eq(botAiProviders.botId, botId)));
  return r ?? null;
}

export async function getAiProvider(tenantId: string, botId: string): Promise<AiProviderView | null> {
  const r = await row(tenantId, botId);
  return r ? { baseUrl: r.baseUrl, model: r.model, hasApiKey: !!r.apiKeyCiphertext, validatedAt: r.validatedAt.toISOString() } : null;
}

/** Validates, then saves (create, edit or key rotation). Nothing changes if validation fails. */
export async function saveAiProvider(tenantId: string, botId: string, input: AiProviderInput): Promise<{ ok: true; provider: AiProviderView } | { ok: false; error: string }> {
  const baseUrl = cleanBaseUrl(input.baseUrl);
  if (!baseUrl) return { ok: false, error: "Base URL must be an http(s) URL without credentials in it" };
  const model = input.model?.trim() || null;
  const existing = await row(tenantId, botId);
  // A saved key is only ever sent to the host it was entered for: moving to another host needs it again.
  if (input.apiKey === undefined && existing?.apiKeyCiphertext && new URL(existing.baseUrl).origin !== new URL(baseUrl).origin) {
    return { ok: false, error: "Enter the API key again when changing the endpoint's host" };
  }
  const keyCiphertext =
    input.apiKey === undefined ? (existing?.apiKeyCiphertext ?? null) : input.apiKey === null || input.apiKey.trim() === "" ? null : encrypt(input.apiKey.trim());

  const check = await validateAiProvider({ base_url: baseUrl, ...(model ? { model } : {}), ...(keyCiphertext ? { api_key: decrypt(keyCiphertext) } : {}) });
  if (!check.ok) return check;

  const values = { baseUrl, model, apiKeyCiphertext: keyCiphertext, validatedAt: new Date(), updatedAt: new Date() };
  if (existing) await db().update(botAiProviders).set(values).where(eq(botAiProviders.id, existing.id));
  else await db().insert(botAiProviders).values({ tenantId, botId, ...values });
  return { ok: true, provider: (await getAiProvider(tenantId, botId))! };
}

/** Removes the override; the bot goes back to CHATBOT_AI_CONFIG. */
export async function removeAiProvider(tenantId: string, botId: string): Promise<boolean> {
  const deleted = await db()
    .delete(botAiProviders)
    .where(and(eq(botAiProviders.tenantId, tenantId), eq(botAiProviders.botId, botId)))
    .returning({ id: botAiProviders.id });
  return deleted.length > 0;
}

/** Non-secret pointer for the runtime; safe to cache in eve's memo (the key stays encrypted). */
export interface StoredAiProvider {
  baseUrl: string;
  model: string | null;
  apiKeyCiphertext: string | null;
}

export async function storedAiProvider(tenantId: string, botId: string): Promise<StoredAiProvider | null> {
  const r = await row(tenantId, botId);
  return r ? { baseUrl: r.baseUrl, model: r.model, apiKeyCiphertext: r.apiKeyCiphertext } : null;
}

/** Server-side only: the config the agent's model client uses for this bot. */
export function toAiConfig(stored: StoredAiProvider): AiConfig {
  return {
    base_url: stored.baseUrl,
    ...(stored.model ? { model: stored.model } : {}),
    ...(stored.apiKeyCiphertext ? { api_key: decrypt(stored.apiKeyCiphertext) } : {}),
  };
}
