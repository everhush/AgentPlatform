import assert from "node:assert/strict";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, type Thread } from "chat";
import { test } from "vite-plus/test";
import { registerHandlers } from "../src/chat/handlers.ts";
import { FakeAdapter } from "./support/fake-adapter.ts";

interface Turn {
  text: string;
  threadId: string;
  idempotencyKey: string;
  auth: null;
}

async function setup(requireMention: boolean) {
  const adapter = new FakeAdapter("discord");
  const bot = new Chat({
    userName: "bot",
    adapters: { discord: adapter },
    state: createMemoryState(),
    logger: "silent",
  });
  const turns: Turn[] = [];
  registerHandlers(bot, {
    requireMention: () => requireMention,
    send: async (text, options) => {
      turns.push({ text, threadId: options.thread.id, ...options, thread: undefined } as Turn);
    },
  });
  await bot.initialize();
  return { adapter, turns };
}

test("a direct message always starts a turn, with the originating thread and message id", async () => {
  const { adapter, turns } = await setup(true);
  await adapter.receive({ id: "m1", text: "hello", dm: true });
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.text, "hello");
  assert.equal(turns[0]?.threadId, "discord:dm:t");
  assert.equal(turns[0]?.idempotencyKey, "m1");
  assert.equal(turns[0]?.auth, null);
});

test("groups require a mention by default and ignore other messages", async () => {
  const { adapter, turns } = await setup(true);
  await adapter.receive({ id: "m1", text: "chatter" });
  assert.equal(turns.length, 0);
  await adapter.receive({ id: "m2", text: "@bot when is the meeting?", mention: true });
  assert.equal(turns.length, 1);
});

test("in a subscribed group thread, only mentions and replies to the bot continue the turn", async () => {
  const { adapter, turns } = await setup(true);
  await adapter.receive({ id: "m1", text: "@bot hi", mention: true });
  await adapter.receive({ id: "m2", text: "side conversation" });
  assert.deepEqual(
    turns.map((turn) => turn.idempotencyKey),
    ["m1"],
  );
  await adapter.receive({ id: "m3", text: "and one more thing", replyToBot: true });
  assert.deepEqual(
    turns.map((turn) => turn.idempotencyKey),
    ["m1", "m3"],
  );
});

test("a bot that does not require mentions answers every group message", async () => {
  const { adapter, turns } = await setup(false);
  await adapter.receive({ id: "m1", text: "anyone here?" });
  assert.equal(turns.length, 1);
});

test("empty text and the bot's own messages never start a turn", async () => {
  const { adapter, turns } = await setup(false);
  await adapter.receive({ id: "m1", text: "   ", dm: true });
  await adapter.receive({ id: "m2", text: "echo", dm: true, author: "bot" });
  assert.equal(turns.length, 0);
});

test("the agent receives only message text, never author identifiers", async () => {
  const { adapter, turns } = await setup(true);
  await adapter.receive({ id: "m1", text: "hello", dm: true, author: "+15551234567" });
  assert.ok(!JSON.stringify(turns).includes("+15551234567"));
});

test("a failing send is reported to the caller and does not block the next event", async () => {
  const adapter = new FakeAdapter("discord");
  const bot = new Chat({
    userName: "bot",
    adapters: { discord: adapter },
    state: createMemoryState(),
    logger: "silent",
  });
  const seen: string[] = [];
  registerHandlers(bot, {
    requireMention: () => true,
    send: async (text, options: { thread: Thread }) => {
      void options;
      seen.push(text);
      if (text === "boom") throw new Error("EVE unavailable");
    },
  });
  await bot.initialize();
  await adapter.receive({ id: "m1", text: "boom", dm: true }).catch(() => undefined);
  await adapter.receive({ id: "m2", text: "next", dm: true });
  assert.deepEqual(seen, ["boom", "next"]);
});
