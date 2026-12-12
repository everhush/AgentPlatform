// `npm run test:connections`: provider-owned platform identities (spec §2.1–2.2, issue #3), against
// PostgreSQL and stand-ins for Meta's Graph API and Discord's API (the mock in
// tests/browser/mock-llm.mjs, port 4010). Checks that:
//   - credentials are verified with the platform before saving, stored encrypted, never returned
//   - one identity belongs to one bot; another tenant can't claim, rotate, replace or remove it
//   - each WhatsApp number sends with its own token, also concurrently, and inbound messages and
//     webhooks only reach that number's bot (signature, verify token, payload number)
//   - rotate keeps the identity, replace switches it without moving history or old conversations,
//     revoke stops sending and receiving, and a replaced identity can't come back
import { createHmac } from "node:crypto";
import { createWhatsAppAdapter } from "@chat-adapter/whatsapp";
import { eq } from "drizzle-orm";
import * as cc from "../agent/lib/connection-credentials.js";
import * as dash from "../agent/lib/dashboard.js";
import { db, getPool, schema } from "../agent/lib/db/client.js";
import { recordMessage, scopeForAdapter, searchConversation, upsertConversation } from "../agent/lib/repo.js";
import { serveManyNumbers } from "../agent/lib/whatsapp-numbers.js";

const MOCK = "http://localhost:4010";
process.env.WHATSAPP_API_URL = `${MOCK}/wa`;
process.env.DISCORD_API_URL = `${MOCK}/discord/api`;
const run = Date.now().toString(36);
const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => checks.push([name, ok]);
const sent = async () => (await (await fetch(`${MOCK}/__sent`)).json()) as { number: string; auth: string }[];
const lastSent = async () => (await sent()).at(-1);

// Clear leftovers of an earlier run (identities are unique per platform).
for (const id of ["1110001", "2220002", "3330003", "900001", "900002"]) {
  const [row] = await db().select().from(schema.connections).where(eq(schema.connections.externalIdentity, id));
  if (row) await cleanupTenant(row.tenantId);
}

const t1 = await dash.createTenant(`Connections A ${run}`, `conn-a-${run}@example.test`);
const t2 = await dash.createTenant(`Connections B ${run}`, `conn-b-${run}@example.test`);
const botA = await dash.createBot(t1.id, { name: "Bot A" });
const botB = await dash.createBot(t2.id, { name: "Bot B" });

// ---------- Verification before saving ----------
const wrongToken = await cc.addConnection(t1.id, botA.id, { platform: "whatsapp", phoneNumberId: "1110001", accessToken: "not-a-real-token", appSecret: "secret-a" });
const otherNumbersToken = await cc.addConnection(t1.id, botA.id, { platform: "whatsapp", phoneNumberId: "1110001", accessToken: "wa-token-b", appSecret: "secret-a" });
const badDiscord = await cc.addConnection(t1.id, botA.id, { platform: "discord", botToken: "discord-token-wrong-0123456789" });
check("WhatsApp: a wrong access token is refused", !wrongToken.ok);
check("WhatsApp: a token for a different number is refused", !otherNumbersToken.ok);
check("Discord: a wrong bot token is refused", !badDiscord.ok);
check("nothing is saved after refused credentials", (await dash.listConnections(t1.id, botA.id)).length === 0);

const addA = await cc.addConnection(t1.id, botA.id, { platform: "whatsapp", phoneNumberId: "1110001", accessToken: "wa-token-a", appSecret: "secret-a" });
const addB = await cc.addConnection(t2.id, botB.id, { platform: "whatsapp", phoneNumberId: "2220002", accessToken: "wa-token-b", appSecret: "secret-b" });
const addDiscord = await cc.addConnection(t1.id, botA.id, { platform: "discord", botToken: "discord-token-one-0123456789" });
const listA = await dash.listConnections(t1.id, botA.id);
const rowA = listA.find((c) => c.externalIdentity === "1110001");
const [storedA] = await db().select().from(schema.connections).where(eq(schema.connections.externalIdentity, "1110001"));
check("verified WhatsApp number saved with the identity Meta reported", addA.ok && rowA?.displayName === "+1 555 0001" && !!rowA.verifiedAt);
check("verified Discord bot saved with its application id", addDiscord.ok && listA.some((c) => c.externalIdentity === "900001" && c.displayName === "Test Bot One"));
check("credentials stored encrypted and never listed", !!storedA?.credentialsCiphertext && !storedA.credentialsCiphertext.includes("wa-token-a") && !JSON.stringify(listA).includes("wa-token-a") && !JSON.stringify(listA).includes("secret-a"));
check("an identity can't be connected to a second bot", !(await cc.addConnection(t2.id, botB.id, { platform: "whatsapp", phoneNumberId: "1110001", accessToken: "wa-token-a", appSecret: "x" })).ok);
const connA = addA.ok ? addA.connectionId : "";
const connB = addB.ok ? addB.connectionId : "";

// ---------- Runtime: each number sends with its own credentials ----------
const adapter = serveManyNumbers(
  createWhatsAppAdapter({ accessToken: "env-token", appSecret: "env-secret", phoneNumberId: "9990009", verifyToken: "env-verify", apiUrl: `${MOCK}/wa`, userName: "Test" }),
  "9990009",
);
await adapter.postMessage("whatsapp:1110001:15550001", "hello from A");
const sentA = await lastSent();
await adapter.postMessage("whatsapp:2220002:15550002", "hello from B");
const sentB = await lastSent();
check("number A sends with A's own token", sentA?.number === "1110001" && sentA.auth === "Bearer wa-token-a");
check("number B sends with B's own token", sentB?.number === "2220002" && sentB.auth === "Bearer wa-token-b");
const before = (await sent()).length;
await Promise.all([adapter.postMessage("whatsapp:1110001:15550001", "a1"), adapter.postMessage("whatsapp:2220002:15550002", "b1"), adapter.postMessage("whatsapp:1110001:15550001", "a2")]);
const burst = (await sent()).slice(before);
check("concurrent sends never mix credentials", burst.length === 3 && burst.every((s) => (s.number === "1110001" ? s.auth === "Bearer wa-token-a" : s.auth === "Bearer wa-token-b")));

// ---------- Inbound: conversations and webhooks reach only their own bot ----------
const scopeA = await scopeForAdapter("whatsapp", "whatsapp:1110001:15550001");
const scopeB = await scopeForAdapter("whatsapp", "whatsapp:2220002:15550002");
check("a message to number A belongs to bot A only", scopeA?.botId === botA.id && scopeA.tenantId === t1.id);
check("a message to number B belongs to bot B only", scopeB?.botId === botB.id && scopeB.tenantId === t2.id);

const payload = (number: string) =>
  JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "waba", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "x", phone_number_id: number }, contacts: [{ wa_id: "15550001", profile: { name: "Tester" } }], messages: [{ from: "15550001", id: `wamid.in.${run}`, timestamp: "1", type: "text", text: { body: "hi" } }] } }] }] });
const sign = (body: string, secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const post = (connectionId: string, body: string, secret: string) =>
  adapter.handleWebhook(new Request(`http://local/eve/v1/whatsapp?connection=${connectionId}`, { method: "POST", body, headers: { "x-hub-signature-256": sign(body, secret), "content-type": "application/json" } }));
const verify = (connectionId: string, token: string) =>
  adapter.handleWebhook(new Request(`http://local/eve/v1/whatsapp?connection=${connectionId}&hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=ch-${run}`));
check("webhook signed with the number's own app secret is accepted", (await post(connA, payload("1110001"), "secret-a")).status === 200);
check("webhook signed with another app secret is rejected", (await post(connA, payload("1110001"), "secret-b")).status === 401);
check("a provider can't post messages for another provider's number", (await post(connB, payload("1110001"), "secret-b")).status === 403);
const goodVerify = await verify(connA, storedA?.webhookVerifyToken ?? "");
check("Meta's setup challenge passes with the connection's verify token", goodVerify.status === 200 && (await goodVerify.text()) === `ch-${run}`);
check("Meta's setup challenge fails with another token", (await verify(connA, "env-verify")).status === 403);
check("a channel on another bot's number can't be linked", !(await dash.addDestination(t1.id, botA.id, { externalId: "whatsapp:2220002:15559999", role: "provider" })).ok);

// ---------- Other tenants ----------
check("another tenant can't rotate this connection", !(await cc.rotateConnection(t2.id, botB.id, connA, { platform: "whatsapp", phoneNumberId: "1110001", accessToken: "wa-token-a2" })).ok);
check("another tenant can't replace this connection", !(await cc.replaceConnection(t2.id, botB.id, connA, { platform: "whatsapp", phoneNumberId: "3330003", accessToken: "wa-token-c", appSecret: "secret-c" })).ok);
check("another tenant can't remove this connection's credentials", !(await cc.removeCredentials(t2.id, botB.id, connA)));

// ---------- Rotate: same identity, new credentials ----------
const rotated = await cc.rotateConnection(t1.id, botA.id, connA, { platform: "whatsapp", phoneNumberId: "1110001", accessToken: "wa-token-a2" });
await adapter.postMessage("whatsapp:1110001:15550001", "after rotation");
check("rotation (keeping the app secret) takes effect on the next send", rotated.ok && (await lastSent())?.auth === "Bearer wa-token-a2");
check("rotation keeps the webhook working with the kept app secret", (await post(connA, payload("1110001"), "secret-a")).status === 200);
check("rotating to another number's token is refused", !(await cc.rotateConnection(t1.id, botA.id, connA, { platform: "whatsapp", phoneNumberId: "1110001", accessToken: "wa-token-b" })).ok);

// ---------- Replace: different identity, history kept, nothing rebound ----------
const oldConv = await upsertConversation({ tenantId: t1.id, botId: botA.id, connectionId: connA }, "whatsapp", "whatsapp:1110001:15550001", "dm");
await recordMessage({ scope: { tenantId: t1.id, botId: botA.id, conversationId: oldConv.id }, role: "user", text: `old number history ${run}` });
const replaced = await cc.replaceConnection(t1.id, botA.id, connA, { platform: "whatsapp", phoneNumberId: "3330003", accessToken: "wa-token-c", appSecret: "secret-c" });
const [oldRow] = await db().select().from(schema.connections).where(eq(schema.connections.id, connA));
const botAfter = await dash.botInTenant(t1.id, botA.id);
check("replace creates the new identity and marks the old one replaced", replaced.ok && oldRow.status === "replaced" && oldRow.replacedById === (replaced.ok ? replaced.connectionId : "") && oldRow.credentialsCiphertext === null);
check("replace keeps the bot and its history", botAfter?.name === "Bot A" && (await searchConversation({ tenantId: t1.id, botId: botA.id, conversationId: oldConv.id }, "old number history", 5, 0)).length === 1);
check("old conversations are not moved to the new identity", (await scopeForAdapter("whatsapp", "whatsapp:1110001:15550001")) === null && (await scopeForAdapter("whatsapp", "whatsapp:3330003:15550001"))?.botId === botA.id);
let oldSendRefused = false;
try {
  await adapter.postMessage("whatsapp:1110001:15550001", "should not send");
} catch {
  oldSendRefused = true;
}
check("the replaced number can no longer send", oldSendRefused);
check("the replaced number's webhook is ignored", (await (await post(connA, payload("1110001"), "secret-a")).text()) === "ignored");
check("a replaced identity can't be reactivated", !(await dash.setConnectionStatus(t1.id, botA.id, connA, "active")));

// ---------- Revoke and reactivate ----------
const connC = replaced.ok ? replaced.connectionId : "";
await dash.setConnectionStatus(t1.id, botA.id, connC, "revoked");
let revokedSendRefused = false;
try {
  await adapter.postMessage("whatsapp:3330003:15550001", "should not send");
} catch {
  revokedSendRefused = true;
}
check("a revoked number neither receives nor sends", (await scopeForAdapter("whatsapp", "whatsapp:3330003:15550001")) === null && revokedSendRefused);
await dash.setConnectionStatus(t1.id, botA.id, connC, "active");
await adapter.postMessage("whatsapp:3330003:15550001", "back");
check("reactivating restores it", (await lastSent())?.auth === "Bearer wa-token-c");
check("removing credentials revokes and deletes them", (await cc.removeCredentials(t1.id, botA.id, connC)) && (await db().select().from(schema.connections).where(eq(schema.connections.id, connC)))[0]?.credentialsCiphertext === null);

await cleanupTenant(t1.id);
await cleanupTenant(t2.id);

for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
console.log(`${checks.filter(([, ok]) => ok).length}/${checks.length} passed`);
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
await getPool().end();

async function cleanupTenant(tenantId: string) {
  const s = schema;
  await db().delete(s.messages).where(eq(s.messages.tenantId, tenantId));
  await db().delete(s.conversations).where(eq(s.conversations.tenantId, tenantId));
  await db().delete(s.participants).where(eq(s.participants.tenantId, tenantId));
  await db().delete(s.destinations).where(eq(s.destinations.tenantId, tenantId));
  await db().delete(s.connections).where(eq(s.connections.tenantId, tenantId));
  await db().delete(s.tenantMembers).where(eq(s.tenantMembers.tenantId, tenantId));
  await db().delete(s.bots).where(eq(s.bots.tenantId, tenantId));
  await db().delete(s.tenants).where(eq(s.tenants.id, tenantId));
}
