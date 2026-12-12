// Provider-owned platform identities added from the dashboard (spec §2.1–2.2, issue #3).
// - Credentials are checked with the platform's own API before anything is saved, and the
//   identity the platform reports (WhatsApp phone number id, Discord application id) becomes
//   the connection's identity. Wrong or expired credentials are refused.
// - Credentials are stored encrypted (same AES-256-GCM key as the vault) and never returned.
// - Rotate: new credentials for the same identity. Replace: a different identity becomes a new
//   connection and the old one is marked replaced. Revoke: stop using it. In every case the bot's
//   instructions, context, history and other connections stay as they are, and old
//   conversations are never moved to a replacement identity.
import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, schema } from "./db/client.js";
import { decrypt, encrypt } from "./vault.js";

const { connections } = schema;

export type ConnectionInput =
  | { platform: "whatsapp"; phoneNumberId: string; accessToken: string; appSecret?: string }
  | { platform: "discord"; botToken: string };

type StoredCredentials = { accessToken: string; appSecret: string } | { botToken: string };

type Verified = { ok: true; externalIdentity: string; displayName: string } | { ok: false; error: string };
type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const graphApi = () => `${process.env.WHATSAPP_API_URL || "https://graph.facebook.com"}/v25.0`;
const discordApi = () => process.env.DISCORD_API_URL || "https://discord.com/api/v10";

async function getJson(url: string, authorization: string): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, { headers: { authorization }, signal: controller.signal });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  } catch {
    return { status: 0, json: null };
  } finally {
    clearTimeout(timer);
  }
}

/** Asks the platform who these credentials belong to. Error messages never include a secret. */
export async function verifyWithPlatform(input: ConnectionInput): Promise<Verified> {
  if (input.platform === "whatsapp") {
    if (!/^\d{5,25}$/.test(input.phoneNumberId)) return { ok: false, error: "The phone number id is the numeric id from Meta's API Setup page" };
    const { status, json } = await getJson(`${graphApi()}/${input.phoneNumberId}?fields=display_phone_number,verified_name`, `Bearer ${input.accessToken}`);
    if (status === 0) return { ok: false, error: "Could not reach Meta's Graph API" };
    if (status === 401 || status === 403 || status === 400) return { ok: false, error: `Meta refused these credentials (HTTP ${status}): check the access token and phone number id` };
    if (status !== 200 || json?.id !== input.phoneNumberId) return { ok: false, error: `Meta did not confirm this phone number id (HTTP ${status})` };
    return { ok: true, externalIdentity: input.phoneNumberId, displayName: String(json.display_phone_number ?? input.phoneNumberId) };
  }
  const { status, json } = await getJson(`${discordApi()}/applications/@me`, `Bot ${input.botToken}`);
  if (status === 0) return { ok: false, error: "Could not reach Discord's API" };
  if (status === 401 || status === 403) return { ok: false, error: `Discord refused this bot token (HTTP ${status})` };
  if (status !== 200 || typeof json?.id !== "string") return { ok: false, error: `Discord did not confirm this bot (HTTP ${status})` };
  return { ok: true, externalIdentity: json.id, displayName: String(json.name ?? json.id) };
}

function credentialsOf(input: ConnectionInput, previous: StoredCredentials | null): Result<{ creds: StoredCredentials }> {
  if (input.platform === "discord") return { ok: true, creds: { botToken: input.botToken } };
  const appSecret = input.appSecret?.trim() || (previous && "appSecret" in previous ? previous.appSecret : "");
  if (!appSecret) return { ok: false, error: "The app secret is needed to check that webhooks really come from Meta" };
  return { ok: true, creds: { accessToken: input.accessToken, appSecret } };
}

function storedCredentials(ciphertext: string | null): StoredCredentials | null {
  return ciphertext ? (JSON.parse(decrypt(ciphertext)) as StoredCredentials) : null;
}

async function connectionOf(tenantId: string, botId: string, connectionId: string) {
  const [row] = await db()
    .select()
    .from(connections)
    .where(and(eq(connections.id, connectionId), eq(connections.tenantId, tenantId), eq(connections.botId, botId)));
  return row ?? null;
}

async function byIdentity(platform: string, externalIdentity: string) {
  const [row] = await db().select().from(connections).where(and(eq(connections.platform, platform), eq(connections.externalIdentity, externalIdentity)));
  return row ?? null;
}

/** Adds a platform identity to a bot after the platform confirms the credentials. */
export async function addConnection(tenantId: string, botId: string, input: ConnectionInput): Promise<Result<{ connectionId: string }>> {
  const verified = await verifyWithPlatform(input);
  if (!verified.ok) return verified;
  const existing = await byIdentity(input.platform, verified.externalIdentity);
  if (existing) {
    return {
      ok: false,
      error:
        existing.tenantId === tenantId && existing.botId === botId
          ? "This identity is already connected to this bot: rotate its credentials or reactivate it instead"
          : "This identity is already connected to another bot",
    };
  }
  const creds = credentialsOf(input, null);
  if (!creds.ok) return creds;
  const [row] = await db()
    .insert(connections)
    .values({
      tenantId,
      botId,
      platform: input.platform,
      adapterName: input.platform,
      externalIdentity: verified.externalIdentity,
      credentialRef: "dashboard (encrypted)",
      credentialsCiphertext: encrypt(JSON.stringify(creds.creds)),
      displayName: verified.displayName,
      webhookVerifyToken: input.platform === "whatsapp" ? randomBytes(18).toString("hex") : null,
      verifiedAt: new Date(),
    })
    .returning({ id: connections.id });
  return { ok: true, connectionId: row.id };
}

/** New credentials for the same identity (e.g. a rotated token). A different identity is refused. */
export async function rotateConnection(tenantId: string, botId: string, connectionId: string, input: ConnectionInput): Promise<Result> {
  const conn = await connectionOf(tenantId, botId, connectionId);
  if (!conn || conn.platform !== input.platform) return { ok: false, error: "Not found" };
  if (conn.status === "replaced") return { ok: false, error: "This identity was replaced; it can no longer be used" };
  const verified = await verifyWithPlatform(input);
  if (!verified.ok) return verified;
  if (verified.externalIdentity !== conn.externalIdentity) {
    return { ok: false, error: "These credentials belong to a different identity: use Replace to switch identities" };
  }
  const creds = credentialsOf(input, storedCredentials(conn.credentialsCiphertext));
  if (!creds.ok) return creds;
  await db()
    .update(connections)
    .set({
      credentialRef: "dashboard (encrypted)",
      credentialsCiphertext: encrypt(JSON.stringify(creds.creds)),
      displayName: verified.displayName,
      webhookVerifyToken: conn.webhookVerifyToken ?? (input.platform === "whatsapp" ? randomBytes(18).toString("hex") : null),
      verifiedAt: new Date(),
    })
    .where(eq(connections.id, conn.id));
  return { ok: true };
}

/**
 * Switches the bot to a different identity on the same platform. The new identity becomes a new
 * connection; the old one is marked replaced and stops being used. History stays with the bot,
 * old conversations stay with the old identity, and channels must be linked again.
 */
export async function replaceConnection(tenantId: string, botId: string, connectionId: string, input: ConnectionInput): Promise<Result<{ connectionId: string }>> {
  const conn = await connectionOf(tenantId, botId, connectionId);
  if (!conn || conn.platform !== input.platform) return { ok: false, error: "Not found" };
  if (conn.status === "replaced") return { ok: false, error: "This identity was already replaced" };
  const verified = await verifyWithPlatform(input);
  if (!verified.ok) return verified;
  if (verified.externalIdentity === conn.externalIdentity) return { ok: false, error: "That is the same identity: use Rotate to change its credentials" };
  const added = await addConnection(tenantId, botId, input);
  if (!added.ok) return added;
  await db().update(connections).set({ status: "replaced", replacedById: added.connectionId, credentialsCiphertext: null }).where(eq(connections.id, conn.id));
  return added;
}

/** Revokes the connection and deletes its stored credentials. History and the record stay. */
export async function removeCredentials(tenantId: string, botId: string, connectionId: string): Promise<boolean> {
  const rows = await db()
    .update(connections)
    .set({ status: "revoked", credentialsCiphertext: null })
    .where(and(eq(connections.id, connectionId), eq(connections.tenantId, tenantId), eq(connections.botId, botId)))
    .returning({ id: connections.id });
  return rows.length > 0;
}

// ---------- Runtime (server only) ----------

export interface WhatsAppRuntimeCredentials {
  connectionId: string;
  phoneNumberId: string;
  accessToken: string;
  appSecret: string;
  verifyToken: string | null;
  active: boolean;
}

/**
 * null: the number uses the deployment's environment credentials. A revoked or replaced number
 * comes back with active=false (and no credentials) so callers refuse it instead of falling back.
 */
function runtimeOf(row: typeof connections.$inferSelect): WhatsAppRuntimeCredentials | null {
  if (row.status !== "active") return { connectionId: row.id, phoneNumberId: row.externalIdentity, accessToken: "", appSecret: "", verifyToken: null, active: false };
  const creds = storedCredentials(row.credentialsCiphertext);
  if (!creds || !("accessToken" in creds)) return null;
  return { connectionId: row.id, phoneNumberId: row.externalIdentity, accessToken: creds.accessToken, appSecret: creds.appSecret, verifyToken: row.webhookVerifyToken, active: row.status === "active" };
}

/** Credentials stored for a WhatsApp number, or null if it uses the deployment's environment. */
export async function whatsappCredentialsByNumber(phoneNumberId: string): Promise<WhatsAppRuntimeCredentials | null> {
  const row = await byIdentity("whatsapp", phoneNumberId);
  return row ? runtimeOf(row) : null;
}

/** The connection a WhatsApp webhook URL points at (`/eve/v1/whatsapp?connection=<id>`). */
export async function whatsappCredentialsByConnection(connectionId: string): Promise<WhatsAppRuntimeCredentials | null> {
  if (!/^[0-9a-f-]{36}$/.test(connectionId)) return null;
  const [row] = await db().select().from(connections).where(and(eq(connections.id, connectionId), eq(connections.platform, "whatsapp")));
  return row ? runtimeOf(row) : null;
}
