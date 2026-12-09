export interface InboundShape {
  readonly isDirectMessage: boolean;
  readonly isMention: boolean;
  readonly isReplyToBot: boolean;
}

// Direct messages always get a turn. In groups, a turn starts only when the bot is mentioned or
// replied to, unless the bot is configured to answer every group message.
export function shouldRespond(inbound: InboundShape, requireMention: boolean): boolean {
  if (inbound.isDirectMessage) return true;
  if (!requireMention) return true;
  return inbound.isMention || inbound.isReplyToBot;
}
