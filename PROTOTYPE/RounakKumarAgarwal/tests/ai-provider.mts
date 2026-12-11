// `npm run test:ai-provider`: per-bot AI provider (spec §7.3, issue #17), against PostgreSQL and the
// mock model (`npm run mock-llm`, port 4010). Checks that:
//   - invalid settings, unreachable endpoints and rejected keys are never saved
//   - a saved override is validated, its key is encrypted and never returned
//   - the agent's model calls really go to the bot's endpoint with its model and key
//   - other bots and other tenants are unaffected and cannot read or remove it
//   - rotation, host changes, a failing override (no fallback) and removal behave as specified
import { eq } from "drizzle-orm";
import * as ai from "../agent/lib/ai-provider.js";
import { aiConfig } from "../agent/lib/config.js";
import * as dash from "../agent/lib/dashboard.js";
import { db, getPool, schema } from "../agent/lib/db/client.js";
import { configuredModel } from "../agent/lib/model.js";

const MOCK = "http://localhost:4010";
const run = Date.now().toString(36);
const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => checks.push([name, ok]);

const tenant = await dash.createTenant(`AI provider test ${run}`, `ai-${run}@example.test`);
const bot = await dash.createBot(tenant.id, { name: "Custom model bot" });
const plain = await dash.createBot(tenant.id, { name: "Shared model bot" });
const outsider = await dash.createTenant(`AI outsider ${run}`, `ai-out-${run}@example.test`);

/** One model call exactly as the agent makes it, then what the mock endpoint received. */
async function callModel(botId: string) {
  const stored = await ai.storedAiProvider(tenant.id, botId);
  const model = configuredModel(stored ? ai.toAiConfig(stored) : undefined);
  await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: `hello ${run}` }] }] });
  return (await (await fetch(`${MOCK}/__last`)).json()) as { path: string; model: string | null; auth: string | null };
}

// Invalid settings are refused and nothing is saved.
const badUrl = await ai.saveAiProvider(tenant.id, bot.id, { baseUrl: "ftp://example.test/v1" });
const credsInUrl = await ai.saveAiProvider(tenant.id, bot.id, { baseUrl: "https://user:pw@example.test/v1" });
const unreachable = await ai.saveAiProvider(tenant.id, bot.id, { baseUrl: "http://localhost:4999/v1" });
const badKey = await ai.saveAiProvider(tenant.id, bot.id, { baseUrl: `${MOCK}/custom/v1`, model: "bot-model", apiKey: "bad-key" });
check("non-http(s) base URL rejected", !badUrl.ok);
check("credentials inside the URL rejected", !credsInUrl.ok);
check("unreachable endpoint rejected", !unreachable.ok);
check("endpoint rejecting the key (HTTP 401) rejected", !badKey.ok && /401/.test(badKey.ok ? "" : badKey.error));
check("nothing saved after failed validations", (await ai.getAiProvider(tenant.id, bot.id)) === null);

// A valid override: validated, saved, key encrypted and never returned.
const key1 = `key-one-${run}`;
const saved = await ai.saveAiProvider(tenant.id, bot.id, { baseUrl: `${MOCK}/custom/v1/`, model: "bot-model", apiKey: key1 });
const view = await ai.getAiProvider(tenant.id, bot.id);
const [stored] = await db().select().from(schema.botAiProviders).where(eq(schema.botAiProviders.botId, bot.id));
check("valid endpoint saved after a real test request", saved.ok && view?.baseUrl === `${MOCK}/custom/v1` && view.model === "bot-model");
check("dashboard view says a key is set but never contains it", view?.hasApiKey === true && !JSON.stringify(view).includes(key1));
check("key stored encrypted, not in plain text", !!stored?.apiKeyCiphertext && !stored.apiKeyCiphertext.includes(key1));

// The agent's model calls go to the bot's endpoint, model and key; other bots keep the shared one.
const viaBot = await callModel(bot.id);
check("bot's model calls go to its own endpoint, model and key", viaBot.path === "/custom/v1/chat/completions" && viaBot.model === "bot-model" && viaBot.auth === `Bearer ${key1}`);
const shared = aiConfig();
const viaPlain = await callModel(plain.id);
check("a bot without an override uses CHATBOT_AI_CONFIG", viaPlain.path === `${new URL(shared.base_url).pathname.replace(/\/$/, "")}/chat/completions` && viaPlain.auth !== `Bearer ${key1}`);

// Other tenants can neither see nor remove it.
check("another tenant cannot read the override", (await ai.getAiProvider(outsider.id, bot.id)) === null);
check("another tenant cannot remove the override", !(await ai.removeAiProvider(outsider.id, bot.id)) && (await ai.getAiProvider(tenant.id, bot.id)) !== null);

// Rotation, and the saved key never follows the endpoint to another host.
const key2 = `key-two-${run}`;
const rotated = await ai.saveAiProvider(tenant.id, bot.id, { baseUrl: `${MOCK}/custom/v1`, model: "bot-model", apiKey: key2 });
check("key rotation takes effect on the next model call", rotated.ok && (await callModel(bot.id)).auth === `Bearer ${key2}`);
const kept = await ai.saveAiProvider(tenant.id, bot.id, { baseUrl: `${MOCK}/custom/v1`, model: "other-model" });
check("editing without a new key keeps the saved key", kept.ok && (await callModel(bot.id)).auth === `Bearer ${key2}`);
const moved = await ai.saveAiProvider(tenant.id, bot.id, { baseUrl: "http://127.0.0.1:4010/custom/v1", model: "bot-model" });
check("moving to another host requires the key again", !moved.ok && (await ai.getAiProvider(tenant.id, bot.id))?.baseUrl === `${MOCK}/custom/v1`);
const failingSave = await ai.saveAiProvider(tenant.id, bot.id, { baseUrl: `${MOCK}/fail/v1`, model: "bot-model", apiKey: key2 });
check("a failing endpoint is not activated; the working one stays", !failingSave.ok && (await ai.getAiProvider(tenant.id, bot.id))?.baseUrl === `${MOCK}/custom/v1`);

// The active override stops working (e.g. the provider goes down): the call fails, no fallback.
await db().update(schema.botAiProviders).set({ baseUrl: `${MOCK}/fail/v1` }).where(eq(schema.botAiProviders.botId, bot.id));
let failed = false;
try {
  await callModel(bot.id);
} catch {
  failed = true;
}
const lastSeen = (await (await fetch(`${MOCK}/__last`)).json()) as { path: string };
check("a failing override reports the failure, with no fallback to the shared provider", failed && lastSeen.path === "/fail/v1/chat/completions");

// Removing the override restores the shared configuration.
check("removing the override succeeds", await ai.removeAiProvider(tenant.id, bot.id));
check("after removal the bot uses CHATBOT_AI_CONFIG again", (await ai.storedAiProvider(tenant.id, bot.id)) === null && (await callModel(bot.id)).auth !== `Bearer ${key2}`);

// Clean up the throwaway tenants.
await db().delete(schema.botAiProviders).where(eq(schema.botAiProviders.tenantId, tenant.id));
for (const t of [tenant.id, outsider.id]) {
  await db().delete(schema.tenantMembers).where(eq(schema.tenantMembers.tenantId, t));
  await db().delete(schema.bots).where(eq(schema.bots.tenantId, t));
  await db().delete(schema.tenants).where(eq(schema.tenants.id, t));
}

for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
console.log(`${checks.filter(([, ok]) => ok).length}/${checks.length} passed`);
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
await getPool().end();
