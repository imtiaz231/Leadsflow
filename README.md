# LeadFlow

Single-platform lead response, follow-up and appointment booking for service businesses (starting with roofing). Built from the *LeadFlow Platform Concept & Development Plan*.

## Run locally
**Windows:** double-click `run.bat` (or run `run.bat` in Command Prompt). **Mac/Linux/Git Bash:** `./run.sh`.
```bash
./run.sh          # installs deps, creates .env, seeds demo data, starts on http://localhost:3000
./run.sh test     # 77 automated checks (core app + Stripe/security)
./run.sh reset    # wipe the local database
```
Requires Node.js 22.5+ (uses the built-in SQLite, so nothing needs compiling). Logins (after first run):

| Who | Login |
|---|---|
| Business owner (demo) | owner@demo.com / demo12345 |
| Agent (demo) | agent@demo.com / demo12345 |
| Platform super-admin | admin@leadflow.local / admin12345 → `/#/admin` |

Or register your own business at `/#/register`.

## 2-minute demo
1. Log in as owner → **Leads → New lead** (tick the consent box). Automation immediately sends an SMS + email (see server console: messages go through the built-in mock provider).
2. Open the lead → **Simulate customer reply**: try `I have a leak`, `can I schedule an inspection?` (AI offers real slots), then `1` (books it), `how much will it cost?` (AI escalates, never quotes), `STOP` (opt-out).
3. Check **Automation → Execution log**, **Appointments**, **Analytics**, and **Forms** (embeddable form + signed webhook curl example).
4. `DEMO_SPEED=60` in `.env` runs a "1 hour" follow-up delay in 1 minute.

## Requirement coverage (per the document)
| Module | Where |
|---|---|
| CRM & lead management (fields, timeline, search/filter/assign) | Leads page, `leads`/`activities` tables |
| Communication inbox (2-way SMS+email, templates, delivery status, opt-out, human takeover) | Conversations page, `messages`, `templates`, `suppression` |
| Automation engine (triggers, delays, conditions, stop rules, logs, retries, idempotency) | `server/engine.js`, Automation page |
| Appointment booking (types, staff, availability, slots, reschedule/cancel, reminders, no double-booking) | Appointments page, `engine.js` |
| AI assistant (intent/detail extraction, FAQ-only answers, slot suggestions, summaries, human handoff, audit trail) | `server/ai.js`, AI Assistant page |
| Analytics (volume, response time, follow-ups, qualified, booked, sources, conversion, date range) | Analytics page |
| Lead capture & integrations (embed form, signed webhook/API) | Forms page, `/form/:slug`, `/api/webhooks/*` |
| SaaS admin & billing (tenants, roles, plans, limits, super-admin) | Settings → Billing/Team, `/#/admin` |
| Security (RBAC, tenant isolation, encrypted credentials, rate limits, webhook signatures, audit log, consent/opt-out) | `server/index.js`, `server/lib.js` |

## Stripe payments
Without Stripe keys the app runs in **demo mode** (free plan switching). To take real payments, put these in `.env` (or your host's environment):
1. `STRIPE_SECRET_KEY` - Stripe Dashboard -> Developers -> API keys (start with `sk_test_...`).
2. Dashboard -> Developers -> Webhooks -> **Add endpoint** `https://YOUR-DOMAIN/api/webhooks/stripe`, events: `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`. Copy its signing secret into `STRIPE_WEBHOOK_SECRET`.
3. Set `APP_URL=https://YOUR-DOMAIN`.
4. Dashboard -> Settings -> Billing -> **Customer portal** -> Activate (so "Manage billing" works).

Prices ($99 / $250 + $200 setup / $399) are created automatically at checkout; optional `STRIPE_PRICE_*` ids override them. Test with card `4242 4242 4242 4242`. Local testing: `stripe listen --forward-to localhost:3000/api/webhooks/stripe` gives a temporary `whsec_...`.
New sign-ups get a 30-day trial; after it ends (or if canceled) lead capture and messaging are blocked until they subscribe. A failed payment gives a grace period (`past_due`) and notifies the owner. Switching plans cancels the old Stripe subscription (no proration).

## Deploy
1. Put the code in a GitHub repo. 2. Create a Render **Blueprint** from `render.yaml` (or any Docker host with a persistent volume at `/data`). 3. Fill the env vars: `APP_URL`, `SUPERADMIN_EMAIL`, a strong `SUPERADMIN_PASSWORD`, Stripe keys, Twilio/Resend keys. 4. Open `https://YOUR-DOMAIN/#/register`.
In production (`NODE_ENV=production`) the app refuses to start with default secrets. Do not run `seed` in production. Twilio: set your number's incoming-message webhook to `https://YOUR-DOMAIN/api/webhooks/twilio/<business-slug>` (POST). Backups: `npm run backup` (schedule it daily).
SQLite means **one server instance** only. Move to PostgreSQL before scaling out.

Modular monolith: Node.js (Express) + SQLite (`node:sqlite`) + a DB-backed job queue + vanilla JS dashboard. Messaging providers sit behind an adapter (`server/providers.js`: Twilio, Resend, or mock).

## Deviations from the document's suggested stack (deliberate, to run with one command)
| Document | This build | Production path |
|---|---|---|
| Next.js/React + TypeScript | Vanilla JS SPA served by Express | Port UI to Next.js; the REST API is unchanged |
| PostgreSQL | SQLite file | Swap `db.js` (SQL is standard; every table has `org_id`) |
| Redis + BullMQ | `jobs` table polled every second (delays, retries w/ backoff, idempotency keys) | Replace `enqueue`/`tick` in `engine.js` with BullMQ |
| WebSockets | Notification polling every 6s | Add WS/SSE on the notification insert |
| Stripe | Stripe Checkout + Billing Portal + signed webhooks (`server/billing.js`, no SDK needed) | Add Stripe keys to `.env` |
| Docker/VPS | `Dockerfile`, `render.yaml`, `/healthz`, `npm run backup` | See *Deploy* below |

## Before real customers
- Add Twilio/Resend credentials (Integrations page or `.env`); register 10DLC with your SMS provider.
- Get TCPA / CAN-SPAM compliance advice. The app records consent, honors STOP, and appends opt-out text to email, but it is not legal advice.
- Appointment times are stored as the business's local wall-clock time (set the time zone under Settings).
- Set strong secrets, use HTTPS (hosts like Render provide it) and schedule `npm run backup`.

## Troubleshooting
- **Blank page:** hard-refresh with Ctrl+F5. If it persists, press F12 → Console and send the red error text.
- **Windows:** use `run.bat`. Needs Node.js 22.5+ (no Visual Studio / compiling required).
