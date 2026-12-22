// `npm run test:team-replies`: a team member's reply is linked to the request it answers by the
// platform (the bot's handoff message id), not left to the model. Needs PostgreSQL.
import { eq } from "drizzle-orm";
import * as dash from "../agent/lib/dashboard.js";
import { db, getPool, schema } from "../agent/lib/db/client.js";
import * as repo from "../agent/lib/repo.js";

const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => checks.push([name, ok]);
const run = Date.now().toString(36);

const tenant = await dash.createTenant(`Replies ${run}`, `replies-${run}@example.test`);
const bot = await dash.createBot(tenant.id, { name: "Replies bot" });
const other = await dash.createBot(tenant.id, { name: "Other bot" });
const [conn] = await db().insert(schema.connections).values({ tenantId: tenant.id, botId: bot.id, platform: "test", adapterName: `test-${run}`, externalIdentity: `t-${run}`, credentialRef: "none" }).returning();
const scope = { tenantId: tenant.id, botId: bot.id, connectionId: conn.id };
const asker = await repo.upsertParticipant(scope, "asker", "Asker");
const team = await repo.upsertParticipant(scope, "team", "Team member");
const origin = await repo.upsertConversation(scope, "whatsapp", `whatsapp:1:${run}`, "dm");
const teamChannel = await repo.upsertConversation(scope, "discord", `discord:a~s:${run}`, "provider_group");
const request = await repo.openInteraction({ ...scope, conversationId: origin.id, adapterThreadId: origin.adapterThreadId, requesterId: asker.id, summary: "When are results out?", sharedContext: null });
await repo.setProviderPost(request.id, "discord:s:c", `handoff-${run}`);

// The team member replies to the handoff; the bot answers in a thread started from that reply,
// and the team member writes again inside the thread (its id is the reply's message id).
await repo.recordMessage({ scope: { ...scope, conversationId: teamChannel.id }, role: "provider", participantId: team.id, externalMessageId: `reply-${run}`, replyToExternalId: `handoff-${run}`, text: "In May" });

check("a direct reply to the handoff message is linked to its request", (await repo.interactionForTeamReply(scope, [`handoff-${run}`]))?.id === request.id);
const viaThread = await repo.withEarlierReplies(scope, [`reply-${run}`]);
check("a message in the thread started from that reply is followed back to the handoff", viaThread.includes(`handoff-${run}`));
check("and linked to the same request", (await repo.interactionForTeamReply(scope, viaThread))?.id === request.id);
check("an unrelated message is linked to nothing", (await repo.interactionForTeamReply(scope, await repo.withEarlierReplies(scope, [`nothing-${run}`]))) === null);
check("another bot never sees this bot's request", (await repo.interactionForTeamReply({ tenantId: tenant.id, botId: other.id }, [`handoff-${run}`])) === null);

const s = schema;
await db().delete(s.interactions).where(eq(s.interactions.tenantId, tenant.id));
for (const t of [s.messages, s.conversations, s.participants, s.connections, s.tenantMembers, s.bots] as const) await db().delete(t).where(eq((t as typeof s.bots).tenantId, tenant.id));
await db().delete(s.tenants).where(eq(s.tenants.id, tenant.id));

for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
console.log(`${checks.filter(([, ok]) => ok).length}/${checks.length} passed`);
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
await getPool().end();
