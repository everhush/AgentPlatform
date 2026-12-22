// EMULATED WhatsApp Cloud API, for demonstrations without Meta access. Not Meta.
//
// It behaves like the parts of Meta's WhatsApp Cloud API the platform uses, so a tenant connects
// it through the same dashboard form as a live number, and the same adapter code talks to it:
//   Graph API (under /graph/<version>/...):
//     GET  /<phone number id>?fields=...       Bearer access token → the number's details
//     POST /<phone number id>/messages         text, reaction, interactive, read receipts and
//                                              typing indicators; Meta's response shape
//     errors use Meta's envelope: { error: { message, type, code, error_subcode, fbtrace_id } }
//   Webhooks, as Meta's "Configure webhooks" step does:
//     verification: GET <callback>?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…
//       must answer 200 with the challenge, or the webhook is not saved
//     messages: POST <callback> with Meta's payload, signed X-Hub-Signature-256 (HMAC-SHA256 of
//       the body with the app secret); outbound messages get "sent" and "delivered" statuses
//   A browser page (/) to create demo business numbers and chat as a WhatsApp user.
// Differences from Meta, both for local demos only: callback URLs may be http, and one that
// points at localhost is delivered to LOCAL_CALLBACK_BASE (the platform inside the cluster).
// State is kept in DATA_FILE. Set EMULATOR_PASSWORD to require it on the page and its API.
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";

const PORT = Number(process.env.PORT ?? 4020);
const DATA_FILE = process.env.DATA_FILE ?? "./.emulator/whatsapp.json";
const LOCAL_CALLBACK_BASE = process.env.LOCAL_CALLBACK_BASE ?? "";
const PASSWORD = process.env.EMULATOR_PASSWORD ?? "";

// ---------- state ----------
let state = { numbers: {}, chats: {} };
try {
  state = JSON.parse(readFileSync(DATA_FILE, "utf8"));
} catch {
  /* first start */
}
const save = () => {
  mkdirSync(dirname(DATA_FILE), { recursive: true });
  writeFileSync(DATA_FILE, JSON.stringify(state, null, 1));
};
const digits = (n) => Array.from({ length: n }, (_, i) => (i === 0 ? randomInt(1, 10) : randomInt(0, 10))).join("");
const wamid = () => `wamid.${Buffer.from(randomBytes(24)).toString("base64url")}`;
const now = () => Math.floor(Date.now() / 1000).toString();
const chatOf = (numberId, waId, name) => {
  state.chats[numberId] ??= {};
  const chat = (state.chats[numberId][waId] ??= { waId, name: name || waId, messages: [] });
  if (name) chat.name = name;
  return chat;
};

// ---------- Meta-style errors ----------
const metaError = (res, status, message, type, code, subcode) =>
  send(res, status, { error: { message, type, code, ...(subcode ? { error_subcode: subcode } : {}), fbtrace_id: randomBytes(9).toString("base64url") } });
const noObject = (res, method, id) =>
  metaError(res, 400, `Unsupported ${method} request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation.`, "GraphMethodException", 100, 33);

/** The number a request's Bearer token belongs to; answers with Meta's error itself if none. */
function authorize(req, res, numberId, method) {
  const auth = req.headers.authorization ?? "";
  if (!auth.startsWith("Bearer ") || auth.length <= 7) {
    metaError(res, 400, "An active access token must be used to query information about the current user.", "OAuthException", 2500);
    return null;
  }
  const token = auth.slice(7);
  const owner = Object.values(state.numbers).find((n) => n.accessToken === token);
  if (!owner) {
    metaError(res, 401, "Invalid OAuth access token - Cannot parse access token", "OAuthException", 190);
    return null;
  }
  if (owner.phoneNumberId !== numberId) {
    noObject(res, method, numberId);
    return null;
  }
  return owner;
}

// ---------- webhooks ----------
function callbackUrl(number) {
  const url = new URL(number.callbackUrl);
  if (LOCAL_CALLBACK_BASE && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    const base = new URL(LOCAL_CALLBACK_BASE);
    url.protocol = base.protocol;
    url.host = base.host;
  }
  return url;
}

async function deliver(number, value) {
  if (!number.callbackUrl) return { ok: false, status: 0, error: "No webhook is configured for this number" };
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: number.wabaId, changes: [{ value, field: "messages" }] }] });
  const signature = `sha256=${createHmac("sha256", number.appSecret).update(body).digest("hex")}`;
  try {
    const res = await fetch(callbackUrl(number), { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body, signal: AbortSignal.timeout(15_000) });
    return { ok: res.ok, status: res.status, error: res.ok ? null : `The webhook answered HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: 0, error: `Could not reach the webhook: ${err.message}` };
  }
}

const metadata = (number) => ({ display_phone_number: number.displayPhoneNumber.replace(/\D/g, ""), phone_number_id: number.phoneNumberId });

function statusUpdates(number, message, to) {
  for (const [status, delay] of [["sent", 300], ["delivered", 900]]) {
    setTimeout(() => {
      message.status = status;
      save();
      deliver(number, {
        messaging_product: "whatsapp",
        metadata: metadata(number),
        statuses: [{ id: message.id, status, timestamp: now(), recipient_id: to, conversation: { id: message.id.slice(6, 22), origin: { type: "service" } }, pricing: { billable: false, pricing_model: "PMP", category: "service" } }],
      });
    }, delay);
  }
}

// ---------- Graph API ----------
async function graph(req, res, parts, body) {
  const [, id, edge] = parts; // [version, id, edge?]
  if (req.method === "GET" && id && !edge) {
    const number = authorize(req, res, id, "get");
    if (!number) return;
    const fields = (new URL(req.url, "http://x").searchParams.get("fields") ?? "display_phone_number,verified_name").split(",");
    const all = { display_phone_number: number.displayPhoneNumber, verified_name: number.verifiedName, quality_rating: "GREEN", code_verification_status: "VERIFIED", platform_type: "CLOUD_API", throughput: { level: "STANDARD" } };
    return send(res, 200, { ...Object.fromEntries(fields.filter((f) => f in all).map((f) => [f, all[f]])), id: number.phoneNumberId });
  }
  if (req.method === "POST" && id && edge === "messages") {
    const number = authorize(req, res, id, "post");
    if (!number) return;
    let msg;
    try {
      msg = JSON.parse(body || "{}");
    } catch {
      return metaError(res, 400, "Invalid JSON for postBody", "OAuthException", 100);
    }
    if (msg.messaging_product !== "whatsapp") return metaError(res, 400, "(#100) The parameter messaging_product is required.", "OAuthException", 100);
    if (msg.status === "read") {
      for (const chat of Object.values(state.chats[id] ?? {})) for (const m of chat.messages) if (m.id === msg.message_id) m.readByBusiness = true;
      if (msg.typing_indicator) for (const chat of Object.values(state.chats[id] ?? {})) if (chat.messages.some((m) => m.id === msg.message_id)) chat.typingUntil = Date.now() + 25_000;
      save();
      return send(res, 200, { success: true });
    }
    const to = String(msg.to ?? msg.recipient ?? "").replace(/^\+/, "");
    if (!to) return metaError(res, 400, "(#100) The parameter to is required.", "OAuthException", 100);
    const text =
      msg.type === "text" ? msg.text?.body
      : msg.type === "reaction" ? `reacted ${msg.reaction?.emoji ?? ""}`
      : msg.type === "interactive" ? [msg.interactive?.body?.text, ...(msg.interactive?.action?.buttons ?? []).map((b) => `[${b.reply?.title}]`)].filter(Boolean).join(" ")
      : null;
    if (text == null) return metaError(res, 400, `(#131009) Parameter value is not valid: message type ${msg.type} is not supported by the emulator`, "OAuthException", 131009);
    if (msg.type === "text" && text.length > 4096) return metaError(res, 400, "(#100) Param text['body'] must be at most 4096 characters long.", "OAuthException", 100);
    const chat = chatOf(id, to);
    chat.typingUntil = 0;
    const message = { id: wamid(), dir: "out", type: msg.type, text, ts: Date.now(), status: "accepted", replyTo: msg.context?.message_id ?? null };
    chat.messages.push(message);
    save();
    send(res, 200, { messaging_product: "whatsapp", contacts: [{ input: to, wa_id: to }], messages: [{ id: message.id, message_status: "accepted" }] });
    statusUpdates(number, message, to);
    return;
  }
  return noObject(res, req.method.toLowerCase(), id ?? "");
}

// ---------- page API ----------
const publicNumber = (n, secrets) => ({
  phoneNumberId: n.phoneNumberId,
  displayPhoneNumber: n.displayPhoneNumber,
  verifiedName: n.verifiedName,
  callbackUrl: n.callbackUrl,
  webhookVerified: Boolean(n.webhookVerifiedAt),
  ...(secrets ? { accessToken: n.accessToken, appSecret: n.appSecret } : {}),
});

async function pageApi(req, res, parts, body) {
  const input = body ? JSON.parse(body) : {};
  // GET /api/numbers · POST /api/numbers
  if (parts[0] === "numbers" && parts.length === 1) {
    if (req.method === "GET") return send(res, 200, Object.values(state.numbers).map((n) => publicNumber(n, true)));
    if (req.method === "POST") {
      const verifiedName = String(input.verifiedName ?? "").trim().slice(0, 60) || "Demo business";
      const n = {
        phoneNumberId: digits(15),
        wabaId: digits(15),
        displayPhoneNumber: `+1 555-${digits(3)}-${digits(4)}`,
        verifiedName,
        accessToken: `EAAEMU${randomBytes(40).toString("base64url")}`,
        appSecret: randomBytes(16).toString("hex"),
        callbackUrl: null,
        verifyToken: null,
        webhookVerifiedAt: null,
      };
      state.numbers[n.phoneNumberId] = n;
      save();
      return send(res, 201, publicNumber(n, true));
    }
  }
  const number = state.numbers[parts[1]];
  if (parts[0] === "numbers" && !number) return send(res, 404, { error: "No such number" });
  // POST /api/numbers/:id/webhook  { callbackUrl, verifyToken }: Meta's verification step
  if (parts[2] === "webhook" && req.method === "POST") {
    let url;
    try {
      url = new URL(String(input.callbackUrl));
    } catch {
      return send(res, 400, { error: "The callback URL is not a valid URL" });
    }
    const challenge = digits(10);
    const probe = callbackUrl({ callbackUrl: url.href });
    probe.searchParams.set("hub.mode", "subscribe");
    probe.searchParams.set("hub.verify_token", String(input.verifyToken ?? ""));
    probe.searchParams.set("hub.challenge", challenge);
    try {
      const r = await fetch(probe, { signal: AbortSignal.timeout(15_000) });
      const answer = (await r.text()).trim();
      if (r.status !== 200 || answer !== challenge) return send(res, 400, { error: `The callback URL or verify token couldn't be validated (HTTP ${r.status}). Check them and try again.` });
    } catch (err) {
      return send(res, 400, { error: `The callback URL couldn't be reached: ${err.message}` });
    }
    Object.assign(number, { callbackUrl: url.href, verifyToken: String(input.verifyToken), webhookVerifiedAt: Date.now() });
    save();
    return send(res, 200, publicNumber(number, false));
  }
  // GET /api/numbers/:id/chats
  if (parts[2] === "chats" && parts.length === 3 && req.method === "GET") {
    return send(res, 200, Object.values(state.chats[number.phoneNumberId] ?? {}).map((c) => ({ ...c, typing: (c.typingUntil ?? 0) > Date.now() })));
  }
  // POST /api/numbers/:id/chats/:waId/messages  { name, text }: a WhatsApp user sends a message
  if (parts[2] === "chats" && parts[4] === "messages" && req.method === "POST") {
    const waId = String(parts[3]).replace(/\D/g, "");
    const text = String(input.text ?? "").trim();
    if (!waId || !text) return send(res, 400, { error: "A phone number and a message are needed" });
    const chat = chatOf(number.phoneNumberId, waId, String(input.name ?? "").trim().slice(0, 60));
    const message = { id: wamid(), dir: "in", type: "text", text, ts: Date.now(), status: "sending" };
    chat.messages.push(message);
    save();
    const result = await deliver(number, {
      messaging_product: "whatsapp",
      metadata: metadata(number),
      contacts: [{ profile: { name: chat.name }, wa_id: waId }],
      messages: [{ from: waId, id: message.id, timestamp: now(), type: "text", text: { body: text } }],
    });
    message.status = result.ok ? "delivered" : "failed";
    message.error = result.error;
    save();
    return send(res, result.ok ? 200 : 502, { message, ...result });
  }
  return send(res, 404, { error: "Not found" });
}

// ---------- server ----------
function send(res, status, json) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(json));
}

function passwordOk(req) {
  if (!PASSWORD) return true;
  const [scheme, value] = (req.headers.authorization ?? "").split(" ");
  if (scheme !== "Basic" || !value) return false;
  const given = Buffer.from(Buffer.from(value, "base64").toString().split(":").slice(1).join(":"));
  const want = Buffer.from(PASSWORD);
  return given.length === want.length && timingSafeEqual(given, want);
}

const PAGE = readFileSync(new URL("./whatsapp-emulator.html", import.meta.url), "utf8");

createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  // The page is served under /emulator/ through the cluster's gateway, and at / directly.
  const path = new URL(req.url, "http://x").pathname.replace(/^\/emulator(?=\/|$)/, "") || "/";
  const parts = path.split("/").filter(Boolean);
  try {
    if (parts[0] === "graph") return await graph(req, res, parts.slice(1), body);
    if (parts[0] === "healthz") return send(res, 200, { ok: true });
    if (!passwordOk(req)) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="WhatsApp emulator"' });
      return res.end("Password required");
    }
    if (parts[0] === "api") return await pageApi(req, res, parts.slice(1), body);
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(PAGE);
    }
    send(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: "Emulator error" });
  }
}).listen(PORT, () => console.log(`EMULATED WhatsApp Cloud API on :${PORT} (Graph API at /graph/v25.0)`));
