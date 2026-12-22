# Agent Platform: prototype by Rounak Kumar Agarwal (GSoC 2027)

An independent implementation of the [Agent Platform specification](https://github.com/everhush/AgentPlatform/blob/main/docs/spec.md): a shared platform where organizations run AI bots in their chat apps. The first test case is a front-desk bot that a tenant sets up and connects to its own Discord and WhatsApp accounts. The platform ships no organization's knowledge and no messaging accounts or credentials: everything a bot knows and every account it speaks through comes from the tenant.

People ask in DMs, channels or threads. The bot answers from what the provider's team told it. When it can't answer, it hands the question to the provider's team (a private group, or a staff member's direct chat) **without blocking the conversation**, and routes the team's answer back to the person who asked. Nothing in the core is specific to one platform: it uses only what EVE's Chat SDK channel gives every adapter.

**Stack:** Vercel EVE (agent runtime) · Vercel Chat SDK via EVE's `chatSdkChannel` (chat platforms) · PostgreSQL + Drizzle (all data) · Kubernetes: K3s, CloudNativePG, Argo CD, Kustomize

## Submission summary

| | |
|---|---|
| Showcase video | _link to be added_ |
| Live demo | _URL to be added_ |
| Tested live | **Discord**: DMs, group channel and provider channel, full loop including the team's answer reaching the asker. **WhatsApp** (Meta test number, published app): inbound messages, handoff to Discord `#maintainers`, team answer matched and the reply generated and sent to Meta; outbound delivery to the phone is blocked by Meta (see below). Real model (Gemini via its OpenAI-compatible API); local K3s cluster deployed by Argo CD, webhook exposed through a temporary tunnel. |
| Tests | `npm run test:isolation` (conversation, shared-context, cross-tenant and per-user web chat isolation, against PostgreSQL); `npm run test:browser` (16 browser checks with screenshots in [`docs/browser-evidence/`](docs/browser-evidence)); `npm run test:ai-provider` and `tests/browser/ai_provider.py` (per-bot AI provider, screenshots in [`docs/evidence/issue-17/`](docs/evidence/issue-17)); `npm run test:connections` and `tests/browser/connections.py` (provider identities, screenshots in [`docs/evidence/issue-3/`](docs/evidence/issue-3)); `npm run test:tenant-credentials` (two tenants' Discord apps side by side, no fallback credentials); all run in GitHub Actions (`.github/workflows/ci.yml`) |

**Implemented**
- Discord and WhatsApp Business adapters through EVE's `chatSdkChannel`; a platform-neutral gateway (tenant/bot scope from the connection, canonical persistence, inbound dedup, mention setting).
- Handoff to the provider team (a group or a staff member's DM) without blocking the conversation. The agent writes the message per the bot's instructions; the team's answer is matched by reference and delivered into the asker's conversation through EVE (`ctx.to`). The bot never claims a handoff that did not happen.
- Context: `shared` (bot-level, writable only from provider destinations) and `conversation` (one conversation). No per-person memory. Full-text history search for the current conversation only (no vector DB).
- Per-bot settings (mention, attachments, voice, internet) gated by tenant grants.
- Kubernetes only: one command (`npm run k8s:up`) creates a K3s cluster (k3d), and Argo CD deploys Gateway API + Traefik, CloudNativePG, the database and the app with sync waves.
- Web app (one app, role-scoped): Google sign-in (Better Auth); tenant self-registration; tenant dashboard with bots, members and roles (owner / admin / member); bot settings and instructions with grant-gated toggles; connections (revoke/reactivate) and linked channels with provider destinations; shared context; handed-off requests; an encrypted, write-only bot secret vault (`KEY=VALUE`, all conversations or selected destinations).
- Built-in **Chat view** per bot through `@chat-adapter/web` on the same `chatSdkChannel`: streamed replies, saved history per user, refresh for answers that arrive later, read-aloud with the browser's own voice, phone and desktop layouts.
- Platform administration: tenants and capability grants (revoking a grant switches the feature off on every bot), and a **Users** page with search, tenant and role filters, pagination, counts and **Copy visible emails**.
- Provider-owned platform identities (Channels tab): a provider connects its own WhatsApp Business number or Discord bot. Credentials are checked with Meta's or Discord's API first, stored encrypted and never shown again; they can be rotated (same identity), replaced (a new identity, history kept, old conversations not moved), revoked and reactivated. One adapter serves every WhatsApp number with that number's own token, app secret and webhook link, and one serves every Discord app with that app's own token (the gateway process keeps one live Discord connection per app and picks up changes within 30 seconds), so changes apply without a restart.
- **WhatsApp emulator (EMULATED):** a demo stand-in for Meta's WhatsApp Cloud API with the same API calls, signed webhooks, verification and error formats. Tenants connect it through the normal WhatsApp form, and live and emulated connections never mix (see [WhatsApp emulator](#whatsapp-emulator-emulated-for-demonstrations)).
- **No bundled accounts or credentials:** a new deployment has no tenants, bots, Discord bot or WhatsApp number. Messaging credentials exist only per connection, entered by the tenant. A connection without valid credentials, or a revoked or replaced one, neither receives nor sends; nothing falls back to a deployment-wide credential, and events are only accepted for the connection whose credentials signed them (each Discord thread id names its app: `discord:<app>~<server>:<channel>`).
- **Scheduler** (bot → **Schedules**, owners/admins manage, members view): one-time, calendar (daily/weekly/monthly/yearly at a local time, any IANA timezone, DST-safe), interval, and event schedules ("when a question is handed to the team / answered"). Each run asks the bot's own EVE agent to do the stored task in one of its linked channels and posts the reply there. Schedules and every run are stored in PostgreSQL; EVE's minute schedule (`agent/schedules/dispatcher.ts`) drives a durable dispatcher with duplicate prevention, missed-run policy after downtime, overlap skipping, bounded retries, lease recovery after restarts, per-tenant fairness and run-time rechecks (paused, archived bot, unlinked channel). Per-bot and deployment-wide limits (`CHATBOT_MAX_ACTIVE_SCHEDULES`, `CHATBOT_MAX_TOTAL_ACTIVE_SCHEDULES`, `CHATBOT_MIN_SCHEDULE_INTERVAL_SECONDS`) are checked atomically; tenant overrides only with the platform admin's grant.
- Tenant and bot hygiene: a person can't register two tenants with the same name, and a tenant can't have two bots with the same name. A bot can be **archived** (Settings → Archive bot, owners/admins): it stops answering on every platform and leaves the bot list, keeping all its settings, context, connections and history; **Restore bot** brings it back.
- Per-bot AI provider: a bot can use its own OpenAI-compatible endpoint, model and encrypted API key, tested before it is saved; it replaces the shared `CHATBOT_AI_CONFIG` for that bot, never falls back silently, and removing it restores the shared one.

**WhatsApp status (verified 6 Dec 2026)**
- Working live: webhook verification, signed inbound messages (read receipts shown on the phone), the cross-platform handoff (a WhatsApp question appears in Discord `#maintainers` with `Ref: #CF643E`), the team's answer matched to the request, and the reply generated for the WhatsApp conversation.
- Blocked outside the code: Meta restricts the account ("Account Restricted: verify your business", error 131031), so Meta accepts outgoing messages but does not deliver them. A message sent directly with `curl`, without the bot, is not delivered either. Business verification needs a registered business, which this personal test account does not have.
- Fixed while testing: replies are sent whole (`streaming: false`), because WhatsApp cannot edit sent messages; and the app must be subscribed to the WhatsApp Business Account (`POST /<WABA id>/subscribed_apps`), otherwise Meta does not forward real messages.

**Not yet implemented** (honest status)
- WhatsApp outbound delivery on a verified business account (see above); a stable public HTTPS deployment (VPS) instead of the temporary tunnel.
- The trusted API executor that will use vault secrets, platform task workers and outbox, attachments retention, and speech-to-text (voice input needs a server transcription provider; replies can already be read aloud).
- Buildah image builds (the cluster image is built with the Dockerfile).

**AI usage:** built with help from Claude (Anthropic) for code generation and review. I directed the design against the specification, reviewed the code and tested it locally and on Discord.

## How a message flows

```
Discord  ──WebSocket──> gateway/discord-gateway.ts ──┐
WhatsApp ──webhook (Meta)─────────────────────────────┤──> EVE server  /eve/v1/{adapter}
Browser  ──/eve/v1/web (later)────────────────────────┘      │  chatSdkChannel + Chat SDK adapters
                                                              ▼
                              agent/lib/gateway.ts  (runs before the AI; platform-neutral)
                                1. tenant/bot from the connection behind the adapter
                                2. save person, conversation, message (duplicates stop)
                                3. bot's mention setting (DMs and mentions are always addressed)
                                4. send(turn, trusted scope) ──> EVE agent (instructions + tools)
                                                                   │
              forward_to_providers ── posts the AI's plain-text message + "Ref: #ABC123" to the team
              answer_request ──────── team's answer → ctx.to() → new turn in the asker's conversation
                                                                   │
                              replies go back through the same adapter; persist-replies.ts saves them
```

## Codebase guide

| File | What it does |
|---|---|
| `agent/agent.ts` | Defines the agent: model from `CHATBOT_AI_CONFIG`, no built-in shell/file tools, sessions stored in PostgreSQL. |
| `agent/channels/chat.ts` | Registers the Chat SDK adapters (Discord, WhatsApp, Web) with `chatSdkChannel` and sends every message to the gateway. |
| `agent/lib/auth.ts` | Better Auth (Google sign-in), roles (`owner`/`admin`/`member`, platform admins), and web chat's `getUser`. |
| `agent/lib/dashboard.ts` | Data for the dashboards: tenants, members, bots, channels, shared context, web chat history, admin grants and the Users directory. |
| `agent/lib/vault.ts` | The bot secret vault (AES-256-GCM, key from `VAULT_KEY`); values are write-only. |
| `agent/lib/connection-credentials.ts` | Provider-owned identities: verify credentials with the platform, store them encrypted, rotate / replace / revoke without touching the bot's history. |
| `agent/lib/whatsapp-numbers.ts` | Lets the one WhatsApp adapter serve every connected number with that number's own credentials (per call), webhook link and verify token. |
| `agent/lib/ai-provider.ts` | Per-bot AI provider: validate a bot's own endpoint/model/key with a real request before saving, keep the key encrypted, and hand the agent's model client that config (no fallback if it fails). |
| `web/server/` | The web server: sign-in and the dashboard API, every route checked against the viewer's role. |
| `web/src/` | The React + DaisyUI app: home, tenant, bot (Chat, Settings, Channels, Context, Secrets, Requests) and admin pages. |
| `agent/lib/gateway.ts` | The gatekeeper before the AI (steps 1–4 above). |
| `agent/lib/turn-auth.ts` | Packs the trusted scope (tenant, bot, conversation, person) into each turn; tools read it back. |
| `agent/lib/repo.ts` | Every database query, grouped by topic. Each one filters by tenant and bot. |
| `agent/lib/db/schema.ts` | The tables (see below). |
| `agent/lib/db/client.ts` | The PostgreSQL connection pool. |
| `agent/lib/config.ts` | Reads environment variables. |
| `agent/lib/model.ts` | Creates the AI model client from `CHATBOT_AI_CONFIG`. |
| `agent/instructions/00-platform.md` | Fixed ground rules for every bot. |
| `agent/instructions/10-runtime.ts` | Per-turn system text: `CHATBOT_CONTEXT`, the bot's own instructions, time, and the conversation's role. |
| `agent/tools/*.ts` | The tools the AI can call (below). Each file is one tool. |
| `agent/hooks/persist-replies.ts` | Saves each agent reply in the conversation. |
| `gateway/discord-gateway.ts` | The Discord adapter's own listener: Discord delivers messages only over a WebSocket, so this keeps one open per connected Discord app and forwards each app's events to the EVE server. |
| `agent/lib/discord-apps.ts`, `agent/lib/whatsapp-numbers.ts` | Serve every tenant's Discord app and WhatsApp number from one adapter each, with that connection's own credentials; no fallback. |
| `scripts/setup.ts` | `npm run setup`: applies the database migrations (nothing else is created). |
| `Dockerfile`, `deploy/` | Kubernetes deployment (see below). |
| `drizzle/` | Generated SQL migrations. |
| `tests/isolation.mts` | Checks that private answers and history never leak between conversations, tenants or web chat users. |
| `agent/lib/scheduler.ts`, `agent/lib/schedule-time.ts` | The durable scheduler (limits, runs, dispatcher) and timezone/DST-safe next-run calculation. |
| `agent/schedules/dispatcher.ts` | EVE's minute schedule that runs one dispatcher pass. |
| `tests/scheduler.mts` | Scheduler: DST, limits under concurrency, missed runs, retries, restart recovery, overlap, fencing, run-time rechecks, events, fairness. |
| `tests/archive.mts` | Duplicate tenant/bot names refused; an archived bot answers nothing and keeps its history; restore. |
| `tests/tenant-credentials.mts` | Two tenants' Discord apps in one channel, inbound attribution by token, outbound with each app's own token, revoked or credential-less connections refused, no deployment credentials read. |
| `tests/connections.mts` | Provider identities: verification, encryption, one identity per bot, per-number credentials (also concurrently), webhook signature/number checks, rotate, replace, revoke, other tenants. |
| `tests/ai-provider.mts` | Per-bot AI provider: invalid settings refused, key encrypted and never returned, model calls really go to the bot's endpoint, rotation, other tenants, failure without fallback, removal. |
| `tests/browser/` | Browser checks of the dashboards and Chat view (seeded test accounts, a mock model); writes `docs/browser-evidence/`. |
| `.github/workflows/ci.yml` | CI: typecheck, builds, setup, browser checks, isolation tests. |

### Tables
| Table | Holds |
|---|---|
| `tenants` | Organizations, plus the optional features an admin granted them. |
| `bots` | Logical bots: name, instructions, timezone, and toggles (mention, attachments, voice, internet). |
| `connections` | A provider's platform identity (their Discord app, their WhatsApp number) linked to one bot. |
| `destinations` | Linked channels (Chat SDK channel ids). `role = provider` marks where handoffs go: a team group or a staff member's DM. |
| `participants` | People, scoped to one connection. |
| `conversations` | One per DM, channel or thread. Never mixed. |
| `messages` | Every message in and out, with a full-text index. |
| `bot_context` | Context the bot keeps: `shared` (bot-level, only providers can add it) or `conversation` (one conversation only). No per-person memory. |
| `interactions` | Questions handed to the team: where they came from, where they were posted, status, answer. |
| `bot_secrets` | The bot's encrypted vault entries and where each may be used. |
| `schedules`, `schedule_runs` | Schedule definitions and every run (status, attempts, lease, outcome). |
| `bot_ai_providers` | A bot's own AI endpoint, model and encrypted key; when present it replaces `CHATBOT_AI_CONFIG` for that bot. |

### Tools the AI can call
| Tool | Who | Purpose |
|---|---|---|
| `search_context` | everyone | Search the bot's context: shared items plus this conversation's own items. |
| `search_conversation_history` | everyone | Search all saved messages of this conversation, even after compaction. |
| `forward_to_providers` | members | Post the AI's plain-text message for the team (plus a reference). Says `forwarded: false` honestly if there's no working route. |
| `answer_request` | team | Deliver a team member's answer to the asker, by reference. |
| `list_my_open_requests` | members | Avoid forwarding the same question twice. |
| `resolve_request` | members | Mark the exact answered request resolved. |
| `remember` | everyone (shared: team only) | Keep information as `shared` or `conversation`. A customer conversation can never write shared context. |
| `forget`, `list_open_requests` | team | Retire outdated info; see what's waiting. |

## Settings

**Deployment-wide** (environment variables, see `.env.example`): `CHATBOT_CONTEXT`, `CHATBOT_AI_CONFIG`, `CHATBOT_MODEL_CONTEXT_WINDOW`, scheduler limits, database, Google sign-in, platform admin emails. No messaging credentials: tenants connect their own accounts in the dashboard.

**Per bot** (database; managed in the dashboard's Settings tab): mention required (default on), attachments, voice input, internet access, instructions, timezone. A feature works only if the tenant's grant **and** the bot's toggle are both on.

**Per-bot AI provider** (dashboard → bot → **AI provider**, owners and admins): an OpenAI-compatible base URL, optional model and optional API key. **Test and save** sends a real request first and saves only if it works; the key is encrypted and never shown again (leave the field empty to keep it; a new host needs the key again). While set, it replaces `CHATBOT_AI_CONFIG` for that bot only; if it stops working the bot's turns fail visibly instead of falling back. **Use shared configuration** removes it.

## Run it locally (Kubernetes)

Everything runs in a local Kubernetes cluster, the same way it will on a server (spec §7.5).
Requirements: Docker Desktop (running), Node.js 24+, Git Bash on Windows. `k3d` and `kubectl` are downloaded automatically if missing.

```bash
cp .env.example .env        # fill in the AI endpoint, Google sign-in and platform admin emails
git push                    # Argo CD deploys deploy/ from GitHub, so push changes to deploy/ first
npm run k8s:up              # one command: cluster, image, Argo CD, CloudNativePG, database, app
npm run k8s:down            # stop (data kept); add -- --delete to remove the cluster
```

What `npm run k8s:up` does:
1. Creates (or restarts) a K3s cluster with **k3d**.
2. Builds the app image from your folder and loads it into the cluster.
3. Installs **Argo CD** and gives the app your `.env` values as a ConfigMap and Secret (never stored in Git).
4. Argo CD deploys, in order: the **Gateway API** definitions → **Traefik** (Gateway API controller) and the **CloudNativePG** operator → the PostgreSQL cluster → the app (setup Job, EVE server, Discord gateway, web app, Gateway and HTTPRoute at http://localhost:8080).
5. Waits until everything is healthy, then prints how to see logs and the Argo CD UI.

**First run:** open http://localhost:8080, sign in with Google, register a tenant and create a bot. Then, in the bot's **Channels** tab, connect your own Discord app and/or WhatsApp number (setup below) and link the team channel where questions are handed over.

Run it again after changing code: it rebuilds the image and redeploys. If the repo is private, put a read-only GitHub token in `GITOPS_TOKEN`.

### Deployment files
| Path | What it is |
|---|---|
| `Dockerfile` | One image for every workload. |
| `deploy/argocd/apps/` | Argo CD apps with sync waves: Gateway API definitions (−3), Traefik and CloudNativePG (−2), database (−1), platform (0). |
| `deploy/database/` | The CloudNativePG `Cluster` (PostgreSQL on a persistent volume). |
| `deploy/base/` | Setup Job (database migrations), EVE server, Discord gateway, web app, default config, and `routes.yaml` (Gateway API `Gateway` + `HTTPRoute`). |
| `deploy/overlays/local/` | Local cluster settings. A `vps` overlay comes next. |
| `scripts/k8s-up.sh`, `k8s-down.sh`, `k8s-env.mjs` | The one-command start/stop and the `.env` → ConfigMap/Secret step. |

### Fast code loop without Kubernetes (optional)
For quick debugging you can run the server on your machine against the cluster's database:
`kubectl port-forward -n agent-platform svc/chatbot-db-rw 5432:5432`, set `DATABASE_URL` to the `uri` in the `chatbot-db-app` Secret (host `localhost`), then `npm run dev` and `npm run gateway`. Scale the cluster's copies to 0 first so Discord isn't answered twice:
`kubectl scale -n agent-platform deploy/agent-platform deploy/discord-gateway --replicas=0`.

### Discord bot setup
Each tenant uses its own Discord application:
1. [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** → **Bot**: reset and copy the token. Enable the **Message Content** and **Server Members** intents.
2. Invite the bot with the `bot` scope and: View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History.
3. Dashboard → bot → **Channels** → **Connect a platform identity** → Discord: paste the token. Discord confirms the application; the platform stores the token encrypted and starts listening within 30 seconds.
4. Make a private `#maintainers` channel and add the bot. Right-click the server icon → **Copy Server ID**, and the channel → **Copy Channel ID** (Developer Mode on), then link `discord:<server id>:<channel id>` as a **provider** channel.

### WhatsApp Business setup
**From the dashboard (each provider, their own number):** bot → **Channels** → **Connect a platform identity** → WhatsApp: enter the phone number id, a permanent access token and the app secret. After Meta confirms the number, the row shows the **webhook link and verify token** to paste into Meta's webhook settings (steps 4–4c below still apply to the Meta app). There is no deployment-wide number.

1. [developers.facebook.com/apps](https://developers.facebook.com/apps) → **Create App** (Business) → add **WhatsApp**.
2. **WhatsApp → API Setup**: copy the **Phone Number ID** and **Access Token**; add your own number as a test recipient.
3. **App Settings → Basic**: copy the **App Secret**. Choose any random **Verify Token**.
4. Meta needs a public HTTPS address for the webhook: a server deployment, or for a local test a temporary tunnel (`cloudflared tunnel --url http://localhost:8080`, not part of the project). In **Use cases → Customize → Production setup → Configure Webhooks**, set the webhook link shown for your number in the dashboard (`https://<your host>/eve/v1/whatsapp?connection=<id>`) as the Callback URL with the verify token shown there, and subscribe to **messages**.
4a. Use a permanent token: Business settings → System users → add an admin system user, assign the app and the WhatsApp account, and generate a token that never expires (`whatsapp_business_messaging`, `whatsapp_business_management`). The token on the API Setup page expires after about a day.
4b. Subscribe the app to the WhatsApp Business Account, or real messages never reach the webhook: `curl -X POST "https://graph.facebook.com/v25.0/<WABA id>/subscribed_apps" -H "Authorization: Bearer <token>"`.
4c. Publish the app (App settings → Basic needs a privacy policy URL, category and icon). Outbound messages also need a verified business; without it Meta accepts but does not deliver them (error 131031).
5. For WhatsApp handoffs to a staff member, link `whatsapp:<phone number id>:<staff number, digits only>` as a provider channel. WhatsApp only lets a business message someone who wrote to it in the last 24 hours, so the staff member messages the bot first; if they haven't, the handoff fails honestly.

### WhatsApp emulator (EMULATED, for demonstrations)
**This is an emulator, not Meta.** Without access to Meta's WhatsApp Business API, the WhatsApp integration can be demonstrated with the deployment's WhatsApp emulator (`emulator/whatsapp-emulator.mjs`). It answers the parts of Meta's WhatsApp Cloud API the platform uses, in Meta's formats:
- Graph API `GET /v25.0/<phone number id>` and `POST /v25.0/<phone number id>/messages` (text, reactions, interactive, read receipts, typing indicators), checked against the number's Bearer token.
- Meta's error envelope (`OAuthException` 190 for a bad token, code 100 / subcode 33 for another number's token, code 100 for a malformed request).
- The webhook verification handshake (`hub.mode`, `hub.verify_token`, `hub.challenge`) before a callback URL is saved.
- Inbound messages as Meta's webhook payload, signed `X-Hub-Signature-256` with the number's app secret, plus `sent` / `delivered` statuses for replies.

The platform's side is unchanged: the same WhatsApp adapter, EVE Chat SDK gateway, tenant connection form, encrypted credentials and webhook link. A connection is either live or emulated, and the emulator's address is the deployment's setting (`WHATSAPP_EMULATOR_URL`), never a tenant-supplied URL. There are two local-demo differences: http callback URLs are accepted, and a callback on `localhost` is delivered to the platform inside the cluster.

**Set up and try it** (local cluster from `npm run k8s:up`):
1. Open http://localhost:8080/emulator/ → **Create number** (e.g. "Front Desk demo"). It shows a demo phone number id, access token and app secret.
2. Dashboard → bot → **Channels** → **Connect a platform identity** → WhatsApp → Service **WhatsApp emulator (demo, not Meta)**. Paste the three values → **Verify and connect**. The row shows "… (emulated)", the **emulator webhook link** and the **verify token**.
3. In the emulator, paste that link and verify token under **Configure webhook** → **Verify and save**. The emulator checks them the way Meta does.
4. Chat in the emulator's phone panel. The bot answers there, and handoffs, team answers and schedules work exactly as on Discord. To hand questions to a WhatsApp staff member, link `whatsapp:<phone number id>:<staff number>` as a provider channel and chat as that number in a second emulator panel.
5. `npm run test:whatsapp-emulator` runs this end to end through the real adapter (19 checks).

On a public deployment, set `EMULATOR_PASSWORD` in `.env` to protect the emulator's page.

**Switching to live WhatsApp** needs no code change. Connect the real number with Service **Meta WhatsApp Cloud API (live)** and Meta's credentials (steps 1–5 above), and set the webhook in Meta's dashboard.

## What to test
1. **Team gives info.** In `#maintainers`: *"@bot Remember: the weekly sync is every Saturday 8pm IST on Google Meet."* → saved.
2. **Known answer.** DM: *"When is the weekly sync?"* → answered from that.
3. **Unknown answer, no blocking.** DM: *"Can I get a one-week extension on my issue?"* → the bot's plain-text message, ending `Ref: #ABC123`, appears for the team; other questions still get answers meanwhile.
4. **Answer routed back.** A team member answers the bot (mention or reply), e.g. *"#ABC123 yes, one week is fine"* → the bot confirms; the asker gets the answer in their own chat; the request is resolved and the answer saved per the bot instructions.
5. **No re-forwarding.** Ask again → answered from the saved answer.
6. **Mention setting.** By default, group messages need an @mention or a reply to the bot. With `requireMention=false`, untagged questions are answered and chit-chat is ignored. DMs always work.
7. **History search.** Refer to something said much earlier → found with `search_conversation_history`.
8. **No route, no false promise.** With no team channel linked, the bot says it couldn't contact anyone instead of claiming it forwarded.
9. **Web chat.** Sign in at http://localhost:8080, open the bot → **Chat**, and ask the same questions; a team answer shows up after **Refresh**.
10. **Dashboard roles.** Members see settings read-only; admins edit bots, channels, context and secrets; owners manage members; platform admins set grants and see **Users**.
11. **Same flow on WhatsApp.** Message the WhatsApp test number; with a WhatsApp staff destination, the handoff goes to that person's chat.
12. **Isolation.** `npm run test:isolation`: conversation context and history never appear in another conversation; shared context appears everywhere.

## Roadmap
1. VPS deployment: K3s on a server with the same manifests, an image registry, and database backups.
2. Trusted API executor using the vault; speech-to-text.
3. WhatsApp outbound on a verified business account.
4. Tasks and outbox; owner-initiated messages.

## Browser checks (local)

```bash
# 1. PostgreSQL with a database, and in .env: AUTH_DEV_PASSWORD_LOGIN=true, VAULT_KEY=<any long string>,
#    PLATFORM_ADMIN_EMAILS=admin@example.test (tests/browser/seed.sh creates the test tenant and accounts),
#    CHATBOT_AI_CONFIG={"base_url":"http://localhost:4010/v1","model":"mock"}
npm run setup
npm run mock-llm &          # stand-in model
npm run dev &               # EVE server on :3000
npm run web:start &         # web server on :3001
npm run web:dev &           # the app on http://localhost:8080 (forwards /api and /eve/v1/web)
pip install playwright && python -m playwright install chromium
npm run test:browser        # screenshots in docs/browser-evidence/
```
