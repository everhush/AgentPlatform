import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { createPlatformAdapter, enabledPlatforms } from "../src/chat/adapters.ts";
import { parseAiConfig } from "../src/config/ai.ts";

test("CHATBOT_AI_CONFIG requires base_url and rejects unknown keys without echoing values", () => {
  assert.deepEqual(parseAiConfig('{"base_url":"http://llm.internal/v1"}'), {
    base_url: "http://llm.internal/v1",
  });
  assert.throws(() => parseAiConfig(undefined), /required/);
  assert.throws(() => parseAiConfig('{"model":"m"}'), /base_url/);
  assert.throws(() => parseAiConfig('{"base_url":"http://x","provider":"p"}'));
  const secret = "sk-super-secret";
  try {
    parseAiConfig(`{"api_key":"${secret}"`);
    assert.fail("expected a parse error");
  } catch (error) {
    assert.ok(!String((error as Error).message).includes(secret));
  }
});

test("a platform is enabled only with all of its variables, and errors name variables only", () => {
  assert.deepEqual(enabledPlatforms({}), []);
  const partial = { DISCORD_BOT_TOKEN: "token-value" };
  assert.throws(() => enabledPlatforms(partial), /DISCORD_PUBLIC_KEY/);
  try {
    enabledPlatforms(partial);
  } catch (error) {
    assert.ok(!String((error as Error).message).includes("token-value"));
  }
  const whatsapp = {
    WHATSAPP_ACCESS_TOKEN: "a",
    WHATSAPP_APP_SECRET: "b",
    WHATSAPP_PHONE_NUMBER_ID: "c",
    WHATSAPP_VERIFY_TOKEN: "d",
  };
  assert.deepEqual(enabledPlatforms(whatsapp), ["whatsapp"]);
  assert.equal(createPlatformAdapter("whatsapp", whatsapp)?.name, "whatsapp");
  assert.equal(createPlatformAdapter("discord", whatsapp), undefined);
});
