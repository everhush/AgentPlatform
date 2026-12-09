export interface InboundShape {
  readonly isDirectMessage: boolean;
  readonly isMention: boolean;
}

// Direct messages always get a turn. In groups, a turn starts only when the bot is mentioned,
// unless the bot is configured to answer every group message. Replies to the bot are not a
// trigger yet: the 4.45.0 Discord and WhatsApp adapters do not populate `message.replyTo`.
export function shouldRespond(inbound: InboundShape, requireMention: boolean): boolean {
  if (inbound.isDirectMessage) return true;
  if (!requireMention) return true;
  return inbound.isMention;
}
