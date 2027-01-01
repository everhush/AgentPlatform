import assert from "node:assert/strict";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat } from "chat";
import { test } from "vite-plus/test";
import { overlapSettings } from "../agent/channels/chat.ts";
import { registerHandlers, type HandlerOptions } from "../src/chat/handlers.ts";
import type { ConnectionScope } from "../src/chat/scope.ts";
import { FakeAdapter } from "./support/fake-adapter.ts";

interface Turn {
  text: string;
  threadId: string;
  idempotencyKey: string;
  auth: null;
}

// Scopes are keyed by registered adapter name, as a connection registry would hold them.
const scopes: Record<string, ConnectionScope> = {
  discord: { platform: "discord", tenantId: "tenant-1", botId: "bot-1" },
  "discord-a": { platform: "discord", tenantId: "tenant-1", botId: "bot-a" },
  "discord-b": { platform: "discord", tenantId: "tenant-2", botId: "bot-b" },
};

async function setup(
  requireMention: boolean,
  names: string[] = ["discord"],
  extra: Partial<HandlerOptions> = {},
) {
  const adapters = Object.fromEntries(names.map((name) => [name, new FakeAdapter(name)]));
  const state = createMemoryState();
  const bot = new Chat({
    userName: "bot",
    adapters,
    state,
    concurrency: overlapSettings.concurrency,
    logger: "silent",
  });
  const turns: Turn[] = [];
  registerHandlers(bot, {
    scopeOf: ({ adapterName }) => {
      const scope = scopes[adapterName];
      if (!scope) throw new Error(`no connection for ${adapterName}`);
      return scope;
    },
    requireMention: () => requireMention,
    send: async (text, options) => {
      turns.push({ text, threadId: options.thread.id, ...options, thread: undefined } as Turn);
    },
    ...extra,
  });
  await bot.initialize();
  return { adapters, turns, state };
}

test("a direct message always starts a turn, with the originating thread and a scoped key", async () => {
  const { adapters, turns } = await setup(true);
  await adapters.discord!.receive({ id: "m1", text: "hello", dm: true });
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.text, "hello");
  assert.equal(turns[0]?.threadId, "discord:dm:t");
  assert.equal(turns[0]?.idempotencyKey, "discord:tenant-1:bot-1:m1");
  assert.equal(turns[0]?.auth, null);
});

test("the idempotency key differs by platform, tenant and bot for the same message id", async () => {
  const { adapters, turns } = await setup(true, ["discord-a", "discord-b"]);
  await adapters["discord-a"]!.receive({ id: "same", text: "hi", dm: true });
  await adapters["discord-b"]!.receive({ id: "same", text: "hi", dm: true });
  assert.deepEqual(
    turns.map((turn) => turn.idempotencyKey),
    ["discord:tenant-1:bot-a:same", "discord:tenant-2:bot-b:same"],
  );
});

test("regression: an instance named discord-a resolves by adapter name, not thread-id prefix", async () => {
  const { adapters, turns } = await setup(true, ["discord-a"]);
  await adapters["discord-a"]!.receive({ id: "m1", text: "hello", dm: true });
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.threadId, "discord-a:dm:t");
  assert.equal(adapters["discord-a"]!.posted.length, 0);
});

test("an unresolvable connection fails the event instead of guessing a scope", async () => {
  const { adapters, turns } = await setup(true, ["unknown-instance"]);
  await assert.rejects(
    adapters["unknown-instance"]!.receive({ id: "m1", text: "hello", dm: true }),
    /no connection for unknown-instance/,
  );
  assert.equal(turns.length, 0);
});

test("groups require a mention by default and ignore other messages", async () => {
  const { adapters, turns } = await setup(true);
  await adapters.discord!.receive({ id: "m1", text: "chatter" });
  assert.equal(turns.length, 0);
  await adapters.discord!.receive({ id: "m2", text: "@bot when is the meeting?", mention: true });
  assert.equal(turns.length, 1);
});

test("in a subscribed group thread, only mentions continue the turn", async () => {
  const { adapters, turns } = await setup(true);
  await adapters.discord!.receive({ id: "m1", text: "@bot hi", mention: true });
  await adapters.discord!.receive({ id: "m2", text: "side conversation" });
  assert.equal(turns.length, 1);
  await adapters.discord!.receive({ id: "m3", text: "@bot and one more", mention: true });
  assert.equal(turns.length, 2);
});

test("a bot that does not require mentions answers every group message", async () => {
  const { adapters, turns } = await setup(false);
  await adapters.discord!.receive({ id: "m1", text: "anyone here?" });
  assert.equal(turns.length, 1);
});

test("empty text and the bot's own messages never start a turn", async () => {
  const { adapters, turns } = await setup(false);
  await adapters.discord!.receive({ id: "m1", text: "   ", dm: true });
  await adapters.discord!.receive({ id: "m2", text: "echo", dm: true, author: "bot" });
  assert.equal(turns.length, 0);
});

test("the agent receives only message text, never author identifiers", async () => {
  const { adapters, turns } = await setup(true);
  await adapters.discord!.receive({ id: "m1", text: "hello", dm: true, author: "+15551234567" });
  assert.ok(!JSON.stringify(turns).includes("+15551234567"));
});

test("a failing send does not block the next event", async () => {
  const seen: string[] = [];
  const { adapters } = await setup(true, ["discord"], {
    send: async (text) => {
      seen.push(text);
      if (text === "boom") throw new Error("EVE unavailable");
    },
  });
  await adapters.discord!.receive({ id: "m1", text: "boom", dm: true }).catch(() => undefined);
  await adapters.discord!.receive({ id: "m2", text: "next", dm: true });
  assert.deepEqual(seen, ["boom", "next"]);
});

test("an author flagged as a bot, other than this bot, never starts a turn", async () => {
  const { adapters, turns } = await setup(false);
  await adapters.discord!.receive({
    id: "m1",
    text: "automated",
    dm: true,
    author: "other-bot",
    isBot: true,
  });
  await adapters.discord!.receive({
    id: "m2",
    text: "automated in a group",
    author: "other-bot",
    isBot: true,
  });
  assert.equal(turns.length, 0);
  await adapters.discord!.receive({ id: "m3", text: "human", dm: true });
  assert.equal(turns.length, 1);
});

test("the thread is subscribed when a turn is accepted, and not when the message is ignored", async () => {
  const { adapters, turns, state } = await setup(true);
  await adapters.discord!.receive({ id: "m1", text: "chatter" });
  assert.equal(await state.isSubscribed("discord:room:t"), false);
  await adapters.discord!.receive({ id: "m2", text: "@bot hello", mention: true });
  assert.equal(turns.length, 1);
  assert.equal(await state.isSubscribed("discord:room:t"), true);
});

test("a message arriving while the first handler is still running also reaches the handler", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  const { adapters } = await setup(true, ["discord"], {
    send: async (text) => {
      started.push(text);
      if (text === "first") await gate;
    },
  });
  const first = adapters.discord!.receive({ id: "m1", text: "first", dm: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await adapters.discord!.receive({ id: "m2", text: "second", dm: true });
  assert.deepEqual(started, ["first", "second"]);
  release();
  await first;
});
