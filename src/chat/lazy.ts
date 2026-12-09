import type { Adapter, ChatInstance, StateAdapter } from "chat";

// `eve build` evaluates agent/channels/*.ts to discover webhook routes, so the module must not
// read credentials or open connections while it is evaluated. These proxies keep the adapter
// names (and so the routes) fixed and create the real object on first use at runtime.

type Anything = Record<string | symbol, unknown>;

function forward(target: Anything, prop: string | symbol) {
  const value = target[prop];
  return typeof value === "function"
    ? (value as (...args: unknown[]) => unknown).bind(target)
    : value;
}

// `create` returns undefined when the platform is not configured: the route then answers 404.
// It may throw (for example for partial configuration); that surfaces at runtime, per request.
export function lazyAdapter(name: string, create: () => Adapter | undefined): Adapter {
  let delegate: Adapter | undefined;
  let chat: ChatInstance | undefined;
  let initialized: Promise<void> | undefined;
  const resolve = () => (delegate ??= create());
  const ready = (target: Adapter) => {
    if (!chat) return Promise.resolve();
    return (initialized ??= target.initialize(chat));
  };
  const handlers: Anything = {
    name,
    async initialize(instance: ChatInstance) {
      chat = instance;
      const target = resolve();
      if (target) await ready(target);
    },
    async handleWebhook(request: Request, options?: Parameters<Adapter["handleWebhook"]>[1]) {
      const target = resolve();
      if (!target) return new Response(`${name} is not configured`, { status: 404 });
      await ready(target);
      return target.handleWebhook(request, options);
    },
  };
  return new Proxy({} as Adapter, {
    get(_, prop) {
      if (prop in handlers) return handlers[prop];
      const target = resolve();
      return target ? forward(target as unknown as Anything, prop) : undefined;
    },
  });
}

// The state adapter connects to PostgreSQL; build it only when the first method is called.
export function lazyState(create: () => StateAdapter): StateAdapter {
  let delegate: StateAdapter | undefined;
  return new Proxy({} as StateAdapter, {
    get(_, prop) {
      if (prop === "then") return undefined;
      delegate ??= create();
      return forward(delegate as unknown as Anything, prop);
    },
  });
}
