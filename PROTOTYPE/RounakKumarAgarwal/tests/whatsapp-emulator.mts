// `npm run test:whatsapp-emulator`: the EMULATED WhatsApp Cloud API (emulator/whatsapp-emulator.mjs)
// driven through the platform's real WhatsApp adapter, exactly as a live Meta number would be.
// Needs PostgreSQL. Starts the emulator and a webhook endpoint itself. Checks:
//   - a tenant connects an emulated number through the normal connection workflow
//   - emulator credentials are refused against the live API, and live/emulated never mix
//   - Meta's webhook verification handshake, signed inbound messages, outbound replies through
//     the adapter, and Meta's error envelope for bad tokens, foreign numbers and bad requests
//   - a revoked connection receives nothing
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createPostgresState } from "@chat-adapter/state-pg";
import { createWhatsAppAdapter } from "@chat-adapter/whatsapp";
import { Chat } from "chat";
import { eq } from "drizzle-orm";
import * as cc from "../agent/lib/connection-credentials.js";
import * as dash from "../agent/lib/dashboard.js";
import { db, getPool, schema } from "../agent/lib/db/client.js";
import { scopeForAdapter } from "../agent/lib/repo.js";
import { serveManyNumbers } from "../agent/lib/whatsapp-numbers.js";

const EMU_PORT = 4021;
const HOOK_PORT = 4022;
const EMU = `http://127.0.0.1:${EMU_PORT}`;
process.env.WHATSAPP_EMULATOR_URL = EMU;
process.env.WHATSAPP_API_URL ??= "http://localhost:4010/wa"; // the live API stand-in (mock-llm.mjs), if running

const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => checks.push([name, ok]);
const run = Date.now().toString(36);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- the emulator ----------
const emulator = spawn(process.execPath, ["emulator/whatsapp-emulator.mjs"], {
  env: { ...process.env, PORT: String(EMU_PORT), DATA_FILE: join(mkdtempSync(join(tmpdir(), "wa-emu-")), "state.json"), LOCAL_CALLBACK_BASE: `http://127.0.0.1:${HOOK_PORT}` },
  stdio: "inherit",
});
for (let i = 0; i < 50; i++) {
  if (await fetch(`${EMU}/healthz`).then((r) => r.ok, () => false)) break;
  await sleep(100);
}
const page = async (path: string, json?: unknown) => {
  const res = await fetch(`${EMU}/emulator/api/${path}`, { method: json ? "POST" : "GET", headers: { "content-type": "application/json" }, body: json ? JSON.stringify(json) : undefined });
  return { status: res.status, json: (await res.json()) as any };
};
const graph = async (path: string, token: string | null, body?: unknown) => {
  const res = await fetch(`${EMU}/graph/v25.0/${path}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as any };
};

const { json: num } = await page("numbers", { verifiedName: "Emulated Front Desk" });
const { json: other } = await page("numbers", { verifiedName: "Someone else" });

// ---------- Graph API parity ----------
const me = await graph(`${num.phoneNumberId}?fields=display_phone_number,verified_name`, num.accessToken);
check("Graph: the number's details for its own token", me.status === 200 && me.json.id === num.phoneNumberId && me.json.verified_name === "Emulated Front Desk");
const bad = await graph(`${num.phoneNumberId}?fields=verified_name`, "EAAnot-a-token");
check("Graph: an invalid token gets Meta's OAuthException 190 (HTTP 401)", bad.status === 401 && bad.json.error?.type === "OAuthException" && bad.json.error?.code === 190 && typeof bad.json.error?.fbtrace_id === "string");
const foreign = await graph(`${other.phoneNumberId}/messages`, num.accessToken, { messaging_product: "whatsapp", to: "15550009999", type: "text", text: { body: "x" } });
check("Graph: another number's token can't send from it (code 100, subcode 33)", foreign.status === 400 && foreign.json.error?.code === 100 && foreign.json.error?.error_subcode === 33);
const noProduct = await graph(`${num.phoneNumberId}/messages`, num.accessToken, { to: "15550009999", type: "text", text: { body: "x" } });
check("Graph: a message without messaging_product is refused", noProduct.status === 400 && noProduct.json.error?.code === 100);
const missing = await graph(`${num.phoneNumberId}?fields=verified_name`, null);
check("Graph: no token is refused", missing.status === 400 && missing.json.error?.type === "OAuthException");

// ---------- Connecting through the tenant workflow ----------
const tenant = await dash.createTenant(`Emu ${run}`, `emu-${run}@example.test`);
const bot = await dash.createBot(tenant.id, { name: "Emu bot" });
const asLive = await cc.addConnection(tenant.id, bot.id, { platform: "whatsapp", phoneNumberId: num.phoneNumberId, accessToken: num.accessToken, appSecret: num.appSecret });
check("emulator credentials are refused as live Meta credentials", !asLive.ok);
const added = await cc.addConnection(tenant.id, bot.id, { platform: "whatsapp", phoneNumberId: num.phoneNumberId, accessToken: num.accessToken, appSecret: num.appSecret, emulated: true });
const connectionId = added.ok ? added.connectionId : "";
check("a tenant connects the emulated number through the normal connection workflow", added.ok);
const [conn] = await db().select().from(schema.connections).where(eq(schema.connections.id, connectionId));
check("the connection is labelled emulated", conn?.displayName === "Emulated Front Desk (emulated)");
const runtime = await cc.whatsappCredentialsByConnection(connectionId);
check("its calls go to the emulator's Graph API, not Meta's", runtime?.graphApiUrl === `${EMU}/graph/v25.0` && runtime.active);
const wrongToken = await cc.addConnection(tenant.id, bot.id, { platform: "whatsapp", phoneNumberId: other.phoneNumberId, accessToken: num.accessToken, appSecret: other.appSecret, emulated: true });
check("the emulator refuses a token for another number", !wrongToken.ok);

// ---------- The platform's WhatsApp adapter, as in agent/channels/chat.ts ----------
const whatsapp = serveManyNumbers(createWhatsAppAdapter({ accessToken: randomUUID(), appSecret: randomUUID(), phoneNumberId: "unconfigured", verifyToken: randomUUID(), userName: "Assistant" }));
const chat = new Chat({ userName: "Assistant", adapters: { whatsapp }, state: createPostgresState({ keyPrefix: `test-emu-${run}` }) });
const arrived: { threadId: string; text: string }[] = [];
chat.onDirectMessage(async (thread, message) => {
  arrived.push({ threadId: thread.id, text: message.text });
  await thread.post(`You said: ${message.text}`);
});
await chat.initialize();
const hook = createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const response = await whatsapp.handleWebhook(
    new Request(`http://platform${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: req.method === "POST" ? body : undefined }),
    { waitUntil: () => undefined },
  );
  res.writeHead(response.status);
  res.end(await response.text());
}).listen(HOOK_PORT);

const callbackUrl = `http://localhost:8080/eve/v1/whatsapp?connection=${connectionId}`; // as the dashboard shows it
const wrongVerify = await page(`numbers/${num.phoneNumberId}/webhook`, { callbackUrl, verifyToken: "not-the-token" });
check("webhook verification fails with the wrong verify token", wrongVerify.status === 400);
const verified = await page(`numbers/${num.phoneNumberId}/webhook`, { callbackUrl, verifyToken: conn?.webhookVerifyToken });
check("webhook verification succeeds with the connection's verify token (Meta's handshake)", verified.status === 200 && verified.json.webhookVerified === true);

const sent = await page(`numbers/${num.phoneNumberId}/chats/15550001234/messages`, { name: "Asha", text: "When do you open?" });
await sleep(800);
check("a WhatsApp user's message is delivered as a signed webhook and accepted", sent.status === 200 && sent.json.ok === true);
check("the adapter receives it on a thread naming the business number", arrived[0]?.text === "When do you open?" && arrived[0]?.threadId.startsWith(`whatsapp:${num.phoneNumberId}:`));
check("the conversation belongs to the tenant's bot", (await scopeForAdapter("whatsapp", arrived[0]?.threadId))?.botId === bot.id);
const { json: chats } = await page(`numbers/${num.phoneNumberId}/chats`);
const thread = chats.find((c: any) => c.waId === "15550001234");
const reply = thread?.messages.find((m: any) => m.dir === "out");
check("the reply goes out through the Graph API with the connection's token and reaches the user", reply?.text === "You said: When do you open?" && reply?.id.startsWith("wamid."));
await sleep(1200);
const { json: later } = await page(`numbers/${num.phoneNumberId}/chats`);
check("the emulator reports sent and delivered statuses for the reply", later.find((c: any) => c.waId === "15550001234")?.messages.find((m: any) => m.dir === "out")?.status === "delivered");

const tampered = await fetch(`http://127.0.0.1:${HOOK_PORT}/eve/v1/whatsapp?connection=${connectionId}`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
  body: JSON.stringify({ object: "whatsapp_business_account", entry: [] }),
});
check("a webhook with a wrong signature is refused by the adapter", tampered.status === 401);

await dash.setConnectionStatus(tenant.id, bot.id, connectionId, "revoked");
const before = arrived.length;
await page(`numbers/${num.phoneNumberId}/chats/15550001234/messages`, { name: "Asha", text: "Hello?" });
await sleep(600);
check("a revoked emulated number receives nothing", arrived.length === before);

hook.close();
emulator.kill();
await chat.shutdown();
const s = schema;
for (const t of [s.messages, s.conversations, s.participants, s.destinations, s.connections, s.tenantMembers, s.bots] as const) {
  await db().delete(t).where(eq((t as typeof s.bots).tenantId, tenant.id));
}
await db().delete(s.tenants).where(eq(s.tenants.id, tenant.id));

for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
console.log(`${checks.filter(([, ok]) => ok).length}/${checks.length} passed`);
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
await getPool().end();
