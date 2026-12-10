import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  idempotencyKey,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  scopeFromEnvironment,
  type ConnectionScope,
} from "../src/chat/scope.ts";

const scope: ConnectionScope = { platform: "discord", tenantId: "t1", botId: "b1" };

test("a missing scope variable is logged by name only, then fails", () => {
  const logs: string[] = [];
  const env = { CHATBOT_TENANT_ID: "tenant-secret-value" };
  assert.throws(
    () => scopeFromEnvironment("discord", env, (message) => logs.push(message)),
    /CHATBOT_TENANT_ID and CHATBOT_BOT_ID are required/,
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /CHATBOT_BOT_ID/);
  assert.ok(!logs[0]!.includes("CHATBOT_TENANT_ID"), "only the missing variable is named");
  assert.ok(!logs[0]!.includes("tenant-secret-value"));
});

test("both variables missing are both named, and nothing is logged when configured", () => {
  const logs: string[] = [];
  assert.throws(() => scopeFromEnvironment("whatsapp", {}, (m) => logs.push(m)));
  assert.match(logs[0]!, /CHATBOT_TENANT_ID.*CHATBOT_BOT_ID/);
  const ok = scopeFromEnvironment(
    "whatsapp",
    { CHATBOT_TENANT_ID: "t", CHATBOT_BOT_ID: "b" },
    (m) => logs.push(m),
  );
  assert.deepEqual(ok, { platform: "whatsapp", tenantId: "t", botId: "b" });
  assert.equal(logs.length, 1);
});

test("a colon inside a value cannot move a key boundary", () => {
  const a = idempotencyKey({ ...scope, tenantId: "t1", botId: "b1:x" }, "m");
  const b = idempotencyKey({ ...scope, tenantId: "t1:b1", botId: "x" }, "m");
  assert.notEqual(a, b);
  assert.equal(idempotencyKey(scope, "a:b"), "discord:t1:b1:a%3Ab");
});

test("a key longer than EVE's 256 characters is hashed, deterministically and distinctly", () => {
  const long = "x".repeat(400);
  const key = idempotencyKey(scope, long);
  assert.ok(key.length >= 1 && key.length <= MAX_IDEMPOTENCY_KEY_LENGTH);
  assert.equal(key, idempotencyKey(scope, long));
  assert.notEqual(key, idempotencyKey(scope, `${long}y`));
  assert.ok(idempotencyKey(scope, "x".repeat(MAX_IDEMPOTENCY_KEY_LENGTH)).length <= 256);
});
