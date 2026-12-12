// One WhatsApp adapter, many providers' numbers (spec §2.1, issue #3).
// Every WhatsApp thread id carries the business number it belongs to
// ("whatsapp:<phone number id>:<user>"), so the adapter can use that number's own credentials
// for each call: an AsyncLocalStorage context holds the token and app secret while a call runs.
// - Outbound: credentials of the thread's number; a revoked or replaced number is refused.
// - Inbound: Meta calls `/eve/v1/whatsapp?connection=<id>`; that connection's app secret checks
//   the signature, its verify token answers Meta's setup challenge, and the payload may only
//   contain that connection's number (so one provider can't post messages "from" another's).
// - Numbers without stored credentials keep using the deployment's WHATSAPP_* environment.
// Changes made in the dashboard apply on the next call; no restart is needed.
import { AsyncLocalStorage } from "node:async_hooks";
import type { WhatsAppAdapter } from "@chat-adapter/whatsapp";
import { whatsappCredentialsByConnection, whatsappCredentialsByNumber } from "./connection-credentials.js";

interface Creds {
  accessToken: string;
  appSecret: string;
  verifyToken: string;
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

export function serveManyNumbers<T extends WhatsAppAdapter>(adapter: T, deploymentNumber: string): T {
  const target = adapter as unknown as Record<string, unknown>;
  // The constructor stored the deployment's credentials; keep them as the default and read the
  // current call's credentials first.
  for (const field of ["accessToken", "appSecret", "verifyToken"] as const) {
    let fallback = target[field] as string;
    Object.defineProperty(adapter, field, {
      configurable: true,
      get: () => current.getStore()?.[field] ?? fallback,
      set: (v: string) => {
        fallback = v;
      },
    });
  }

  for (const name of THREAD_METHODS) {
    const original = target[name];
    if (typeof original !== "function") continue;
    target[name] = async (...args: unknown[]) => {
      const number = numberOf(args[0]);
      const stored = number ? await whatsappCredentialsByNumber(number) : null;
      if (!stored) return original.apply(adapter, args);
      if (!stored.active) throw new Error(`WhatsApp number ${number} is not active for any bot (revoked or replaced)`);
      return current.run({ accessToken: stored.accessToken, appSecret: stored.appSecret, verifyToken: stored.verifyToken ?? "" }, () => original.apply(adapter, args));
    };
  }

  const handleWebhook = adapter.handleWebhook.bind(adapter);
  adapter.handleWebhook = async (request, options) => {
    const connectionId = new URL(request.url).searchParams.get("connection");
    const stored = connectionId ? await whatsappCredentialsByConnection(connectionId) : null;
    if (connectionId && !stored) return new Response("Unknown connection", { status: 404 });
    if (stored && !stored.active) {
      // Revoked or replaced: stop accepting events. 200 so Meta doesn't keep retrying.
      return request.method === "GET" ? new Response("Connection is not active", { status: 403 }) : new Response("ignored", { status: 200 });
    }
    if (request.method !== "GET") {
      const numbers = payloadNumbers(await request.clone().text());
      const allowed = stored ? stored.phoneNumberId : deploymentNumber;
      if (numbers && [...numbers].some((n) => n !== allowed)) return new Response("Payload is for a different number", { status: 403 });
    }
    if (!stored) return handleWebhook(request, options);
    return current.run({ accessToken: stored.accessToken, appSecret: stored.appSecret, verifyToken: stored.verifyToken ?? "" }, () => handleWebhook(request, options));
  };
  return adapter;
}
