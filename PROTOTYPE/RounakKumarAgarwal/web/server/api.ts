// Dashboard APIs. Every handler checks the viewer's role on the server before touching data:
//   member: view the tenant's bots and chat with them
//   admin:  also edit bots, destinations, connections and shared context
//   owner:  also manage members
//   platform admin: every tenant, plus tenant grants and the Users directory
import { Hono, type Context } from "hono";
import { z } from "zod";
import { hasRole, roleIn, type Role } from "../../agent/lib/auth.js";
import * as d from "../../agent/lib/dashboard.js";
import * as ai from "../../agent/lib/ai-provider.js";
import * as sched from "../../agent/lib/scheduler.js";
import * as conn from "../../agent/lib/connection-credentials.js";
import * as vault from "../../agent/lib/vault.js";
import type { Env } from "./index.js";

export const api = new Hono<Env>();

const forbidden = (c: Context) => c.json({ error: "Not allowed" }, 403);

/** Parses a JSON body with a schema; returns null (and the 400 response) when it is invalid. */
async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T> | Response> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  return parsed.success ? parsed.data : c.json({ error: "Invalid input", issues: parsed.error.issues.map((i) => i.message) }, 400);
}

/** Resolves a bot to its tenant and checks the viewer has at least `min` there. */
async function botAccess(c: Context<Env>, min: Role) {
  const botId = c.req.param("botId") ?? "";
  const tenantId = await d.botTenant(botId);
  if (!tenantId || !hasRole(c.get("viewer"), tenantId, min)) return null;
  return { tenantId, botId };
}

/** Who is signed in, and what they may manage. */
api.get("/me", (c) => c.json(c.get("viewer")));

// ---------- Tenants ----------

/** Any signed-in person can register a tenant and becomes its owner. */
api.post("/tenants", async (c) => {
  const input = await body(c, z.object({ name: z.string().trim().min(2).max(80) }));
  if (input instanceof Response) return input;
  const result = await d.registerTenant(input.name, c.get("viewer").email);
  return result.ok ? c.json(result.tenant, 201) : c.json({ error: result.error }, 409);
});

api.get("/tenants/:tenantId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const role = roleIn(c.get("viewer"), tenantId);
  if (!role) return forbidden(c);
  const tenant = await d.tenantById(tenantId);
  if (!tenant) return c.json({ error: "Not found" }, 404);
  return c.json({ ...tenant, role, bots: await d.listBots(tenantId) });
});

api.get("/tenants/:tenantId/members", async (c) => {
  const tenantId = c.req.param("tenantId");
  if (!hasRole(c.get("viewer"), tenantId, "member")) return forbidden(c);
  return c.json(await d.listMembers(tenantId));
});

api.post("/tenants/:tenantId/members", async (c) => {
  const tenantId = c.req.param("tenantId");
  if (!hasRole(c.get("viewer"), tenantId, "owner")) return forbidden(c);
  const input = await body(c, z.object({ email: z.string().trim().email(), role: z.enum(["owner", "admin", "member"]) }));
  if (input instanceof Response) return input;
  await d.addMember(tenantId, input.email, input.role);
  return c.json({ ok: true });
});

api.delete("/tenants/:tenantId/members/:memberId", async (c) => {
  const tenantId = c.req.param("tenantId");
  if (!hasRole(c.get("viewer"), tenantId, "owner")) return forbidden(c);
  const ok = await d.removeMember(tenantId, c.req.param("memberId"));
  return ok ? c.json({ ok }) : c.json({ error: "Member not found, or the last owner" }, 400);
});

api.post("/tenants/:tenantId/bots", async (c) => {
  const tenantId = c.req.param("tenantId");
  if (!hasRole(c.get("viewer"), tenantId, "admin")) return forbidden(c);
  const input = await body(c, z.object({ name: z.string().trim().min(2).max(80), systemInstructions: z.string().max(20000).optional(), timezone: z.string().max(60).optional() }));
  if (input instanceof Response) return input;
  const result = await d.addBot(tenantId, input);
  return result.ok ? c.json(result.bot, 201) : c.json({ error: result.error }, 409);
});

// ---------- One bot ----------

api.get("/bots/:botId", async (c) => {
  const access = await botAccess(c, "member");
  if (!access) return forbidden(c);
  const [bot, tenant, conns, dests, context, requests] = await Promise.all([
    d.botInTenant(access.tenantId, access.botId),
    d.tenantById(access.tenantId),
    d.listConnections(access.tenantId, access.botId),
    d.listDestinations(access.tenantId, access.botId),
    d.listSharedContext(access.tenantId, access.botId),
    d.listRequests(access.tenantId, access.botId),
  ]);
  return c.json({
    bot,
    tenant: { id: tenant?.id, name: tenant?.name, grants: tenant?.grants ?? {} },
    role: roleIn(c.get("viewer"), access.tenantId),
    // The WhatsApp webhook verify token is for admins setting up Meta; members don't get it.
    connections: hasRole(c.get("viewer"), access.tenantId, "admin") ? conns : conns.map((x) => ({ ...x, webhookVerifyToken: null })),
    destinations: dests,
    sharedContext: context,
    requests,
  });
});

api.patch("/bots/:botId", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(
    c,
    z.object({
      name: z.string().trim().min(2).max(80),
      systemInstructions: z.string().max(20000).nullable(),
      timezone: z.string().min(1).max(60),
      requireMention: z.boolean(),
      attachmentsEnabled: z.boolean(),
      voiceInputEnabled: z.boolean(),
      internetAccess: z.boolean(),
    }).partial(),
  );
  if (input instanceof Response) return input;
  const { refused } = await d.editBot(access.tenantId, access.botId, input);
  if (refused.length) return c.json({ error: `Not granted to this tenant: ${refused.join(", ")}` }, 403);
  return c.json({ ok: true });
});

/** Archive (stops answering everywhere, leaves the bot list) or restore. History is kept either way. */
api.post("/bots/:botId/archive", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, z.object({ archived: z.boolean() }));
  if (input instanceof Response) return input;
  await d.setBotArchived(access.tenantId, access.botId, input.archived);
  return c.json({ ok: true, archived: input.archived });
});

api.post("/bots/:botId/destinations", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, z.object({ externalId: z.string().trim().regex(/^[a-z]+:[^:\s]+(:[^\s]+)?$/, "Use a Chat SDK channel id, e.g. discord:<server>:<channel>"), role: z.enum(["provider", "member"]), label: z.string().max(80).optional(), connectionId: z.string().uuid().optional() }));
  if (input instanceof Response) return input;
  const result = await d.addDestination(access.tenantId, access.botId, input);
  return result.ok ? c.json(result) : c.json({ error: result.error }, 400);
});

api.delete("/bots/:botId/destinations/:destinationId", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const ok = await d.removeDestination(access.tenantId, access.botId, c.req.param("destinationId"));
  return ok ? c.json({ ok }) : c.json({ error: "Not found" }, 404);
});

api.post("/bots/:botId/connections/:connectionId/status", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, z.object({ status: z.enum(["active", "revoked"]) }));
  if (input instanceof Response) return input;
  const ok = await d.setConnectionStatus(access.tenantId, access.botId, c.req.param("connectionId"), input.status);
  return ok ? c.json({ ok }) : c.json({ error: "Not found" }, 404);
});

// ---------- Platform identities (admins; credentials are write-only) ----------

const connectionInput = z.discriminatedUnion("platform", [
  z.object({ platform: z.literal("whatsapp"), phoneNumberId: z.string().trim().min(5).max(30), accessToken: z.string().trim().min(10).max(2000), appSecret: z.string().trim().max(200).optional(), emulated: z.boolean().optional() }),
  z.object({ platform: z.literal("discord"), botToken: z.string().trim().min(20).max(200) }),
]);

/** Adds a provider-owned identity after the platform confirms the credentials. */
api.post("/bots/:botId/connections", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, connectionInput);
  if (input instanceof Response) return input;
  const result = await conn.addConnection(access.tenantId, access.botId, input);
  return result.ok ? c.json(result, 201) : c.json({ error: result.error }, 400);
});

/** New credentials for the same identity (rotation). */
api.put("/bots/:botId/connections/:connectionId/credentials", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, connectionInput);
  if (input instanceof Response) return input;
  const result = await conn.rotateConnection(access.tenantId, access.botId, c.req.param("connectionId"), input);
  return result.ok ? c.json(result) : c.json({ error: result.error }, result.error === "Not found" ? 404 : 400);
});

/** A different identity replaces this one; history stays, channels must be linked again. */
api.post("/bots/:botId/connections/:connectionId/replace", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, connectionInput);
  if (input instanceof Response) return input;
  const result = await conn.replaceConnection(access.tenantId, access.botId, c.req.param("connectionId"), input);
  return result.ok ? c.json(result, 201) : c.json({ error: result.error }, result.error === "Not found" ? 404 : 400);
});

/** Revokes the connection and deletes its stored credentials (history stays). */
api.delete("/bots/:botId/connections/:connectionId/credentials", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const ok = await conn.removeCredentials(access.tenantId, access.botId, c.req.param("connectionId"));
  return ok ? c.json({ ok }) : c.json({ error: "Not found" }, 404);
});

api.post("/bots/:botId/context", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, z.object({ content: z.string().trim().min(3).max(4000), validUntil: z.string().datetime({ offset: true }).nullable().optional() }));
  if (input instanceof Response) return input;
  await d.addSharedContext(access.tenantId, access.botId, input.content, input.validUntil ? new Date(input.validUntil) : null);
  return c.json({ ok: true }, 201);
});

api.delete("/bots/:botId/context/:contextId", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const ok = await d.retireSharedContext(access.tenantId, access.botId, c.req.param("contextId"));
  return ok ? c.json({ ok }) : c.json({ error: "Not found" }, 404);
});

// ---------- Secret vault (admins; values are write-only) ----------

api.get("/bots/:botId/secrets", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  return c.json(await vault.listSecrets(access.tenantId, access.botId));
});

api.post("/bots/:botId/secrets", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, z.object({ assignments: z.string().min(3).max(20000), destinationIds: z.array(z.string().uuid()).nullable() }));
  if (input instanceof Response) return input;
  const { entries, errors } = vault.parseAssignments(input.assignments);
  if (errors.length || entries.length === 0) return c.json({ error: errors[0] ?? "No NAME=value lines" }, 400);
  const result = await vault.saveSecrets(access.tenantId, access.botId, entries, input.destinationIds);
  return result.ok ? c.json(result) : c.json({ error: result.error }, 400);
});

api.delete("/bots/:botId/secrets/:secretId", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const ok = await vault.removeSecret(access.tenantId, access.botId, c.req.param("secretId"));
  return ok ? c.json({ ok }) : c.json({ error: "Not found" }, 404);
});

// ---------- Schedules (spec §5.1): members see them, admins manage them ----------

const scheduleInput = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(4000),
  destinationId: z.string().uuid(),
  kind: z.enum(["once", "calendar", "interval", "event"]),
  timezone: z.string().max(60).optional(),
  localRunAt: z.string().max(16).optional(),
  calendar: z.object({
    freq: z.enum(["daily", "weekly", "monthly", "yearly"]),
    time: z.string().max(5),
    weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    dayOfMonth: z.number().int().min(1).max(31).optional(),
    month: z.number().int().min(1).max(12).optional(),
  }).optional(),
  intervalSeconds: z.number().int().positive().max(366 * 86400).optional(),
  eventType: z.enum(sched.EVENT_TYPES).optional(),
  missedRunPolicy: z.enum(["run_once", "skip"]).optional(),
});

api.get("/bots/:botId/schedules", async (c) => {
  const access = await botAccess(c, "member");
  if (!access) return forbidden(c);
  const [schedules, usage] = await Promise.all([sched.listSchedules(access.tenantId, access.botId), sched.scheduleUsage(access.tenantId, access.botId)]);
  return c.json({ schedules, usage, eventTypes: sched.EVENT_TYPES });
});

api.post("/bots/:botId/schedules", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, scheduleInput);
  if (input instanceof Response) return input;
  const result = await sched.createSchedule(access.tenantId, access.botId, input, c.get("viewer").email);
  return result.ok ? c.json(result.schedule, 201) : c.json({ error: result.error }, 400);
});

api.put("/bots/:botId/schedules/:scheduleId", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, scheduleInput);
  if (input instanceof Response) return input;
  const result = await sched.updateSchedule(access.tenantId, access.botId, c.req.param("scheduleId"), input);
  return result.ok ? c.json(result) : c.json({ error: result.error }, result.error === "Not found" ? 404 : 400);
});

api.post("/bots/:botId/schedules/:scheduleId/status", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, z.object({ status: z.enum(["active", "paused", "deactivated"]) }));
  if (input instanceof Response) return input;
  const result = await sched.setScheduleStatus(access.tenantId, access.botId, c.req.param("scheduleId"), input.status);
  return result.ok ? c.json(result) : c.json({ error: result.error }, result.error === "Not found" ? 404 : 400);
});

/** Tenant-wide schedule limits, only when the platform admin granted schedule overrides. */
api.put("/tenants/:tenantId/schedule-limits", async (c) => {
  const tenantId = c.req.param("tenantId");
  if (!hasRole(c.get("viewer"), tenantId, "admin")) return forbidden(c);
  const input = await body(c, z.object({ maxActivePerBot: z.number().int().min(0).max(100000).nullable(), minIntervalSeconds: z.number().int().min(0).max(366 * 86400).nullable() }));
  if (input instanceof Response) return input;
  const result = await sched.setTenantScheduleLimits(tenantId, input);
  return result.ok ? c.json(result) : c.json({ error: result.error }, 403);
});

// ---------- Per-bot AI provider (admins; the API key is write-only) ----------

/** The bot's override, or null when it uses the deployment's shared AI configuration. */
api.get("/bots/:botId/ai-provider", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  return c.json({ provider: await ai.getAiProvider(access.tenantId, access.botId) });
});

/** Validates the endpoint with a real request, then saves it. apiKey: omit to keep, null to remove. */
api.put("/bots/:botId/ai-provider", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const input = await body(c, z.object({
    baseUrl: z.string().trim().min(8).max(500),
    model: z.string().trim().max(200).nullable().optional(),
    apiKey: z.string().max(4000).nullable().optional(),
  }));
  if (input instanceof Response) return input;
  const result = await ai.saveAiProvider(access.tenantId, access.botId, input);
  return result.ok ? c.json({ provider: result.provider }) : c.json({ error: result.error }, 400);
});

/** Removes the override: the bot goes back to the shared configuration. */
api.delete("/bots/:botId/ai-provider", async (c) => {
  const access = await botAccess(c, "admin");
  if (!access) return forbidden(c);
  const ok = await ai.removeAiProvider(access.tenantId, access.botId);
  return ok ? c.json({ ok }) : c.json({ error: "This bot already uses the shared configuration" }, 404);
});

// ---------- Chat view history (your own conversations only) ----------

api.get("/bots/:botId/chats", async (c) => {
  const access = await botAccess(c, "member");
  if (!access) return forbidden(c);
  return c.json(await d.webConversations(access.tenantId, access.botId, c.get("viewer").userId));
});

api.get("/bots/:botId/chats/:conversationKey", async (c) => {
  const access = await botAccess(c, "member");
  if (!access) return forbidden(c);
  return c.json(await d.webTranscript(access.tenantId, access.botId, c.get("viewer").userId, c.req.param("conversationKey")));
});

// ---------- Platform administration ----------

const admin = new Hono<Env>();
admin.use("*", async (c, next) => (c.get("viewer").isPlatformAdmin ? next() : forbidden(c)));

admin.get("/tenants", async (c) => c.json(await d.listAllTenants()));

admin.put("/tenants/:tenantId/grants", async (c) => {
  const input = await body(c, z.object({ attachments: z.boolean(), voiceInput: z.boolean(), internet: z.boolean(), scheduleOverrides: z.boolean() }));
  if (input instanceof Response) return input;
  const ok = await d.setTenantGrants(c.req.param("tenantId"), input);
  return ok ? c.json({ ok }) : c.json({ error: "Not found" }, 404);
});

admin.get("/users", async (c) => {
  const q = c.req.query();
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(100, Math.max(5, Number(q.pageSize) || 25));
  const tenantId = q.tenantId && /^[0-9a-f-]{36}$/.test(q.tenantId) ? q.tenantId : undefined;
  const role = ["owner", "admin", "member"].includes(q.role ?? "") ? q.role : undefined;
  const result = await d.listUsers({ search: q.search?.trim() || undefined, tenantId, role, page, pageSize });
  return c.json({ ...result, page, pageSize });
});

api.route("/admin", admin);
