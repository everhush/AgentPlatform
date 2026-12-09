import { createPostgresState } from "@chat-adapter/state-pg";
import { createWebAdapter } from "@chat-adapter/web";
import { chatSdkChannel } from "eve/channels/chat-sdk";

const url = process.env.WORKFLOW_POSTGRES_URL;
if (!url) throw new Error("WORKFLOW_POSTGRES_URL is required");
const { bot, channel, send } = chatSdkChannel({
  userName: "ci-web",
  adapters: {
    web: createWebAdapter({
      userName: "ci-web",
      getUser(request) {
        return request.headers.get("x-ci-auth") === "ci-only" ? { id: "ci-user" } : null;
      },
    }),
  },
  state: createPostgresState({ url, keyPrefix: "ci-eve-runtime" }),
  // Web postMessage requires the original request context. Durable workflow
  // callbacks cannot write to its SSE response. For this text-only probe,
  // consume the settled delivery in the Chat SDK handler instead.
  streaming: false,
  events: {
    "content.completed"() {},
    "turn.settled"() {},
    "session.ended"() {},
    "interaction.opened"() {},
    "interaction.settled"() {},
    committed() {},
  },
  turnPolicy: "queue",
});
bot.onDirectMessage(async (thread, message) => {
  const delivery = await send(message.text, { thread, idempotencyKey: message.id, auth: null });
  console.log("CI EVE delivery accepted", delivery.sessionId, delivery.deliveryId);
  const result = await delivery.result({ signal: AbortSignal.timeout(90000) });
  console.log("CI EVE delivery settled", result.status, result.outcome);
  if (result.status === "failed" || !result.reply) {
    throw new Error("EVE delivery did not produce a text reply");
  }
  await thread.post(result.reply);
});
export default channel;
