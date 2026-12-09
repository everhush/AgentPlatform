import type { Message, Thread } from "chat";
import { platformOfThread, type Platform } from "./capabilities.ts";
import { shouldRespond } from "./mention-policy.ts";

type Handler = (thread: Thread, message: Message) => Promise<void> | void;

// The part of the Chat SDK `Chat` instance this module registers handlers on.
export interface HandlerRegistry {
  onDirectMessage(handler: Handler): void;
  onNewMention(handler: Handler): void;
  onSubscribedMessage(handler: Handler): void;
  onNewMessage(handler: Handler): void;
}

// The part of the EVE channel's `send` this module calls.
export type SendTurn = (
  text: string,
  options: { thread: Thread; idempotencyKey: string; auth: null },
) => Promise<unknown>;

export interface HandlerOptions {
  readonly send: SendTurn;
  // Resolved by trusted server-side code from the adapter's own thread; never from message text.
  readonly requireMention: (context: {
    platform: Platform;
    threadId: string;
  }) => Promise<boolean> | boolean;
}

// Every accepted event is handed to EVE through `send` with the originating thread, so the reply
// returns through the same adapter. Only message text is passed on: no author id, name or phone
// number reaches the agent.
export function registerHandlers(bot: HandlerRegistry, options: HandlerOptions): void {
  async function turn(thread: Thread, message: Message): Promise<void> {
    if (message.author.isMe || message.author.isBot === true) return;
    if (!message.text.trim()) return;
    const platform = platformOfThread(thread.id);
    const requireMention = await options.requireMention({ platform, threadId: thread.id });
    const responds = shouldRespond(
      {
        isDirectMessage: thread.isDM,
        isMention: message.isMention === true,
        isReplyToBot: message.replyTo?.author.isMe === true,
      },
      requireMention,
    );
    if (!responds) return;
    await thread.subscribe();
    await options.send(message.text, { thread, idempotencyKey: message.id, auth: null });
  }

  bot.onDirectMessage((thread, message) => turn(thread, message));
  bot.onNewMention((thread, message) => turn(thread, message));
  bot.onSubscribedMessage((thread, message) => turn(thread, message));
  // Unsubscribed, unmentioned group messages: answered only when the bot does not require mentions.
  bot.onNewMessage((thread, message) => turn(thread, message));
}
