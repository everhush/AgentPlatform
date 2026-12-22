import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { Link } from "../lib/router";
import { canEdit, type BotView, type Grants } from "../lib/types";
import { ErrorAlert, Loading, PageHeader, useAction, useLoad } from "../lib/ui";
import { Schedules } from "./Schedules";
import { ChatView } from "./ChatView";

const tabs = ["Chat", "Settings", "Channels", "Context", "Schedules", "Secrets", "AI provider", "Requests"] as const;
const adminTabs: readonly Tab[] = ["Secrets", "AI provider"];
type Tab = (typeof tabs)[number];

/** One bot: chat with it, and (admins) manage its settings, channels and shared context. */
export function BotPage({ botId }: { botId: string }) {
  const view = useLoad(() => api<BotView>(`/bots/${botId}`), [botId]);
  const [tab, setTab] = useState<Tab>("Chat");
  if (view.error) return <ErrorAlert error={view.error} />;
  if (!view.data) return <Loading />;
  const v = view.data;
  return (
    <div>
      <PageHeader
        title={v.bot.name}
        subtitle={<><Link to={`/t/${v.tenant.id}`} className="link">{v.tenant.name}</Link> · you are {v.role}</>}
      />
      {v.bot.archivedAt && (
        <div className="alert alert-warning mb-4" data-testid="archived-banner">
          <span>This bot is archived: it answers nobody on any platform. Its settings, context and history are kept.</span>
          {canEdit(v.role) && <ArchiveButton botId={botId} archived reload={view.reload} />}
        </div>
      )}
      <div role="tablist" className="tabs tabs-box mb-4 w-fit flex-wrap">
        {tabs.filter((t) => !adminTabs.includes(t) || canEdit(v.role)).map((t) => (
          <button key={t} role="tab" className={`tab ${tab === t ? "tab-active" : ""}`} onClick={() => setTab(t)}>{t}</button>
        ))}
      </div>
      {tab === "Chat" && <ChatView botId={botId} />}
      {tab === "Settings" && <Settings view={v} reload={view.reload} />}
      {tab === "Settings" && canEdit(v.role) && !v.bot.archivedAt && (
        <div className="card bg-base-100 shadow max-w-3xl mt-4">
          <div className="card-body gap-2">
            <h3 className="font-semibold">Archive this bot</h3>
            <p className="text-sm text-base-content/70">It stops answering on every platform and leaves the bot list. Nothing is deleted: settings, context, connections and history stay, and you can restore it from the tenant page.</p>
            <div><ArchiveButton botId={botId} archived={false} reload={view.reload} /></div>
          </div>
        </div>
      )}
      {tab === "Channels" && <Channels view={v} reload={view.reload} />}
      {tab === "Context" && <Context view={v} reload={view.reload} />}
      {tab === "Secrets" && <Secrets view={v} />}
      {tab === "AI provider" && <AiProvider view={v} />}
      {tab === "Schedules" && <Schedules view={v} />}
      {tab === "Requests" && <Requests view={v} />}
    </div>
  );
}

function Settings({ view, reload }: { view: BotView; reload: () => Promise<void> }) {
  const editable = canEdit(view.role);
  const [form, setForm] = useState(view.bot);
  const [saved, setSaved] = useState(false);
  const action = useAction();
  useEffect(() => setForm(view.bot), [view.bot]);
  const g: Grants = view.tenant.grants;
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaved(false);
    const { name, systemInstructions, timezone, requireMention, attachmentsEnabled, voiceInputEnabled, internetAccess } = form;
    if (await action.run(() => api(`/bots/${view.bot.id}`, { method: "PATCH", json: { name, systemInstructions: systemInstructions || null, timezone, requireMention, attachmentsEnabled, voiceInputEnabled, internetAccess } }))) {
      setSaved(true);
      await reload();
    }
  };
  const toggle = (field: "requireMention" | "attachmentsEnabled" | "voiceInputEnabled" | "internetAccess", label: string, granted = true, note?: string) => (
    <label className="label cursor-pointer justify-start gap-3">
      <input type="checkbox" className="toggle toggle-sm" checked={form[field]} disabled={!editable || (!granted && !form[field])} onChange={(e) => setForm({ ...form, [field]: e.target.checked })} />
      <span>{label}</span>
      {!granted && <span className="badge badge-ghost badge-sm">not granted to this tenant</span>}
      {note && <span className="text-xs text-base-content/50">{note}</span>}
    </label>
  );
  return (
    <form onSubmit={save} className="card bg-base-100 shadow max-w-3xl">
      <div className="card-body gap-4">
        {!editable && <div className="alert text-sm">Members can view settings; owners and admins can change them.</div>}
        <label className="form-control">
          <span className="label-text mb-1">Name</span>
          <input className="input input-bordered w-full" value={form.name} disabled={!editable} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>
        <label className="form-control">
          <span className="label-text mb-1">Bot instructions</span>
          <textarea className="textarea textarea-bordered w-full h-48 font-mono text-sm" value={form.systemInstructions ?? ""} disabled={!editable} onChange={(e) => setForm({ ...form, systemInstructions: e.target.value })}
            placeholder="Who the bot serves, what it may answer, how to hand questions to the team, and what to keep as shared context." />
        </label>
        <label className="form-control max-w-xs">
          <span className="label-text mb-1">Timezone (IANA)</span>
          <input className="input input-bordered" value={form.timezone} disabled={!editable} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
        </label>
        <div className="flex flex-col">
          {toggle("requireMention", "Require a mention in group channels", true, "Off: the bot answers untagged questions and ignores chit-chat")}
          {toggle("attachmentsEnabled", "Allow attachments", Boolean(g.attachments))}
          {toggle("voiceInputEnabled", "Allow voice input", Boolean(g.voiceInput))}
          {toggle("internetAccess", "Allow public internet", Boolean(g.internet))}
        </div>
        <ErrorAlert error={action.error} />
        {saved && <div className="alert alert-success text-sm">Saved.</div>}
        {editable && <div><button className="btn btn-primary" disabled={action.busy}>Save settings</button></div>}
      </div>
    </form>
  );
}

function Channels({ view, reload }: { view: BotView; reload: () => Promise<void> }) {
  const editable = canEdit(view.role);
  const [externalId, setExternalId] = useState("");
  const [role, setRole] = useState<"provider" | "member">("provider");
  const [label, setLabel] = useState("");
  const [connectionId, setConnectionId] = useState("");
  // Only asked when the bot has more than one active identity on the channel's platform.
  const candidates = view.connections.filter((c) => c.status === "active" && c.platform !== "web" && externalId.trim().startsWith(`${c.platform}:`));
  const action = useAction();
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const chosen = candidates.length > 1 ? connectionId || undefined : undefined;
    if (await action.run(() => api(`/bots/${view.bot.id}/destinations`, { method: "POST", json: { externalId: externalId.trim(), role, label: label || undefined, connectionId: chosen } }))) {
      setExternalId("");
      setLabel("");
      await reload();
    }
  };
  const remove = async (id: string) => (await action.run(() => api(`/bots/${view.bot.id}/destinations/${id}`, { method: "DELETE" }))) && reload();
  const setStatus = async (id: string, status: "active" | "revoked") => (await action.run(() => api(`/bots/${view.bot.id}/connections/${id}/status`, { method: "POST", json: { status } }))) && reload();
  const [editing, setEditing] = useState<Editing | null>(null);
  return (
    <div className="space-y-6 max-w-4xl">
      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Connections</h2>
        <p className="text-sm text-base-content/70">
          The platform identities this bot speaks through: your own WhatsApp Business number or Discord bot. Credentials are checked with the
          platform before they are saved, stored encrypted and never shown again. Rotating, revoking or replacing an identity keeps the bot's
          instructions, context and history.
        </p>
        <div className="overflow-x-auto bg-base-100 rounded-box shadow">
          <table className="table">
            <thead><tr><th>Platform</th><th>Identity</th><th>Credentials</th><th>Status</th>{editable && <th />}</tr></thead>
            <tbody>
              {view.connections.map((c) => (
                <tr key={c.id} data-testid={`connection-${c.externalIdentity}`}>
                  <td>{c.platform}</td>
                  <td>
                    {c.displayName && <div>{c.displayName}</div>}
                    <div className="font-mono text-xs break-all text-base-content/60">{c.externalIdentity}</div>
                    {c.platform === "whatsapp" && c.webhookVerifyToken && c.status === "active" && (
                      <div className="text-xs mt-1">
                        {c.displayName?.endsWith("(emulated)") ? "Emulator webhook" : "Meta webhook"}: <code className="break-all">{`${window.location.origin}/eve/v1/whatsapp?connection=${c.id}`}</code>
                        <br />Verify token: <code>{c.webhookVerifyToken}</code>
                      </div>
                    )}
                  </td>
                  <td className="text-xs">
                    {c.platform === "web" ? "dashboard sign-in" : c.hasCredentials ? "encrypted, write-only" : <span className="text-warning">none stored: use Rotate to add them</span>}
                    {c.verifiedAt && <div className="text-base-content/60">checked {new Date(c.verifiedAt).toLocaleString()}</div>}
                  </td>
                  <td>
                    {c.status === "active" && c.platform !== "web" && !c.hasCredentials ? (
                      <span className="badge badge-warning whitespace-nowrap" title="Active, but nothing is sent or received until credentials are stored">needs credentials</span>
                    ) : (
                      <span className={`badge ${c.status === "active" ? "badge-success" : "badge-ghost"}`}>{c.status}</span>
                    )}
                  </td>
                  {editable && (
                    <td className="text-right whitespace-nowrap">
                      {c.platform !== "web" && c.status !== "replaced" && (
                        <>
                          <button className="btn btn-ghost btn-xs" onClick={() => setEditing({ id: c.id, platform: c.platform as Platform, mode: "rotate", identity: c.externalIdentity, emulated: Boolean(c.displayName?.endsWith("(emulated)")) })}>Rotate</button>
                          <button className="btn btn-ghost btn-xs" onClick={() => setEditing({ id: c.id, platform: c.platform as Platform, mode: "replace", identity: c.externalIdentity, emulated: Boolean(c.displayName?.endsWith("(emulated)")) })}>Replace</button>
                        </>
                      )}
                      {c.status === "active" && <button className="btn btn-ghost btn-xs" onClick={() => setStatus(c.id, "revoked")}>Revoke</button>}
                      {c.status === "revoked" && <button className="btn btn-ghost btn-xs" onClick={() => setStatus(c.id, "active")}>Reactivate</button>}
                    </td>
                  )}
                </tr>
              ))}
              {view.connections.length === 0 && <tr><td colSpan={5} className="text-base-content/60">No connections yet. Web chat creates one on first use.</td></tr>}
            </tbody>
          </table>
        </div>
        {editable && (
          <ConnectionForm
            key={editing ? `${editing.id}-${editing.mode}` : "add"}
            botId={view.bot.id}
            editing={editing}
            onDone={async () => {
              setEditing(null);
              await reload();
            }}
            onCancel={() => setEditing(null)}
          />
        )}
      </section>
      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Linked channels</h2>
        <p className="text-sm text-base-content/70">A <b>provider</b> channel is where the bot hands questions to your team (a team channel, or a staff member's direct chat). The bot must already be allowed in that channel on the platform.</p>
        <div className="overflow-x-auto bg-base-100 rounded-box shadow">
          <table className="table">
            <thead><tr><th>Channel</th><th>Label</th><th>Role</th>{editable && <th />}</tr></thead>
            <tbody>
              {view.destinations.map((d) => (
                <tr key={d.id}>
                  <td className="font-mono text-xs break-all">{d.externalId}</td>
                  <td>{d.label ?? ""}</td>
                  <td><span className="badge badge-ghost">{d.role}</span></td>
                  {editable && <td className="text-right"><button className="btn btn-ghost btn-xs" onClick={() => remove(d.id)}>Unlink</button></td>}
                </tr>
              ))}
              {view.destinations.length === 0 && <tr><td colSpan={4} className="text-base-content/60">No linked channels. Without a provider channel the bot says it cannot reach the team.</td></tr>}
            </tbody>
          </table>
        </div>
        {editable && (
          <form onSubmit={add} className="flex flex-wrap gap-2">
            <input className="input input-bordered flex-1 min-w-64 font-mono text-sm" placeholder="discord:<server id>:<channel id>" aria-label="Channel id" value={externalId} onChange={(e) => setExternalId(e.target.value)} required />
            <input className="input input-bordered w-40" placeholder="Label" aria-label="Label" value={label} onChange={(e) => setLabel(e.target.value)} />
            {candidates.length > 1 && (
              <select className="select select-bordered" aria-label="Connection" value={connectionId} onChange={(e) => setConnectionId(e.target.value)} required>
                <option value="">Which {candidates[0].platform} identity?</option>
                {candidates.map((c) => <option key={c.id} value={c.id}>{c.displayName ?? c.externalIdentity}</option>)}
              </select>
            )}
            <select className="select select-bordered" aria-label="Channel role" value={role} onChange={(e) => setRole(e.target.value as "provider" | "member")}>
              <option value="provider">provider (team)</option>
              <option value="member">member</option>
            </select>
            <button className="btn" disabled={action.busy}>Link channel</button>
          </form>
        )}
        <ErrorAlert error={action.error} />
      </section>
    </div>
  );
}

function Context({ view, reload }: { view: BotView; reload: () => Promise<void> }) {
  const editable = canEdit(view.role);
  const [content, setContent] = useState("");
  const action = useAction();
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (await action.run(() => api(`/bots/${view.bot.id}/context`, { method: "POST", json: { content } }))) {
      setContent("");
      await reload();
    }
  };
  const retire = async (id: string) => (await action.run(() => api(`/bots/${view.bot.id}/context/${id}`, { method: "DELETE" }))) && reload();
  return (
    <div className="space-y-4 max-w-4xl">
      <p className="text-sm text-base-content/70">
        Shared context is what the bot may use in every conversation. Your team adds it in the provider channel, or you add it here.
        What people say in their own conversations stays there and is never shown here.
      </p>
      {editable && (
        <form onSubmit={add} className="space-y-2">
          <textarea className="textarea textarea-bordered w-full" placeholder="e.g. The office is closed on 25 December." aria-label="New shared context" value={content} onChange={(e) => setContent(e.target.value)} minLength={3} required />
          <button className="btn btn-primary btn-sm" disabled={action.busy}>Add shared context</button>
        </form>
      )}
      <ErrorAlert error={action.error} />
      <ul className="space-y-2">
        {view.sharedContext.map((c) => (
          <li key={c.id} className="bg-base-100 rounded-box shadow p-3 flex gap-3 items-start">
            <p className="flex-1 whitespace-pre-wrap">{c.content}</p>
            <span className="text-xs text-base-content/50 whitespace-nowrap">{new Date(c.createdAt).toLocaleDateString()}</span>
            {editable && <button className="btn btn-ghost btn-xs" onClick={() => retire(c.id)}>Retire</button>}
          </li>
        ))}
        {view.sharedContext.length === 0 && <li className="text-base-content/60">No shared context yet.</li>}
      </ul>
    </div>
  );
}

function Requests({ view }: { view: BotView }) {
  return (
    <div className="overflow-x-auto bg-base-100 rounded-box shadow max-w-5xl">
      <table className="table">
        <thead><tr><th>Ref</th><th>Question</th><th>Status</th><th>Team answer</th></tr></thead>
        <tbody>
          {view.requests.map((r) => (
            <tr key={r.id}>
              <td className="font-mono text-xs">#{r.id.slice(0, 6).toUpperCase()}</td>
              <td>{r.summary}</td>
              <td><span className="badge badge-ghost">{r.status}</span></td>
              <td className="text-sm">{r.response ?? ""}</td>
            </tr>
          ))}
          {view.requests.length === 0 && <tr><td colSpan={4} className="text-base-content/60">No questions handed to the team yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

interface SecretRow {
  id: string;
  name: string;
  destinationIds: string[] | null;
  updatedAt: string;
}

function Secrets({ view }: { view: BotView }) {
  const secrets = useLoad(() => api<SecretRow[]>(`/bots/${view.bot.id}/secrets`), [view.bot.id]);
  const [text, setText] = useState("");
  const [everywhere, setEverywhere] = useState(true);
  const [chosen, setChosen] = useState<string[]>([]);
  const [saved, setSaved] = useState<string | null>(null);
  const action = useAction();
  const label = (id: string) => {
    const d = view.destinations.find((x) => x.id === id);
    return d ? d.label ?? d.externalId : "removed channel";
  };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaved(null);
    let n = 0;
    const ok = await action.run(async () => {
      n = (await api<{ saved: number }>(`/bots/${view.bot.id}/secrets`, { method: "POST", json: { assignments: text, destinationIds: everywhere ? null : chosen } })).saved;
    });
    if (ok) {
      setText("");
      setSaved(`Saved ${n} secret(s). Values are never shown again.`);
      await secrets.reload();
    }
  };
  const remove = async (id: string) => (await action.run(() => api(`/bots/${view.bot.id}/secrets/${id}`, { method: "DELETE" }))) && secrets.reload();
  return (
    <div className="space-y-4 max-w-4xl">
      <p className="text-sm text-base-content/70">
        Secrets for APIs this bot may call (for example an API key named in the bot's instructions). They are encrypted, write-only and
        never shown to anyone or to the AI; the trusted request executor that will use them is not built yet.
      </p>
      <div className="overflow-x-auto bg-base-100 rounded-box shadow">
        <table className="table">
          <thead><tr><th>Name</th><th>Value</th><th>Usable in</th><th>Updated</th><th /></tr></thead>
          <tbody>
            {(secrets.data ?? []).map((s) => (
              <tr key={s.id}>
                <td className="font-mono text-sm">{s.name}</td>
                <td className="font-mono">••••••••</td>
                <td className="text-sm">{s.destinationIds ? s.destinationIds.map(label).join(", ") : "all conversations"}</td>
                <td className="text-sm">{new Date(s.updatedAt).toLocaleString()}</td>
                <td className="text-right"><button className="btn btn-ghost btn-xs" onClick={() => remove(s.id)}>Remove</button></td>
              </tr>
            ))}
            {secrets.data?.length === 0 && <tr><td colSpan={5} className="text-base-content/60">No secrets.</td></tr>}
          </tbody>
        </table>
      </div>
      <form onSubmit={save} className="card bg-base-100 shadow">
        <div className="card-body gap-3">
          <h3 className="font-semibold">Add or rotate secrets</h3>
          <textarea className="textarea textarea-bordered font-mono text-sm h-28" placeholder={"WEATHER_API_KEY=...\nBOOKING_TOKEN=..."} aria-label="KEY=VALUE assignments" value={text} onChange={(e) => setText(e.target.value)} required autoComplete="off" spellCheck={false} />
          <label className="label cursor-pointer justify-start gap-2">
            <input type="checkbox" className="checkbox checkbox-sm" checked={everywhere} onChange={(e) => setEverywhere(e.target.checked)} />
            <span>Usable in all conversations</span>
          </label>
          {!everywhere && (
            <div className="flex flex-wrap gap-3">
              {view.destinations.length === 0 && <span className="text-sm text-base-content/60">Link a channel first.</span>}
              {view.destinations.map((d) => (
                <label key={d.id} className="label cursor-pointer gap-2">
                  <input type="checkbox" className="checkbox checkbox-sm" checked={chosen.includes(d.id)} onChange={(e) => setChosen(e.target.checked ? [...chosen, d.id] : chosen.filter((x) => x !== d.id))} />
                  <span className="text-sm">{d.label ?? d.externalId}</span>
                </label>
              ))}
            </div>
          )}
          <div><button className="btn btn-primary btn-sm" disabled={action.busy}>Save secrets</button></div>
          {saved && <div className="alert alert-success text-sm">{saved}</div>}
          <ErrorAlert error={action.error ?? secrets.error} />
        </div>
      </form>
    </div>
  );
}

interface AiProviderView {
  baseUrl: string;
  model: string | null;
  hasApiKey: boolean;
  validatedAt: string;
}

/** The bot's own AI endpoint (admins). Saving tests it first; the key is write-only. */
function AiProvider({ view }: { view: BotView }) {
  const current = useLoad(() => api<{ provider: AiProviderView | null }>(`/bots/${view.bot.id}/ai-provider`), [view.bot.id]);
  const p = current.data?.provider ?? null;
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [removeKey, setRemoveKey] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const action = useAction();
  useEffect(() => {
    setBaseUrl(p?.baseUrl ?? "");
    setModel(p?.model ?? "");
    setApiKey("");
    setRemoveKey(false);
  }, [p?.baseUrl, p?.model, p?.validatedAt]);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    // Empty key field keeps the saved key; "remove key" clears it.
    const key = removeKey ? null : apiKey ? apiKey : undefined;
    if (await action.run(() => api(`/bots/${view.bot.id}/ai-provider`, { method: "PUT", json: { baseUrl, model: model || null, ...(key !== undefined ? { apiKey: key } : {}) } }))) {
      setNotice("Endpoint answered; this bot now uses it.");
      await current.reload();
    }
  };
  const reset = async () => {
    setNotice(null);
    if (await action.run(() => api(`/bots/${view.bot.id}/ai-provider`, { method: "DELETE" }))) {
      setNotice("Removed; this bot uses the shared configuration again.");
      await current.reload();
    }
  };
  return (
    <div className="space-y-4 max-w-3xl">
      <div className="card bg-base-100 shadow">
        <div className="card-body gap-2">
          <h3 className="font-semibold">Currently used</h3>
          {current.data && !p && <p data-testid="ai-provider-status">Shared configuration of this deployment (<code>CHATBOT_AI_CONFIG</code>).</p>}
          {p && (
            <p data-testid="ai-provider-status">
              Custom endpoint <code>{p.baseUrl}</code>{p.model && <> · model <code>{p.model}</code></>} · API key {p.hasApiKey ? "••••••••" : "none"} · checked {new Date(p.validatedAt).toLocaleString()}
            </p>
          )}
          <p className="text-sm text-base-content/60">
            A custom endpoint always wins for this bot. If it stops working, the bot reports the failure instead of quietly switching to the shared one.
          </p>
        </div>
      </div>
      <form onSubmit={save} className="card bg-base-100 shadow">
        <div className="card-body gap-3">
          <h3 className="font-semibold">{p ? "Change or rotate" : "Use this bot's own endpoint"}</h3>
          <label className="form-control">
            <span className="label-text mb-1">Base URL (OpenAI-compatible)</span>
            <input className="input input-bordered w-full font-mono text-sm" placeholder="https://api.example.com/v1" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required />
          </label>
          <label className="form-control max-w-md">
            <span className="label-text mb-1">Model (if the endpoint needs one)</span>
            <input className="input input-bordered font-mono text-sm" value={model} onChange={(e) => setModel(e.target.value)} />
          </label>
          <label className="form-control max-w-md">
            <span className="label-text mb-1">API key (if the endpoint needs one)</span>
            <input type="password" className="input input-bordered font-mono text-sm" autoComplete="off" value={apiKey} disabled={removeKey}
              placeholder={p?.hasApiKey ? "saved; leave empty to keep it" : ""} onChange={(e) => setApiKey(e.target.value)} />
          </label>
          {p?.hasApiKey && (
            <label className="label cursor-pointer justify-start gap-2">
              <input type="checkbox" className="checkbox checkbox-sm" checked={removeKey} onChange={(e) => setRemoveKey(e.target.checked)} />
              <span className="text-sm">Remove the saved key</span>
            </label>
          )}
          <div className="flex gap-2">
            <button className="btn btn-primary btn-sm" disabled={action.busy}>{action.busy ? "Testing…" : "Test and save"}</button>
            {p && <button type="button" className="btn btn-ghost btn-sm" disabled={action.busy} onClick={reset}>Use shared configuration</button>}
          </div>
          {notice && <div className="alert alert-success text-sm">{notice}</div>}
          <ErrorAlert error={action.error ?? current.error} />
        </div>
      </form>
    </div>
  );
}

type Platform = "whatsapp" | "discord";
interface Editing {
  id: string;
  platform: Platform;
  mode: "rotate" | "replace";
  emulated?: boolean;
  identity: string;
}

/** Add a platform identity, or rotate / replace an existing one. The platform checks it first. */
function ConnectionForm({ botId, editing, onDone, onCancel }: { botId: string; editing: Editing | null; onDone: () => Promise<void>; onCancel: () => void }) {
  const [platform, setPlatform] = useState<Platform>(editing?.platform ?? "whatsapp");
  const [phoneNumberId, setPhoneNumberId] = useState(editing?.mode === "rotate" ? editing.identity : "");
  const [accessToken, setAccessToken] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [emulated, setEmulated] = useState(editing?.emulated ?? false);
  const [botToken, setBotToken] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const action = useAction();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    const json = platform === "whatsapp" ? { platform, phoneNumberId, accessToken, emulated, ...(appSecret ? { appSecret } : {}) } : { platform, botToken };
    const path = !editing ? `/bots/${botId}/connections` : editing.mode === "rotate" ? `/bots/${botId}/connections/${editing.id}/credentials` : `/bots/${botId}/connections/${editing.id}/replace`;
    const ok = await action.run(() => api(path, { method: editing?.mode === "rotate" ? "PUT" : "POST", json }));
    if (ok) {
      setAccessToken("");
      setAppSecret("");
      setBotToken("");
      setNotice(!editing ? "Verified and connected." : editing.mode === "rotate" ? "Verified; new credentials are in use." : "Verified; the new identity replaced the old one. Link its channels again.");
      await onDone();
    }
  };
  const title = !editing ? "Connect a platform identity" : editing.mode === "rotate" ? `Rotate credentials of ${editing.identity}` : `Replace ${editing.identity} with another identity`;
  return (
    <form onSubmit={submit} className="card bg-base-100 shadow">
      <div className="card-body gap-3">
        <h3 className="font-semibold">{title}</h3>
        {!editing && (
          <div role="tablist" className="tabs tabs-box w-fit">
            {(["whatsapp", "discord"] as const).map((p) => (
              <button type="button" key={p} role="tab" className={`tab ${platform === p ? "tab-active" : ""}`} onClick={() => setPlatform(p)}>{p === "whatsapp" ? "WhatsApp" : "Discord"}</button>
            ))}
          </div>
        )}
        {platform === "whatsapp" ? (
          <>
            <label className="form-control flex flex-col max-w-md">
              <span className="label-text mb-1">Service</span>
              <select className="select select-bordered" aria-label="WhatsApp service" value={emulated ? "emulator" : "meta"} onChange={(e) => setEmulated(e.target.value === "emulator")}>
                <option value="meta">Meta WhatsApp Cloud API (live)</option>
                <option value="emulator">WhatsApp emulator (demo, not Meta)</option>
              </select>
            </label>
            {emulated && <p className="text-xs text-base-content/60 max-w-xl">Emulated: create a demo number in the WhatsApp emulator (<a className="link" href="/emulator/" target="_blank" rel="noreferrer">/emulator/</a>) and paste its phone number id, access token and app secret here. Everything else works as with a live Meta number.</p>}
            <label className="form-control flex flex-col max-w-md">
              <span className="label-text mb-1">Phone number id ({emulated ? "WhatsApp emulator" : "Meta → WhatsApp → API Setup"})</span>
              <input className="input input-bordered font-mono text-sm" value={phoneNumberId} disabled={editing?.mode === "rotate"} onChange={(e) => setPhoneNumberId(e.target.value)} required />
            </label>
            <label className="form-control flex flex-col max-w-md">
              <span className="label-text mb-1">Permanent access token</span>
              <input type="password" autoComplete="off" className="input input-bordered font-mono text-sm" value={accessToken} onChange={(e) => setAccessToken(e.target.value)} required />
            </label>
            <label className="form-control flex flex-col max-w-md">
              <span className="label-text mb-1">App secret{editing?.mode === "rotate" ? " (leave empty to keep it)" : ""}</span>
              <input type="password" autoComplete="off" className="input input-bordered font-mono text-sm" value={appSecret} onChange={(e) => setAppSecret(e.target.value)} required={editing?.mode !== "rotate"} />
            </label>
          </>
        ) : (
          <>
            <label className="form-control flex flex-col max-w-md">
              <span className="label-text mb-1">Bot token (Discord Developer Portal → Bot)</span>
              <input type="password" autoComplete="off" className="input input-bordered font-mono text-sm" value={botToken} onChange={(e) => setBotToken(e.target.value)} required />
            </label>
            <p className="text-xs text-base-content/60">Enable the Message Content intent and invite the bot to your server first. Once Discord confirms the token, the bot starts listening within 30 seconds.</p>
          </>
        )}
        <div className="flex gap-2">
          <button className="btn btn-primary btn-sm" disabled={action.busy}>{action.busy ? "Checking…" : editing ? (editing.mode === "rotate" ? "Verify and rotate" : "Verify and replace") : "Verify and connect"}</button>
          {editing && <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>Cancel</button>}
        </div>
        {notice && <div className="alert alert-success text-sm">{notice}</div>}
        <ErrorAlert error={action.error} />
      </div>
    </form>
  );
}

/** Two clicks to archive (no browser dialog); one to restore. */
function ArchiveButton({ botId, archived, reload }: { botId: string; archived: boolean; reload: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const action = useAction();
  const run = async () => {
    if (!archived && !confirming) return setConfirming(true);
    if (await action.run(() => api(`/bots/${botId}/archive`, { method: "POST", json: { archived: !archived } }))) {
      setConfirming(false);
      await reload();
    }
  };
  return (
    <>
      <button type="button" className={`btn btn-sm ${archived ? "btn-primary" : confirming ? "btn-error" : "btn-outline btn-error"}`} disabled={action.busy} onClick={run}>
        {archived ? "Restore bot" : confirming ? "Click again to archive" : "Archive bot"}
      </button>
      <ErrorAlert error={action.error} />
    </>
  );
}
