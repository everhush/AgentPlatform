import assert from "node:assert/strict";
import type { Adapter, ChatInstance } from "chat";
import { test } from "vite-plus/test";
import { createAdapters } from "../src/chat/adapters.ts";
import { lazyAdapter, lazyState } from "../src/chat/lazy.ts";
import { FakeAdapter } from "./support/fake-adapter.ts";

const credentialNames = [
  "DATABASE_URL",
  "POSTGRES_URL",
  "CHATBOT_AI_CONFIG",
  "CHATBOT_TENANT_ID",
  "CHATBOT_BOT_ID",
  "DISCORD_BOT_TOKEN",
  "DISCORD_PUBLIC_KEY",
  "DISCORD_APPLICATION_ID",
  "WHATSAPP_ACCESS_TOKEN",
  "WHATSAPP_APP_SECRET",
  "WHATSAPP_PHONE_NUMBER_ID",
  "WHATSAPP_VERIFY_TOKEN",
];

test("the channel module loads with no credentials and no database, as during eve build", async () => {
  const saved = Object.fromEntries(credentialNames.map((name) => [name, process.env[name]]));
  for (const name of credentialNames) delete process.env[name];
  try {
    const module = await import("../agent/channels/chat.ts");
    assert.ok(module.default, "the channel is the default export");
    assert.ok(module.bot && module.send);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value !== undefined) process.env[name] = value;
    }
  }
});

test("both platform routes are always declared, and an unconfigured one answers 404", async () => {
  const adapters = createAdapters({});
  assert.deepEqual(Object.keys(adapters).sort(), ["discord", "whatsapp"]);
  for (const adapter of Object.values(adapters)) {
    const response = await adapter.handleWebhook(new Request("http://x/eve/v1/any"));
    assert.equal(response.status, 404);
  }
});

test("a partly configured platform fails at runtime, naming variables only", async () => {
  const adapters = createAdapters({ DISCORD_BOT_TOKEN: "token-value" });
  await assert.rejects(
    adapters.discord.handleWebhook(new Request("http://x")),
    (error: Error) =>
      /DISCORD_PUBLIC_KEY/.test(error.message) && !error.message.includes("token-value"),
  );
});

test("the real adapter is created on first use and initialized once", async () => {
  let created = 0;
  let initialized = 0;
  const real = new FakeAdapter("whatsapp");
  const original = real.initialize.bind(real);
  real.initialize = async (chat: ChatInstance) => {
    initialized += 1;
    await original(chat);
  };
  const lazy = lazyAdapter("whatsapp", () => {
    created += 1;
    return real as Adapter;
  });
  assert.equal(created, 0, "nothing is created while the module is evaluated");
  assert.equal(lazy.name, "whatsapp");
  assert.equal(created, 0, "reading the name does not create the adapter");
  await lazy.initialize({} as ChatInstance);
  await lazy.handleWebhook(new Request("http://x"));
  await lazy.handleWebhook(new Request("http://x"));
  assert.equal(created, 1);
  assert.equal(initialized, 1);
});

test("the state connection is created on first method call", async () => {
  let created = 0;
  const state = lazyState(() => {
    created += 1;
    return { connect: async () => undefined } as never;
  });
  assert.equal(created, 0);
  await state.connect();
  assert.equal(created, 1);
});
