// Durable scheduler (spec §5.1, issue #21). Schedules and every run live in PostgreSQL; nothing
// relies on an in-memory timer, a session or a connected client.
// - Kinds: once (a local date/time), calendar (daily/weekly/monthly/yearly at a local time),
//   interval (every N seconds), event (when a question is handed to the team or answered).
// - A run invokes the owning bot's EVE agent with the stored prompt, in one of the bot's linked
//   channels, so the run uses that bot's instructions, context and tools; the reply is posted there.
// - Limits (§7.3): CHATBOT_MAX_ACTIVE_SCHEDULES per bot (tenant override only when the platform
//   admin grants scheduleOverrides), CHATBOT_MAX_TOTAL_ACTIVE_SCHEDULES across the deployment, and
//   CHATBOT_MIN_SCHEDULE_INTERVAL_SECONDS for recurring cadence. Checked atomically (advisory lock)
//   on create, edit, activate and resume. Paused, deactivated and completed schedules don't count.
// - tick() is called every minute by agent/schedules/dispatcher.ts. It turns due schedules into
//   run rows (unique per due time, so never twice), applies the missed-run policy after downtime,
//   claims runs with a lease (fairly: a few per tenant per tick), skips overlapping runs, rechecks
//   authorization and state, retries failures with backoff (3 attempts), and recovers runs whose
//   worker died. A worker whose lease was taken over can't write its result (fencing).
import { and, eq, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { db, schema } from "./db/client.js";
import type { CalendarRule } from "./db/schema.js";
import { threadIdForDestination } from "./discord-apps.js";
import { conversationForThread, upsertParticipant } from "./repo.js";
import { calendarMinGapSeconds, isValidTimeZone, nextCalendarRun, nextIntervalRun, zonedTime } from "./schedule-time.js";
import { turnAuth, type TurnAuth } from "./turn-auth.js";

const { schedules, scheduleRuns, bots, tenants, destinations, connections, interactions } = schema;

export type ScheduleKind = "once" | "calendar" | "interval" | "event";
export const EVENT_TYPES = ["request_opened", "request_answered"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface ScheduleInput {
  name: string;
  prompt: string;
  destinationId: string;
  kind: ScheduleKind;
  timezone?: string;
  localRunAt?: string; // once: "YYYY-MM-DDTHH:MM" in the schedule's timezone
  calendar?: CalendarRule;
  intervalSeconds?: number;
  eventType?: EventType;
  missedRunPolicy?: "run_once" | "skip";
}

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };
type Row = typeof schedules.$inferSelect;

const MISSED_GRACE_MS = 2 * 60_000;
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];
const LEASE_MS = 5 * 60_000;
const num = (v: string | undefined, fallback: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : fallback);

/** The limits that apply to one tenant's bots. */
export async function effectiveLimits(tenantId: string) {
  const [t] = await db().select({ grants: tenants.grants, limits: tenants.scheduleLimits }).from(tenants).where(eq(tenants.id, tenantId));
  const override = t?.grants?.scheduleOverrides ? t.limits : {};
  return {
    maxActivePerBot: override.maxActivePerBot ?? num(process.env.CHATBOT_MAX_ACTIVE_SCHEDULES, 100),
    maxTotalActive: num(process.env.CHATBOT_MAX_TOTAL_ACTIVE_SCHEDULES, 1000), // tenants can't raise this
    minIntervalSeconds: override.minIntervalSeconds ?? num(process.env.CHATBOT_MIN_SCHEDULE_INTERVAL_SECONDS, 0),
  };
}

/** Tenant-wide overrides; refused unless the platform admin granted scheduleOverrides. */
export async function setTenantScheduleLimits(tenantId: string, limits: { maxActivePerBot?: number | null; minIntervalSeconds?: number | null }): Promise<Result> {
  const [t] = await db().select({ grants: tenants.grants }).from(tenants).where(eq(tenants.id, tenantId));
  if (!t?.grants?.scheduleOverrides) return { ok: false, error: "Schedule limit overrides are not granted to this tenant" };
  const clean: { maxActivePerBot?: number; minIntervalSeconds?: number } = {};
  if (limits.maxActivePerBot != null) clean.maxActivePerBot = limits.maxActivePerBot;
  if (limits.minIntervalSeconds != null) clean.minIntervalSeconds = limits.minIntervalSeconds;
  await db().update(tenants).set({ scheduleLimits: clean }).where(eq(tenants.id, tenantId));
  return { ok: true };
}

function parseLocal(value: string | undefined): [number, number, number, number, number] | null {
  const m = value?.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])] : null;
}

/** When a schedule runs next, strictly after `after` (null: no more runs, or event-triggered). */
export function nextRun(s: Pick<Row, "kind" | "timezone" | "runAt" | "calendar" | "intervalSeconds" | "anchorAt">, after: Date): Date | null {
  switch (s.kind) {
    case "once":
      return s.runAt && s.runAt.getTime() > after.getTime() ? s.runAt : null;
    case "calendar":
      return s.calendar ? nextCalendarRun(s.calendar, s.timezone, after) : null;
    case "interval":
      return s.anchorAt && s.intervalSeconds ? nextIntervalRun(s.anchorAt, s.intervalSeconds, after) : null;
    default:
      return null;
  }
}

/** Checks the input and turns it into the timing columns. */
async function timing(tenantId: string, botId: string, input: ScheduleInput, now: Date, minIntervalSeconds: number) {
  if (!input.name.trim() || !input.prompt.trim()) return { ok: false as const, error: "Name and task are required" };
  const tz = input.timezone || "UTC";
  if (!isValidTimeZone(tz)) return { ok: false as const, error: `Unknown timezone "${tz}"` };
  const [dest] = await db().select({ id: destinations.id }).from(destinations).where(and(eq(destinations.id, input.destinationId), eq(destinations.tenantId, tenantId), eq(destinations.botId, botId)));
  if (!dest) return { ok: false as const, error: "Choose one of this bot's linked channels for the results" };
  const base = { timezone: tz, runAt: null as Date | null, calendar: null as CalendarRule | null, intervalSeconds: null as number | null, anchorAt: null as Date | null, eventType: null as string | null };
  if (input.kind === "once") {
    const p = parseLocal(input.localRunAt);
    if (!p) return { ok: false as const, error: "Give the date and time as YYYY-MM-DDTHH:MM" };
    const runAt = zonedTime(...p, tz);
    if (runAt.getTime() <= now.getTime()) return { ok: false as const, error: "That time has already passed" };
    return { ok: true as const, cols: { ...base, runAt } };
  }
  if (input.kind === "calendar") {
    const r = input.calendar;
    if (!r || !/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time)) return { ok: false as const, error: "Give the time as HH:MM" };
    if (r.freq === "weekly" && !(r.weekdays?.length && r.weekdays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6))) return { ok: false as const, error: "Pick at least one weekday" };
    if ((r.freq === "monthly" || r.freq === "yearly") && !(Number.isInteger(r.dayOfMonth) && r.dayOfMonth! >= 1 && r.dayOfMonth! <= 31)) return { ok: false as const, error: "Day of month must be 1–31" };
    if (r.freq === "yearly" && !(Number.isInteger(r.month) && r.month! >= 1 && r.month! <= 12)) return { ok: false as const, error: "Month must be 1–12" };
    if (calendarMinGapSeconds(r) < minIntervalSeconds) return { ok: false as const, error: `Runs would be closer together than this bot's minimum interval (${minIntervalSeconds} s)` };
    return { ok: true as const, cols: { ...base, calendar: { freq: r.freq, time: r.time, ...(r.weekdays ? { weekdays: [...new Set(r.weekdays)].sort() } : {}), ...(r.dayOfMonth ? { dayOfMonth: r.dayOfMonth } : {}), ...(r.month ? { month: r.month } : {}) } } };
  }
  if (input.kind === "interval") {
    const s = input.intervalSeconds ?? 0;
    if (!Number.isInteger(s) || s < 60) return { ok: false as const, error: "The interval must be at least 60 seconds" };
    if (s < minIntervalSeconds) return { ok: false as const, error: `The interval is shorter than this bot's minimum (${minIntervalSeconds} s)` };
    return { ok: true as const, cols: { ...base, intervalSeconds: s, anchorAt: new Date(Math.ceil(now.getTime() / 60_000) * 60_000) } };
  }
  if (input.kind === "event") {
    if (!EVENT_TYPES.includes(input.eventType as EventType)) return { ok: false as const, error: `Event must be one of: ${EVENT_TYPES.join(", ")}` };
    return { ok: true as const, cols: { ...base, eventType: input.eventType! } };
  }
  return { ok: false as const, error: "Unknown schedule kind" };
}

type Tx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];

/** Both limits, checked under one deployment-wide lock so concurrent requests can't overshoot. */
async function checkLimits(tx: Tx, tenantId: string, botId: string, excludeId?: string): Promise<string | null> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('chatbot-schedules-limit'))`);
  const limits = await effectiveLimits(tenantId);
  const notThis = excludeId ? [ne(schedules.id, excludeId)] : [];
  const [{ forBot }] = await tx.select({ forBot: sql<number>`count(*)::int` }).from(schedules).where(and(eq(schedules.botId, botId), eq(schedules.status, "active"), ...notThis));
  const [{ total }] = await tx.select({ total: sql<number>`count(*)::int` }).from(schedules).where(and(eq(schedules.status, "active"), ...notThis));
  if (forBot >= limits.maxActivePerBot) return `This bot already has ${forBot} active schedules (limit ${limits.maxActivePerBot}). Pause or deactivate one first.`;
  if (total >= limits.maxTotalActive) return `The platform has reached its limit of ${limits.maxTotalActive} active schedules.`;
  return null;
}

export async function createSchedule(tenantId: string, botId: string, input: ScheduleInput, createdBy: string, now = new Date()): Promise<Result<{ schedule: Row }>> {
  const limits = await effectiveLimits(tenantId);
  const t = await timing(tenantId, botId, input, now, limits.minIntervalSeconds);
  if (!t.ok) return t;
  return db().transaction(async (tx) => {
    const over = await checkLimits(tx, tenantId, botId);
    if (over) return { ok: false as const, error: over };
    const draft = { kind: input.kind, ...t.cols };
    const [row] = await tx
      .insert(schedules)
      .values({ tenantId, botId, destinationId: input.destinationId, name: input.name.trim(), prompt: input.prompt.trim(), kind: input.kind, ...t.cols, missedRunPolicy: input.missedRunPolicy ?? "run_once", status: "active", nextRunAt: nextRun(draft, now), createdBy })
      .returning();
    return { ok: true as const, schedule: row };
  });
}

/** Edits name, task, channel or timing. History stays; the next run is recomputed from now. */
export async function updateSchedule(tenantId: string, botId: string, id: string, input: ScheduleInput, now = new Date()): Promise<Result> {
  const [current] = await db().select().from(schedules).where(and(eq(schedules.id, id), eq(schedules.tenantId, tenantId), eq(schedules.botId, botId)));
  if (!current) return { ok: false, error: "Not found" };
  if (current.status === "completed") return { ok: false, error: "This one-time schedule has already run" };
  const limits = await effectiveLimits(tenantId);
  const t = await timing(tenantId, botId, input, now, limits.minIntervalSeconds);
  if (!t.ok) return t;
  const draft = { kind: input.kind, ...t.cols };
  await db()
    .update(schedules)
    .set({ name: input.name.trim(), prompt: input.prompt.trim(), destinationId: input.destinationId, kind: input.kind, ...t.cols, missedRunPolicy: input.missedRunPolicy ?? current.missedRunPolicy, nextRunAt: nextRun(draft, now), updatedAt: now })
    .where(eq(schedules.id, id));
  return { ok: true };
}

/** Pause, resume (active) or deactivate. Resuming rechecks limits and the minimum interval. */
export async function setScheduleStatus(tenantId: string, botId: string, id: string, status: "active" | "paused" | "deactivated", now = new Date()): Promise<Result> {
  const [current] = await db().select().from(schedules).where(and(eq(schedules.id, id), eq(schedules.tenantId, tenantId), eq(schedules.botId, botId)));
  if (!current) return { ok: false, error: "Not found" };
  if (current.status === "completed") return { ok: false, error: "This one-time schedule has already run" };
  if (status !== "active") {
    await db().update(schedules).set({ status, updatedAt: now }).where(eq(schedules.id, id));
    return { ok: true };
  }
  if (current.status === "active") return { ok: true };
  const limits = await effectiveLimits(tenantId);
  if (current.kind === "interval" && (current.intervalSeconds ?? 0) < limits.minIntervalSeconds) return { ok: false, error: `The interval is shorter than this bot's minimum (${limits.minIntervalSeconds} s)` };
  if (current.kind === "calendar" && current.calendar && calendarMinGapSeconds(current.calendar) < limits.minIntervalSeconds) return { ok: false, error: `Runs would be closer together than this bot's minimum interval (${limits.minIntervalSeconds} s)` };
  const next = nextRun(current, now); // runs missed while paused are not made up
  if (current.kind === "once" && !next) return { ok: false, error: "Its time has passed while it was paused; edit the time to use it again" };
  return db().transaction(async (tx) => {
    const over = await checkLimits(tx, tenantId, botId, id);
    if (over) return { ok: false as const, error: over };
    await tx.update(schedules).set({ status: "active", nextRunAt: next, updatedAt: now }).where(eq(schedules.id, id));
    return { ok: true as const };
  });
}

export async function listSchedules(tenantId: string, botId: string) {
  const rows = await db().select().from(schedules).where(and(eq(schedules.tenantId, tenantId), eq(schedules.botId, botId))).orderBy(schedules.createdAt);
  const runs = rows.length
    ? await db().select().from(scheduleRuns).where(inArray(scheduleRuns.scheduleId, rows.map((r) => r.id))).orderBy(sql`${scheduleRuns.dueAt} desc`)
    : [];
  return rows.map((r) => ({ ...r, runs: runs.filter((x) => x.scheduleId === r.id).slice(0, 10) }));
}

export async function scheduleUsage(tenantId: string, botId: string) {
  const limits = await effectiveLimits(tenantId);
  const [{ active }] = await db().select({ active: sql<number>`count(*)::int` }).from(schedules).where(and(eq(schedules.botId, botId), eq(schedules.status, "active")));
  return { active, ...limits };
}

/** Queues a run of each active event schedule of the bot for this event (once per event id). */
export async function fireEvent(owner: { tenantId: string; botId: string }, eventType: EventType, eventId: string, now = new Date()) {
  const due = await db().select().from(schedules).where(and(eq(schedules.tenantId, owner.tenantId), eq(schedules.botId, owner.botId), eq(schedules.status, "active"), eq(schedules.kind, "event"), eq(schedules.eventType, eventType)));
  for (const s of due) {
    await db().insert(scheduleRuns).values({ tenantId: s.tenantId, botId: s.botId, scheduleId: s.id, dueAt: now, trigger: `event:${eventType}:${eventId}`, nextAttemptAt: now }).onConflictDoNothing();
  }
  return due.length;
}

// ---------- The dispatcher ----------

export interface SendTarget {
  adapterName: string;
  threadId: string;
}
export type SendFn = (target: SendTarget, text: string, auth: TurnAuth, idempotencyKey: string) => Promise<void>;

export interface TickResult {
  queued: number;
  skipped: number;
  succeeded: number;
  failed: number;
  retried: number;
  recovered: number;
}

/** One dispatcher pass. Safe to run in several processes at once. */
export async function tick(now: Date, send: SendFn, opts: { workerId?: string; perTenant?: number } = {}): Promise<TickResult> {
  const workerId = opts.workerId ?? `worker-${process.pid}`;
  const result: TickResult = { queued: 0, skipped: 0, succeeded: 0, failed: 0, retried: 0, recovered: 0 };

  // 1. Due schedules become runs; the schedule moves on to its next time.
  await db().transaction(async (tx) => {
    const due = await tx
      .select()
      .from(schedules)
      .where(and(eq(schedules.status, "active"), lte(schedules.nextRunAt, now)))
      .orderBy(schedules.nextRunAt)
      .limit(500)
      .for("update", { skipLocked: true });
    for (const s of due) {
      const dueAt = s.nextRunAt!;
      const missed = now.getTime() - dueAt.getTime() > MISSED_GRACE_MS;
      const skip = missed && s.missedRunPolicy === "skip";
      const inserted = await tx
        .insert(scheduleRuns)
        .values({
          tenantId: s.tenantId, botId: s.botId, scheduleId: s.id, dueAt,
          trigger: missed ? "missed" : "time",
          status: skip ? "skipped" : "queued",
          detail: skip ? "Missed while the platform was not running; this schedule skips missed runs" : missed ? "Missed while the platform was not running; run once now" : null,
          nextAttemptAt: now,
          finishedAt: skip ? now : null,
        })
        .onConflictDoNothing()
        .returning({ id: scheduleRuns.id });
      if (inserted.length) skip ? result.skipped++ : result.queued++;
      const next = nextRun(s, now); // every other missed occurrence collapses into this one
      // A one-time schedule stays active (and can still be deactivated) until its run has finished.
      await tx.update(schedules).set({ nextRunAt: next, ...(s.kind === "once" && skip ? { status: "completed" } : {}) }).where(eq(schedules.id, s.id));
    }
  });

  // 2. Runs whose worker stopped (crash, restart) go back to the queue, or fail after the last attempt.
  const stale = await db()
    .update(scheduleRuns)
    .set({ status: sql`case when ${scheduleRuns.attempts} >= ${MAX_ATTEMPTS} then 'failed' else 'queued' end`, leaseOwner: null, leaseUntil: null, detail: "The worker stopped before finishing; recovered", nextAttemptAt: now })
    .where(and(eq(scheduleRuns.status, "running"), lte(scheduleRuns.leaseUntil, now)))
    .returning({ id: scheduleRuns.id });
  result.recovered = stale.length;

  // 3. Claim ready runs, a few per tenant per pass so one tenant can't starve the rest.
  const perTenant = opts.perTenant ?? 5;
  const candidates = await db().execute<{ id: string }>(sql`
    select id from (
      select id, row_number() over (partition by tenant_id order by next_attempt_at) as n
      from schedule_runs where status = 'queued' and next_attempt_at <= ${now.toISOString()}
    ) ranked where n <= ${perTenant} limit 200`);
  const ids = candidates.rows.map((r) => r.id);
  if (!ids.length) return result;
  const claimed = await db()
    .update(scheduleRuns)
    .set({ status: "running", leaseOwner: workerId, leaseUntil: new Date(now.getTime() + LEASE_MS), attempts: sql`${scheduleRuns.attempts} + 1`, startedAt: now })
    .where(and(inArray(scheduleRuns.id, ids), eq(scheduleRuns.status, "queued")))
    .returning();

  // 4. Run each one.
  const finish = async (id: string, set: Partial<typeof scheduleRuns.$inferInsert>) => {
    // Fencing: only the worker that still holds the lease may record the outcome.
    const [done] = await db()
      .update(scheduleRuns)
      .set({ ...set, leaseOwner: null, leaseUntil: null })
      .where(and(eq(scheduleRuns.id, id), eq(scheduleRuns.status, "running"), eq(scheduleRuns.leaseOwner, workerId)))
      .returning({ scheduleId: scheduleRuns.scheduleId, status: scheduleRuns.status });
    // A one-time schedule is completed once its run has a final outcome.
    if (done && done.status !== "queued") {
      await db().update(schedules).set({ status: "completed" }).where(and(eq(schedules.id, done.scheduleId), eq(schedules.kind, "once"), eq(schedules.status, "active"), isNull(schedules.nextRunAt)));
    }
  };
  const runningNow = new Set<string>();
  for (const run of claimed.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())) {
    // Overlap: never two runs of one schedule at the same time.
    const [other] = await db().select({ id: scheduleRuns.id }).from(scheduleRuns).where(and(eq(scheduleRuns.scheduleId, run.scheduleId), eq(scheduleRuns.status, "running"), ne(scheduleRuns.id, run.id), sql`${scheduleRuns.leaseOwner} is distinct from ${workerId}`));
    if (other || runningNow.has(run.scheduleId)) {
      await finish(run.id, { status: "skipped", finishedAt: now, detail: "The previous run of this schedule was still running" });
      result.skipped++;
      continue;
    }
    runningNow.add(run.scheduleId);
    const target = await runTarget(run.scheduleId, run.tenantId, run.botId, run.trigger.startsWith("event:"));
    if (!target.ok) {
      await finish(run.id, { status: "failed", finishedAt: now, detail: target.error });
      result.failed++;
      continue;
    }
    try {
      await send(target.target, target.text(run.dueAt, run.trigger, await eventDetails(run)), target.auth, `schedule-run:${run.id}`);
      await finish(run.id, { status: "succeeded", finishedAt: now, detail: null });
      result.succeeded++;
    } catch (e) {
      const message = `Delivery failed: ${(e as Error).message}`.slice(0, 500);
      if (run.attempts >= MAX_ATTEMPTS) {
        await finish(run.id, { status: "failed", finishedAt: now, detail: `${message} (after ${run.attempts} attempts)` });
        result.failed++;
      } else {
        await finish(run.id, { status: "queued", nextAttemptAt: new Date(now.getTime() + BACKOFF_MS[run.attempts - 1]), detail: `${message}; retrying` });
        result.retried++;
      }
    }
  }
  return result;
}

/** Rechecks everything at run time: schedule, bot, channel and connection must all still be usable. */
async function runTarget(scheduleId: string, tenantId: string, botId: string, eventRun: boolean) {
  const [s] = await db().select().from(schedules).where(and(eq(schedules.id, scheduleId), eq(schedules.tenantId, tenantId)));
  if (!s) return { ok: false as const, error: "Schedule not found" };
  if (s.status === "paused" || s.status === "deactivated") return { ok: false as const, error: `The schedule was ${s.status} before this run` };
  if (eventRun && s.status !== "active") return { ok: false as const, error: "The schedule is not active" };
  const [bot] = await db().select({ id: bots.id }).from(bots).where(and(eq(bots.id, botId), eq(bots.tenantId, tenantId), isNull(bots.archivedAt)));
  if (!bot) return { ok: false as const, error: "The bot is archived" };
  if (!s.destinationId) return { ok: false as const, error: "Its channel was unlinked; choose another channel" };
  const [dest] = await db()
    .select({ externalId: destinations.externalId, role: destinations.role, connectionId: destinations.connectionId, adapterName: connections.adapterName, status: connections.status, identity: connections.externalIdentity })
    .from(destinations)
    .innerJoin(connections, eq(connections.id, destinations.connectionId))
    .where(and(eq(destinations.id, s.destinationId), eq(destinations.botId, botId)));
  if (!dest) return { ok: false as const, error: "Its channel was unlinked; choose another channel" };
  if (dest.status !== "active") return { ok: false as const, error: "The channel's platform connection is not active" };
  const owner = { tenantId, botId, connectionId: dest.connectionId };
  const threadId = threadIdForDestination(dest.adapterName, dest.externalId, dest.identity);
  // Post into the channel's existing conversation without changing it (a web chat stays a DM).
  const conversation = await conversationForThread(owner, dest.adapterName, threadId, dest.role === "provider" ? "provider_group" : "group");
  const kind = conversation.kind as "dm" | "group" | "provider_group";
  const participant = await upsertParticipant(owner, `schedule:${s.id}`, `Schedule: ${s.name}`);
  const auth = turnAuth({ ...owner, conversationId: conversation.id, participantId: participant.id, kind }, `schedule:${s.id}`);
  const text = (dueAt: Date, trigger: string, details: string | null) =>
    `Scheduled task "${s.name}" (${trigger.startsWith("event:") ? `triggered by ${trigger.split(":")[1].replace("_", " ")}` : `due ${dueAt.toISOString()}`}). ` +
    `No person is waiting for a reply in this conversation: do the task and post the result here.` +
    (details ? `\n\n${details}` : "") +
    `\n\nTask: ${s.prompt}`;
  return { ok: true as const, target: { adapterName: dest.adapterName, threadId }, auth, text };
}

/**
 * What an event-triggered run is about: the request that was opened or answered, so the task
 * names the right one instead of guessing from the open requests.
 */
async function eventDetails(run: { tenantId: string; botId: string; trigger: string }): Promise<string | null> {
  const [, type, eventId] = run.trigger.split(":");
  if (!eventId || !/^[0-9a-f-]{36}$/.test(eventId) || (type !== "request_opened" && type !== "request_answered")) return null;
  const [r] = await db()
    .select({ id: interactions.id, summary: interactions.summary, status: interactions.status, response: interactions.response })
    .from(interactions)
    .where(and(eq(interactions.id, eventId), eq(interactions.tenantId, run.tenantId), eq(interactions.botId, run.botId)));
  if (!r) return null;
  const ref = `#${r.id.slice(0, 6).toUpperCase()}`;
  return type === "request_opened"
    ? `The request that triggered this run: Ref ${ref}. Question: ${r.summary}`
    : `The request that triggered this run: Ref ${ref}. Question: ${r.summary}\nThe team's answer: ${r.response ?? "(none recorded)"}`;
}
