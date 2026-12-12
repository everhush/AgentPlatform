// `npm run test:archive`: tenant/bot naming and bot archiving, against PostgreSQL. Checks that:
//   - a person can't register two tenants with the same name (case-insensitive); others can
//   - a tenant can't have two bots with the same name
//   - an archived bot answers nothing (no scope on any platform) and keeps all its data
//   - restoring brings it back unchanged
import { eq } from "drizzle-orm";
import * as dash from "../agent/lib/dashboard.js";
import { db, getPool, schema } from "../agent/lib/db/client.js";
import { recordMessage, scopeForAdapter, searchConversation, upsertConversation } from "../agent/lib/repo.js";

const run = Date.now().toString(36);
const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => checks.push([name, ok]);
const me = `arch-${run}@example.test`;

const first = await dash.registerTenant(`Archive Org ${run}`, me);
const again = await dash.registerTenant(`  archive org ${run.toUpperCase()} `, me);
const someoneElse = await dash.registerTenant(`Archive Org ${run}`, `other-${run}@example.test`);
check("a person can register a tenant", first.ok);
check("the same person can't register a second tenant with the same name", !again.ok);
check("another person may use the same name", someoneElse.ok);
const tenantId = first.ok ? first.tenant.id : "";

const bot1 = await dash.addBot(tenantId, { name: "Front Desk" });
const dupBot = await dash.addBot(tenantId, { name: "front desk " });
check("a bot can be created", bot1.ok);
check("a second bot with the same name is refused", !dupBot.ok);
const botId = bot1.ok ? bot1.bot.id : "";

// Give the bot a platform identity and some history.
const identity = `arch-discord-${run}`;
const [conn] = await db().insert(schema.connections).values({ tenantId, botId, platform: `test-${run}`, adapterName: `test-${run}`, externalIdentity: identity, credentialRef: "test" }).returning();
const owner = { tenantId, botId, connectionId: conn.id };
const conv = await upsertConversation(owner, `test-${run}`, `test-${run}:chan:1`, "dm");
await recordMessage({ scope: { tenantId, botId, conversationId: conv.id }, role: "user", text: `archived history ${run}` });
check("before archiving, the bot answers on its platform", (await scopeForAdapter(`test-${run}`))?.botId === botId);

await dash.setBotArchived(tenantId, botId, true);
check("an archived bot answers nothing on its platform", (await scopeForAdapter(`test-${run}`)) === null);
check("archiving keeps the bot's history", (await searchConversation({ tenantId, botId, conversationId: conv.id }, "archived history", 5, 0)).length === 1);
check("another tenant can't restore it", !(await dash.setBotArchived(someoneElse.ok ? someoneElse.tenant.id : "", botId, false)));

await dash.setBotArchived(tenantId, botId, false);
check("restoring brings it back", (await scopeForAdapter(`test-${run}`))?.botId === botId);

// Clean up.
await db().delete(schema.messages).where(eq(schema.messages.tenantId, tenantId));
await db().delete(schema.conversations).where(eq(schema.conversations.tenantId, tenantId));
await db().delete(schema.participants).where(eq(schema.participants.tenantId, tenantId));
await db().delete(schema.connections).where(eq(schema.connections.tenantId, tenantId));
for (const t of [tenantId, someoneElse.ok ? someoneElse.tenant.id : ""]) {
  if (!t) continue;
  await db().delete(schema.bots).where(eq(schema.bots.tenantId, t));
  await db().delete(schema.tenantMembers).where(eq(schema.tenantMembers.tenantId, t));
  await db().delete(schema.tenants).where(eq(schema.tenants.id, t));
}

for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
console.log(`${checks.filter(([, ok]) => ok).length}/${checks.length} passed`);
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
await getPool().end();
