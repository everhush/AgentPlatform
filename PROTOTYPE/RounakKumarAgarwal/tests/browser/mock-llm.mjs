// A stand-in OpenAI-compatible model for tests: replies "Mock reply to: <message>" (streamed or not).
// Never used in a deployment. For the per-bot AI provider tests it also:
//   - remembers the last request's path, model and key (GET /__last)
//   - answers 401 to the key "bad-key", and 500 to any path containing /fail/
import http from "node:http";
let lastRequest = null;
// Stand-ins for Meta's Graph API (/wa) and Discord's API (/discord) used by the connection tests:
// each token belongs to exactly one identity, as on the real platforms.
const WA_TOKENS = { "wa-token-a": "1110001", "wa-token-a2": "1110001", "wa-token-b": "2220002", "wa-token-c": "3330003" };
const DISCORD_TOKENS = { "discord-token-one-0123456789": { id: "900001", name: "Test Bot One" }, "discord-token-two-0123456789": { id: "900002", name: "Test Bot Two" } };
const sent = [];
const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
function platforms(req, res, body) {
  const auth = req.headers.authorization ?? "";
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/__sent") return json(res, 200, sent), true;
  let m = url.pathname.match(/^\/wa\/v[\d.]+\/(\d+)(\/messages)?$/);
  if (m) {
    const owner = WA_TOKENS[auth.replace(/^Bearer /, "")];
    if (!owner) return json(res, 401, { error: { message: "Invalid OAuth access token", code: 190 } }), true;
    if (owner !== m[1]) return json(res, 403, { error: { message: "Token not authorized for this phone number", code: 10 } }), true;
    if (!m[2]) return json(res, 200, { id: m[1], display_phone_number: `+1 555 ${m[1].slice(-4)}`, verified_name: "Test business" }), true;
    sent.push({ number: m[1], auth, body: JSON.parse(body || "{}") });
    return json(res, 200, { messaging_product: "whatsapp", messages: [{ id: `wamid.${sent.length}` }] }), true;
  }
  if (url.pathname === "/discord/api/applications/@me") {
    const app = DISCORD_TOKENS[auth.replace(/^Bot /, "")];
    return (app ? json(res, 200, app) : json(res, 401, { message: "401: Unauthorized" })), true;
  }
  return false;
}

http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/__last") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(lastRequest)); }
  let body = ""; for await (const c of req) body += c;
  if (platforms(req, res, body)) return;
  const auth = req.headers.authorization ?? null;
  const j = body ? JSON.parse(body) : {};
  lastRequest = { path: req.url, model: j.model ?? null, auth };
  if (auth === "Bearer bad-key") { res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "invalid api key" } })); }
  if (req.url.includes("/fail/")) { res.writeHead(500, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "upstream down" } })); }
  const last = [...(j.messages ?? [])].reverse().find((m) => m.role === "user");
  const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
  const text = /Answer with exactly YES or NO/.test(lastText) ? "YES" : `Mock reply to: ${lastText.slice(-80)}`;
  if (j.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const base = { id: "c1", object: "chat.completion.chunk", created: 0, model: "mock" };
    for (const part of text.match(/.{1,12}/gs)) res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: part } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  } else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "c1", object: "chat.completion", created: 0, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
  }
}).listen(4010, () => console.log("mock llm :4010"));
