import { Message, parseMarkdown, type Adapter, type ChatInstance } from "chat";
import type { AdapterPostableMessage, FormattedContent, RawMessage } from "chat";

export interface InboundSpec {
  readonly id: string;
  readonly text: string;
  readonly dm?: boolean;
  readonly mention?: boolean;
  readonly replyToBot?: boolean;
  readonly channel?: string;
  readonly author?: string;
}

export interface PostedMessage {
  readonly threadId: string;
  readonly text: string;
}

type Raw = { text: string };

// A Chat SDK adapter that talks to nothing: it records what the bot posts and injects inbound
// messages through the Chat instance, exactly as a real adapter's webhook handler does. Thread ids
// are "<name>:<channel>:<thread>"; direct messages use the channel "dm".
export class FakeAdapter implements Adapter<{ channel: string; thread: string }, Raw> {
  readonly userName = "bot";
  readonly botUserId = "bot-user";
  readonly posted: PostedMessage[] = [];
  readonly edits: PostedMessage[] = [];
  private chat: ChatInstance | undefined;
  private counter = 0;

  constructor(readonly name: string = "discord") {}

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
  }

  async receive(spec: InboundSpec): Promise<void> {
    if (!this.chat) throw new Error("FakeAdapter is not initialized");
    const chat = this.chat;
    const threadId = this.encodeThreadId({
      channel: spec.dm ? "dm" : (spec.channel ?? "room"),
      thread: "t",
    });
    const replyTo = spec.replyToBot
      ? this.message("earlier-bot", threadId, "earlier", "bot")
      : undefined;
    const message = this.message(spec.id, threadId, spec.text, spec.author ?? "user-1", {
      isMention: spec.mention === true,
      replyTo,
    });
    await chat.processMessage(this, threadId, message);
  }

  private message(
    id: string,
    threadId: string,
    text: string,
    author: string,
    extra: { isMention?: boolean; replyTo?: Message<Raw> | undefined } = {},
  ): Message<Raw> {
    const isMe = author === "bot";
    return new Message<Raw>({
      id,
      threadId,
      text,
      formatted: parseMarkdown(text),
      raw: { text },
      author: { userId: author, userName: author, fullName: author, isBot: isMe, isMe },
      metadata: { dateSent: new Date(0), edited: false },
      attachments: [],
      ...(extra.isMention === undefined ? {} : { isMention: extra.isMention }),
      ...(extra.replyTo ? { replyTo: extra.replyTo } : {}),
    });
  }

  encodeThreadId(data: { channel: string; thread: string }): string {
    return `${this.name}:${data.channel}:${data.thread}`;
  }
  decodeThreadId(threadId: string): { channel: string; thread: string } {
    const [, channel = "", thread = ""] = threadId.split(":");
    return { channel, thread };
  }
  channelIdFromThreadId(threadId: string): string {
    return `${this.name}:${this.decodeThreadId(threadId).channel}`;
  }
  isDM(threadId: string): boolean {
    return this.decodeThreadId(threadId).channel === "dm";
  }

  async postMessage(threadId: string, message: AdapterPostableMessage): Promise<RawMessage<Raw>> {
    const text = typeof message === "string" ? message : textOf(message);
    this.posted.push({ threadId, text });
    return { id: `out-${++this.counter}`, threadId, raw: { text } };
  }
  async editMessage(
    threadId: string,
    _messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<Raw>> {
    const text = typeof message === "string" ? message : textOf(message);
    this.edits.push({ threadId, text });
    return { id: `out-${++this.counter}`, threadId, raw: { text } };
  }
  async deleteMessage(): Promise<void> {}
  async addReaction(): Promise<void> {}
  async removeReaction(): Promise<void> {}
  async startTyping(): Promise<void> {}
  async fetchMessages() {
    return { messages: [] };
  }
  async fetchThread(threadId: string) {
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      isDM: this.isDM(threadId),
      metadata: {},
    };
  }
  async handleWebhook(): Promise<Response> {
    return new Response("fake adapter has no webhook", { status: 404 });
  }
  parseMessage(raw: Raw): Message<Raw> {
    return this.message("parsed", `${this.name}:room:t`, raw.text, "user-1");
  }
  renderFormatted(content: FormattedContent): string {
    return JSON.stringify(content);
  }
}

function textOf(message: AdapterPostableMessage): string {
  if (typeof message === "object" && message !== null && "markdown" in message) {
    return String((message as { markdown: unknown }).markdown);
  }
  if (typeof message === "object" && message !== null && "raw" in message) {
    return String((message as { raw: unknown }).raw);
  }
  return "";
}
