import { createPostgresState } from "@chat-adapter/state-pg";
import { chatSdkChannel } from "eve/channels/chat-sdk";
import { createAdapters } from "../../src/chat/adapters.ts";
import { registerHandlers } from "../../src/chat/handlers.ts";
import { lazyState } from "../../src/chat/lazy.ts";
import { scopeFromEnvironment } from "../../src/chat/scope.ts";

// `eve build` evaluates this module to find the webhook routes, so nothing here may read
// credentials or connect to the database while the module loads. Both platform routes are always
// declared; adapters and the state connection are created on first use at runtime.
//
// All chat ingress and egress goes through this channel. Chat SDK state (subscriptions, locks,
// cache) lives in the same PostgreSQL under its own key prefix; it is never the transcript.
const bridge = chatSdkChannel({
  userName: process.env.CHATBOT_NAME ?? "frontdesk",
  adapters: createAdapters(),
  state: lazyState(() =>
    createPostgresState({ url: process.env.DATABASE_URL, keyPrefix: "frontdesk-chat" }),
  ),
  // Without this, Chat's default ("drop") discards a message that arrives while the thread's
  // handler is still running. EVE's turnPolicy decides how overlapping turns are handled.
  concurrency: "concurrent",
  // WhatsApp cannot edit sent messages, and one channel setting covers both adapters.
  streaming: false,
  // Plain text only: the MVP has no approval-gated tools, and no card is ever rendered.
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
  // Interim single-connection scope from CHATBOT_TENANT_ID and CHATBOT_BOT_ID; the connection
  // registry replaces it. Read per event, not at module load.
  scopeOf: ({ adapterName }) => scopeFromEnvironment(adapterName),
  // Replaced by the persisted per-bot setting when the gateway lands; mentions are required by default.
  requireMention: () => true,
});

export default channel;
