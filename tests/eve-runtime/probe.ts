import assert from "node:assert/strict";

const base = "http://127.0.0.1:18081";
const body = JSON.stringify({
  id: "ci-thread",
  messages: [{ id: "ci-message", role: "user", parts: [{ type: "text", text: "CI web message" }] }],
});
const request = (authenticated: boolean) =>
  fetch(base + "/eve/v1/web", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authenticated ? { "x-ci-auth": "ci-only" } : {}),
    },
    body,
    signal: AbortSignal.timeout(120000),
  });
assert.equal((await request(false)).status, 401);
const response = await request(true);
assert.equal(response.status, 200);
const stream = await response.text();
console.log("CI Web stream:", stream);
assert(
  stream.includes("CI EVE response verified"),
  "EVE reply not delivered through the Web adapter",
);
console.log("Real EVE, Chat SDK Web and PostgreSQL workflow turn passed");
