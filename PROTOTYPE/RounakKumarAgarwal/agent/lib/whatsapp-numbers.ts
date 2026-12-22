// One WhatsApp adapter, many providers' numbers (spec §2.1, issue #3).
// Every WhatsApp thread id carries the business number it belongs to
// ("whatsapp:<phone number id>:<user>"), so the adapter can use that number's own credentials
// for each call: an AsyncLocalStorage context holds the token and app secret while a call runs.
// - Outbound: credentials of the thread's number; a revoked or replaced number is refused.
// - Inbound: Meta calls `/eve/v1/whatsapp?connection=<id>`; that connection's app secret checks
//   the signature, its verify token answers Meta's setup challenge, and the payload may only
//   contain that connection's number (so one provider can't post messages "from" another's).
// - Only a tenant's stored credentials are used. A number without them, a revoked or replaced
//   number, or a webhook without `?connection=` is refused: the platform has no WhatsApp account
//   or credentials of its own to fall back to.
// Changes made in the dashboard apply on the next call; no restart is needed.
import { AsyncLocalStorage } from "node:async_hooks";
import type { WhatsAppAdapter } from "@chat-adapter/whatsapp";
import { whatsappCredentialsByConnection, whatsappCredentialsByNumber } from "./connection-credentials.js";

interface Creds {
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  graphApiUrl: string;
}

const current = new AsyncLocalStorage<Creds>();

/** Methods whose first argument is a WhatsApp thread id: each runs with that number's credentials. */
const THREAD_METHODS = [
  "postMessage", "send", "reply", "stream", "editMessage", "deleteMessage", "addReaction", "removeReaction",
  "startTyping", "fetchThread", "fetchMessages", "markAsRead", "sendTemplate",
] as const;

const numberOf = (threadId: unknown) => (typeof threadId === "string" && threadId.startsWith("whatsapp:") ? threadId.split(":")[1] ?? null : null);

/** Phone number ids a webhook payload claims to be for. */
function payloadNumbers(body: string): Set<string> | null {
  try {
    const payload = JSON.parse(body) as { entry?: { changes?: { value?: { metadata?: { phone_number_id?: string } } }[] }[] };
    const ids = new Set<string>();
    for (const entry of payload.entry ?? []) for (const change of entry.changes ?? []) {
      const id = change.value?.metadata?.phone_number_id;
      if (id) ids.add(id);
    }
    return ids;
  } catch {
    return null; // not JSON: the adapter itself answers 400
  }
}

export function serveManyNumbers<T extends WhatsAppAdapter>(adapter: T): T {
  const target = adapter as unknown as Record<string, unknown>;
  // Credentials exist only inside a call for one connection. Outside one they are empty, so the
  // adapter can neither sign requests nor accept webhooks.
  for (const field of ["accessToken", "appSecret", "verifyToken"] as const) {
    Object.defineProperty(adapter, field, { configurable: true, get: () => current.getStore()?.[field] ?? "", set: () => undefined });
  }
  // Meta's Graph API, or the deployment's emulator for an emulated connection (same calls).
  const defaultGraph = target.graphApiUrl as string;
  Object.defineProperty(adapter, "graphApiUrl", { configurable: true, get: () => current.getStore()?.graphApiUrl || defaultGraph, set: () => undefined });

  for (const name of THREAD_METHODS) {
    const original = target[name];
    if (typeof original !== "function") continue;
    target[name] = async (...args: unknown[]) => {
      const number = numberOf(args[0]);
      const stored = number ? await whatsappCredentialsByNumber(number) : null;
      if (!stored?.active) throw new Error(`WhatsApp number ${number ?? "(none)"} is not an active connection with stored credentials`);
      return current.run({ accessToken: stored.accessToken, appSecret: stored.appSecret, verifyToken: stored.verifyToken ?? "", graphApiUrl: stored.graphApiUrl }, () => original.apply(adapter, args));
    };
  }

  const handleWebhook = adapter.handleWebhook.bind(adapter);
  adapter.handleWebhook = async (request, options) => {
    const connectionId = new URL(request.url).searchParams.get("connection");
    const stored = connectionId ? await whatsappCredentialsByConnection(connectionId) : null;
    if (!stored) return new Response("Unknown connection: use the webhook URL shown for this number in the dashboard", { status: 404 });
    if (!stored.active) {
      // Revoked or replaced: stop accepting events. 200 so Meta doesn't keep retrying.
      return request.method === "GET" ? new Response("Connection is not active", { status: 403 }) : new Response("ignored", { status: 200 });
    }
    if (request.method !== "GET") {
      const numbers = payloadNumbers(await request.clone().text());
      if (numbers && [...numbers].some((n) => n !== stored.phoneNumberId)) return new Response("Payload is for a different number", { status: 403 });
    }
    return current.run({ accessToken: stored.accessToken, appSecret: stored.appSecret, verifyToken: stored.verifyToken ?? "", graphApiUrl: stored.graphApiUrl }, () => handleWebhook(request, options));
  };
  return adapter;
}
