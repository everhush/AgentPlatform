// What each messaging platform can do through its Chat SDK adapter. Entries come from the adapter
// package documentation and type definitions (see docs/research-notes.md); none was exercised
// against a live platform. Unsupported operations fail with an explicit error, never silently.

export type Platform = "discord" | "whatsapp";

export const capabilityNames = [
  "directMessages",
  "groups",
  "mentions",
  "replies",
  "threads",
  "edits",
  "outboundInitiation",
] as const;
export type Capability = (typeof capabilityNames)[number];

export interface CapabilityRecord {
  readonly supported: boolean;
  readonly note: string;
}

export type CapabilitySet = Readonly<Record<Capability, CapabilityRecord>>;

const yes = (note: string): CapabilityRecord => ({ supported: true, note });
const no = (note: string): CapabilityRecord => ({ supported: false, note });

export const platformCapabilities: Readonly<Record<Platform, CapabilitySet>> = {
  discord: {
    directMessages: yes("Delivered over the Gateway; needs the Message Content intent."),
    groups: yes("Server channels the bot can read, delivered over the Gateway."),
    mentions: yes("User mentions, and role mentions when role ids are configured."),
    replies: yes(
      "The 4.45.0 adapter does not populate message.replyTo; reading a reply reference needs raw-payload parsing, planned for the history and reply-reference PR.",
    ),
    threads: yes("Discord threads are separate adapter threads."),
    edits: yes("Messages can be edited."),
    outboundInitiation: yes("The bot can post to a channel or open a DM."),
  },
  whatsapp: {
    directMessages: yes("1:1 conversations with the business number."),
    groups: no("The Cloud API adapter models only 1:1 conversations."),
    mentions: no("There are no mentions in 1:1 conversations."),
    replies: yes(
      "The 4.45.0 adapter does not populate message.replyTo; reading a reply reference needs raw-payload parsing, planned for the history and reply-reference PR.",
    ),
    threads: no("There are no threads."),
    edits: no("WhatsApp cannot edit or delete sent messages."),
    outboundInitiation: no(
      "Free-form text only within 24 hours of the user's last message; otherwise approved templates, which this application does not send.",
    ),
  },
};

export class UnsupportedCapabilityError extends Error {
  readonly code = "UNSUPPORTED_CAPABILITY";
  constructor(
    readonly platform: Platform,
    readonly capability: Capability,
    reason: string,
  ) {
    super(`${platform} does not support ${capability}: ${reason}`);
    this.name = "UnsupportedCapabilityError";
  }
}

export function isPlatform(value: string): value is Platform {
  return Object.hasOwn(platformCapabilities, value);
}

export function supports(platform: Platform, capability: Capability): boolean {
  return platformCapabilities[platform][capability].supported;
}

export function requireCapability(platform: Platform, capability: Capability): void {
  const record = platformCapabilities[platform][capability];
  if (!record.supported) throw new UnsupportedCapabilityError(platform, capability, record.note);
}
