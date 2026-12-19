export interface InboundShape {
  readonly isDirectMessage: boolean;
  readonly isMention: boolean;
}

// DMs always get a turn. Groups need a mention unless the bot answers every message. Replies are
// not a trigger: the 4.45.0 Discord and WhatsApp adapters do not populate `message.replyTo`.
export function shouldRespond(inbound: InboundShape, requireMention: boolean): boolean {
  if (inbound.isDirectMessage) return true;
  if (!requireMention) return true;
  return inbound.isMention;
}
