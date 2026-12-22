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
  // emulated: the deployment's WhatsApp emulator (WHATSAPP_EMULATOR_URL) instead of Meta, for demos.
  | { platform: "whatsapp"; phoneNumberId: string; accessToken: string; appSecret?: string; emulated?: boolean }
  | { platform: "discord"; botToken: string };

type StoredCredentials = { accessToken: string; appSecret: string; emulated?: boolean } | { botToken: string; publicKey?: string };

// publicKey: the Discord app's interactions key, as Discord reports it.
type Verified = { ok: true; externalIdentity: string; displayName: string; publicKey?: string } | { ok: false; error: string };
type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const GRAPH_VERSION = "v25.0";
/**
 * The Graph API a WhatsApp connection talks to: Meta's, or the deployment's emulator. The
 * emulator's address is the deployment's setting, never a tenant-supplied URL, and live and
 * emulated credentials are never mixed: a connection is one or the other.
 */
export function graphApiFor(emulated: boolean | undefined): string | null {
  if (emulated) return process.env.WHATSAPP_EMULATOR_URL ? `${process.env.WHATSAPP_EMULATOR_URL.replace(/\/$/, "")}/graph/${GRAPH_VERSION}` : null;
  return `${process.env.WHATSAPP_API_URL || "https://graph.facebook.com"}/${GRAPH_VERSION}`;
}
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
    const graph = graphApiFor(input.emulated);
    if (!graph) return { ok: false, error: "This deployment has no WhatsApp emulator (WHATSAPP_EMULATOR_URL is not set)" };
    const who = input.emulated ? "The WhatsApp emulator" : "Meta";
    const { status, json } = await getJson(`${graph}/${input.phoneNumberId}?fields=display_phone_number,verified_name`, `Bearer ${input.accessToken}`);
    if (status === 0) return { ok: false, error: `Could not reach ${input.emulated ? "the WhatsApp emulator" : "Meta's Graph API"}` };
    if (status === 401 || status === 403 || status === 400) return { ok: false, error: `${who} refused these credentials (HTTP ${status}): check the access token and phone number id` };
    if (status !== 200 || json?.id !== input.phoneNumberId) return { ok: false, error: `${who} did not confirm this phone number id (HTTP ${status})` };
    const shown = String(json.display_phone_number ?? input.phoneNumberId);
    return { ok: true, externalIdentity: input.phoneNumberId, displayName: input.emulated ? `${String(json.verified_name ?? shown)} (emulated)` : shown };
  }
  const { status, json } = await getJson(`${discordApi()}/applications/@me`, `Bot ${input.botToken}`);
  if (status === 0) return { ok: false, error: "Could not reach Discord's API" };
  if (status === 401 || status === 403) return { ok: false, error: `Discord refused this bot token (HTTP ${status})` };
  if (status !== 200 || typeof json?.id !== "string") return { ok: false, error: `Discord did not confirm this bot (HTTP ${status})` };
  const publicKey = typeof json.verify_key === "string" ? json.verify_key : undefined;
  return { ok: true, externalIdentity: json.id, displayName: String(json.name ?? json.id), publicKey };
}

function credentialsOf(input: ConnectionInput, previous: StoredCredentials | null, publicKey?: string): Result<{ creds: StoredCredentials }> {
  if (input.platform === "discord") return { ok: true, creds: { botToken: input.botToken, ...(publicKey ? { publicKey } : {}) } };
  // An empty app secret keeps the stored one, but never across live and emulated credentials.
  const sameService = previous && "appSecret" in previous && Boolean(previous.emulated) === Boolean(input.emulated);
  const appSecret = input.appSecret?.trim() || (sameService ? previous.appSecret : "");
  if (!appSecret) return { ok: false, error: "The app secret is needed to check that webhooks really come from Meta" };
  return { ok: true, creds: { accessToken: input.accessToken, appSecret, ...(input.emulated ? { emulated: true } : {}) } };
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
  const creds = credentialsOf(input, null, verified.publicKey);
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
  const creds = credentialsOf(input, storedCredentials(conn.credentialsCiphertext), verified.publicKey);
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
// Only credentials a tenant stored for a connection are ever used. A connection without them,
// or one that was revoked or replaced, comes back with active=false so callers refuse it; there
// is no deployment-wide credential to fall back to.

export interface WhatsAppRuntimeCredentials {
  connectionId: string;
  phoneNumberId: string;
  accessToken: string;
  appSecret: string;
  verifyToken: string | null;
  /** Meta's Graph API, or the emulator's for an emulated connection. */
  graphApiUrl: string;
  active: boolean;
}

function whatsappRuntime(row: typeof connections.$inferSelect): WhatsAppRuntimeCredentials {
  const creds = row.status === "active" ? storedCredentials(row.credentialsCiphertext) : null;
  const graphApiUrl = creds && "accessToken" in creds ? graphApiFor(creds.emulated) : null;
  if (!creds || !("accessToken" in creds) || !graphApiUrl) {
    return { connectionId: row.id, phoneNumberId: row.externalIdentity, accessToken: "", appSecret: "", verifyToken: null, graphApiUrl: "", active: false };
  }
  return { connectionId: row.id, phoneNumberId: row.externalIdentity, accessToken: creds.accessToken, appSecret: creds.appSecret, verifyToken: row.webhookVerifyToken, graphApiUrl, active: true };
}

/** Credentials stored for a WhatsApp number (null: no connection has this number). */
export async function whatsappCredentialsByNumber(phoneNumberId: string): Promise<WhatsAppRuntimeCredentials | null> {
  const row = await byIdentity("whatsapp", phoneNumberId);
  return row ? whatsappRuntime(row) : null;
}

/** The connection a WhatsApp webhook URL points at (`/eve/v1/whatsapp?connection=<id>`). */
export async function whatsappCredentialsByConnection(connectionId: string): Promise<WhatsAppRuntimeCredentials | null> {
  if (!/^[0-9a-f-]{36}$/.test(connectionId)) return null;
  const [row] = await db().select().from(connections).where(and(eq(connections.id, connectionId), eq(connections.platform, "whatsapp")));
  return row ? whatsappRuntime(row) : null;
}

export interface DiscordRuntimeCredentials {
  connectionId: string;
  applicationId: string;
  displayName: string | null;
  botToken: string;
  publicKey: string | undefined;
  active: boolean;
}

function discordRuntime(row: typeof connections.$inferSelect): DiscordRuntimeCredentials {
  const creds = row.status === "active" ? storedCredentials(row.credentialsCiphertext) : null;
  const ok = Boolean(creds && "botToken" in creds);
  return {
    connectionId: row.id,
    applicationId: row.externalIdentity,
    displayName: row.displayName,
    botToken: ok && creds && "botToken" in creds ? creds.botToken : "",
    publicKey: ok && creds && "botToken" in creds ? creds.publicKey : undefined,
    active: ok,
  };
}

/** Credentials stored for a Discord application (null: no connection has this app). */
export async function discordCredentialsByApp(applicationId: string): Promise<DiscordRuntimeCredentials | null> {
  const row = await byIdentity("discord", applicationId);
  return row ? discordRuntime(row) : null;
}

/** The connection a forwarded Discord event names (`/eve/v1/discord?connection=<id>`). */
export async function discordCredentialsByConnection(connectionId: string): Promise<DiscordRuntimeCredentials | null> {
  if (!/^[0-9a-f-]{36}$/.test(connectionId)) return null;
  const [row] = await db().select().from(connections).where(and(eq(connections.id, connectionId), eq(connections.platform, "discord")));
  return row ? discordRuntime(row) : null;
}

/** Every Discord app the gateway process should be connected to right now. */
export async function activeDiscordApps(): Promise<DiscordRuntimeCredentials[]> {
  const rows = await db().select().from(connections).where(and(eq(connections.platform, "discord"), eq(connections.status, "active")));
  return rows.map(discordRuntime).filter((c) => c.active);
}
