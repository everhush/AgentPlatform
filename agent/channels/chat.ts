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
//
// Overlap settings, exported so a test can run a real Chat instance with exactly these values.
//
// concurrency: Chat's default ("drop") discards a message that arrives while the thread's handler
// is still running, so every message must reach the handler ("concurrent").
//
// turnPolicy: how EVE treats a message that arrives while a turn is active. "steer" (EVE's
// default) joins the message to the running turn and can interrupt pending model generation;
// "queue" holds it until the turn ends, then runs it as the next turn (adjacent queued messages
// combine only when their auth contexts match, and these sends are anonymous, so they stay
// separate). Several people can write in one group thread, so each message keeps its own turn.
export const overlapSettings = { concurrency: "concurrent", turnPolicy: "queue" } as const;

const bridge = chatSdkChannel({
  userName: process.env.CHATBOT_NAME ?? "frontdesk",
  adapters: createAdapters(),
  state: lazyState(() =>
    createPostgresState({ url: process.env.DATABASE_URL, keyPrefix: "frontdesk-chat" }),
  ),
  ...overlapSettings,
  // WhatsApp cannot edit sent messages, and one channel setting covers both adapters.
  streaming: false,
  // Plain text only. The interaction events are no-ops and no tool requests input in the MVP, so
  // no card is rendered.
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
