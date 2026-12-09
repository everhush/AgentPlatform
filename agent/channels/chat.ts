import { createPostgresState } from "@chat-adapter/state-pg";
import { chatSdkChannel } from "eve/channels/chat-sdk";
import { createAdapters } from "../../src/chat/adapters.ts";
import { registerHandlers } from "../../src/chat/handlers.ts";
import { lazyState } from "../../src/chat/lazy.ts";
import { scopeFromEnvironment } from "../../src/chat/scope.ts";

// `eve build` evaluates this module to find the routes, so nothing here may read credentials or
// connect to the database at load. Adapters and state are created on first use.
//
// Chat SDK state lives in the same PostgreSQL under its own key prefix and is never the transcript.
//
// Exported so a test can run a real Chat instance with these values.
// concurrency: Chat's default "drop" discards a message that arrives while a handler runs.
// turnPolicy: EVE's default "steer" joins a new message to the running turn and can interrupt it.
// "queue" runs each message as its own turn; sends here are anonymous, so none are combined.
export const overlapSettings = { concurrency: "concurrent", turnPolicy: "queue" } as const;

const bridge = chatSdkChannel({
  userName: process.env.CHATBOT_NAME ?? "frontdesk",
  adapters: createAdapters(),
  state: lazyState(() =>
    createPostgresState({ url: process.env.DATABASE_URL, keyPrefix: "frontdesk-chat" }),
  ),
  ...overlapSettings,
  // WhatsApp cannot edit sent messages, and this one setting covers both adapters.
  streaming: false,
  // No-ops: no tool requests input in the MVP, so no card is rendered.
  events: {
    "interaction.opened"() {},
    "interaction.settled"() {},
  },
});

export const bot = bridge.bot;
export const channel = bridge.channel;
export const send: typeof bridge.send = (...args) => bridge.send(...args);

registerHandlers(bridge.bot, {
  send: (text, options) => bridge.send(text, options),
  // Interim single connection; the connection registry replaces it. Read per event, not at load.
  scopeOf: ({ adapterName }) => scopeFromEnvironment(adapterName),
  // Replaced by the persisted per-bot setting in the gateway PR.
  requireMention: () => true,
});

export default channel;
