import { createPostgresState } from "@chat-adapter/state-pg";
import { chatSdkChannel } from "eve/channels/chat-sdk";
import { createAdapters } from "../../src/chat/adapters.ts";
import { registerHandlers } from "../../src/chat/handlers.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

// All chat ingress and egress goes through this channel. Chat SDK state (subscriptions, locks,
// cache) lives in the same PostgreSQL under its own key prefix; it is never the transcript.
const bridge = chatSdkChannel({
  userName: process.env.CHATBOT_NAME ?? "frontdesk",
  adapters: createAdapters(),
  state: createPostgresState({ url: databaseUrl, keyPrefix: "frontdesk-chat" }),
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
  // Replaced by the persisted per-bot setting when the gateway lands; mentions are required by default.
  requireMention: () => true,
});

export default channel;
