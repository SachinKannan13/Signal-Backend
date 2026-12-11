# Deploying signal_backend to AWS EC2

This service was originally built for Vercel (see `vercel.json` / `api/index.js` —
kept, harmless, unused once deployed this way). This doc covers running it as a
normal persistent Node process on EC2, which is a better fit for its
fire-and-forget Gen 2 background job (see "Background job model" below).

## What changed in the code for this move

1. **Removed `@vercel/functions`'s `waitUntil()`** ([routes/signal.js](routes/signal.js)).
   It was a no-op outside Vercel anyway (confirmed by reading the package source —
   `getContext()` returns `{}` off-Vercel, so `waitUntil` silently did nothing).
   The Gen 2 background call now just runs directly; a persistent process's event
   loop keeps it alive on its own.
2. **Fixed an unbounded memory leak in the rate limiter** ([middleware/rateLimiter.js](middleware/rateLimiter.js)).
   It's keyed per-IP and runs before the API-key check, so any internet request
   (bots/scanners included) used to create a bucket entry that was never evicted.
   Harmless on Vercel (instances recycle constantly); a real slow leak on a
   long-lived EC2 process. Now sweeps expired buckets on a timer.
3. **Graceful shutdown drains in-flight Gen 2 jobs** ([index.js](index.js)).
   `SIGTERM`/`SIGINT` now wait up to 25s for any in-flight recommendation job
   (and its callback delivery) to finish before the process exits, instead of
   silently dropping whatever was mid-flight on every deploy/restart. See
   "Shutdown timeout" below — your process manager's kill timeout must exceed
   this.

## Background job model — read this before choosing an architecture

`POST /api/signal` responds to aspire_backend in ~2-3s (Gen 1), then keeps
running in the background to generate and deliver the Gen 2 recommendation via
a callback (`services/aspireCallback.js`) — there is no pull/GET fallback, so a
lost Gen 2 job is a lost recommendation.

- **On a persistent process (this doc's approach):** the background job just
  runs on Node's event loop. It survives fine across requests. It's only lost
  if the *process itself* dies mid-job (deploy restart, crash, OOM, `kill -9`,
  instance reboot). The graceful-shutdown fix above covers the common case
  (deliberate restarts). A hard crash mid-job still loses that one
  recommendation — there's no persisted queue to resume from.
- **Do NOT deploy this to AWS Lambda without further changes.** Lambda freezes
  the execution environment right after the response is sent; the background
  call would very likely get cut off before it completes. This is the reason
  EC2 (or ECS/Fargate/App Runner — anything persistent) is the right target,
  not Lambda.
- **Full crash-proof durability (SQS) was deliberately deferred.** The
  in-flight pipeline state includes value objects like `UVScore` that store
  their value in a real JS private field — `JSON.stringify()` on it produces
  `{}`, so naively queuing the pipeline context would silently zero every
  score. Doing this safely means flattening to plain data first and
  reconstructing on the consumer side, which is a real feature (touches the
  recommendation-generation path) that deserves its own implementation +
  test pass, not something bolted on during an infra migration. Revisit if
  occasional lost recommendations (from crashes, not normal restarts) become
  a real problem at your traffic volume.

## AWS resources needed

- **1 EC2 instance.** Nothing CPU/memory-heavy runs here (no polling loops,
  the pipeline just makes outbound HTTPS calls) — a `t3.small` or `t4g.small`
  is plenty to start; size up only if you see real load. On-demand or a
  Savings Plan both work fine since there's no idle background work driving
  cost — the instance just sits at near-zero CPU between requests.
- **Security group:**
  - Inbound: the app port (default `3001`, or `443`/`80` if you put Nginx/an
    ALB in front) from wherever aspire_backend calls from — scope this as
    tight as you can (aspire_backend's own security group or static IP), not
    `0.0.0.0/0`. `/api/signal` is internet-callable but should not be
    internet-*discoverable* to hosts you haven't shared the URL with — the
    `ASPIRE_TO_SIGNAL_KEY` header is your real auth here regardless.
  - Outbound: HTTPS (443) to OpenRouter / Groq, and the MySQL port (3306 or
    whatever `DB_PORT` is) to your RDS/MySQL host.
- **Network reachability to the MySQL database** (same DB `backend/` uses,
  read-only credentials) — same VPC or a peering/security-group rule that
  allows this instance to reach `DB_HOST:DB_PORT`.
- Optional but recommended once this is real production: an ALB or Nginx in
  front for TLS termination (this app itself only speaks plain HTTP), plus a
  domain name.

## Deploy steps

```bash
# On the EC2 instance
sudo apt-get update && sudo apt-get install -y nodejs npm   # or use nvm / NodeSource for a current LTS (Node 20+)
git clone <your-new-repo-url> signal_backend
cd signal_backend
npm ci --omit=dev   # skips nodemon and its transitive high-severity dep — not needed in prod anyway
cp .env.example .env
# edit .env with real production values (OPENROUTER_*, DB_*, ASPIRE_TO_SIGNAL_KEY,
# SIGNAL_TO_ASPIRE_KEY, ASPIRE_CALLBACK_URL, PORT, etc.)
```

### Feedback-redesign features (always on, no `.env` lines)

Deploy this build **after** the matching aspire_backend build: Aspire creates the tables signal reads
and must understand the `none` callback status before signal sends it (see aspire_backend's
`services/aiFeedback/ARCHITECTURE.md`, "Deploying"). There is nothing to add to `.env`: domain context, `aicontexts`,
trajectory, deterministic scoring and the exact-repeat cap are always on, and every optional lookup is
tolerant of a missing table or grant.

DB grants (owner runs them; signal only ever SELECTs): the signal DB login needs `SELECT` on
`programs`, `aicontexts`, `usercoachingprofiles`, `useractstates`, `taskupdateaimetas`,
`taskUpdateRecommendations`. aspire_backend creates the four AI tables with `sequelize.sync()`; see
aspire_backend's `services/aiFeedback/ARCHITECTURE.md`. Use a service login, not a personal one. A missing table/grant is not
fatal: it logs one warning and the feature is skipped. See README "Feedback redesign features".

The new `POST /api/recommendation/regenerate` endpoint uses the same `ASPIRE_TO_SIGNAL_KEY` and the
same in-flight-job draining on SIGTERM as `/api/signal`.

### Run it as a systemd service (recommended over `nohup`/screen)

`/etc/systemd/system/signal-backend.service`:

```ini
[Unit]
Description=Aspire signal backend
After=network.target

[Service]
Type=simple
User=ec2-user
WorkingDirectory=/home/ec2-user/signal_backend
ExecStart=/usr/bin/node index.js
Restart=on-failure
RestartSec=5
# Must exceed index.js's SHUTDOWN_DRAIN_MS (25s) plus a safety margin, so
# systemd doesn't SIGKILL a process that's still draining an in-flight Gen 2
# job during a restart/deploy.
TimeoutStopSec=35
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now signal-backend
sudo systemctl status signal-backend
curl -s localhost:3001/health   # {"status":"ok", ...}
```

### Redeploying

```bash
git pull
npm ci --omit=dev
sudo systemctl restart signal-backend   # sends SIGTERM — waits for in-flight Gen 2 jobs, see graceful shutdown above
sudo systemctl status signal-backend
curl -s localhost:3001/health
```

## Health checks — do not misconfigure this

`GET /health` is cheap (no external call). `GET /health?deep=true` makes a
**real OpenRouter API call** and costs real money — it's opt-in on purpose.
Whatever you point at this instance for liveness (ALB target group health
check, an uptime monitor, a cron) **must hit plain `/health`, never
`?deep=true`.** Pointing an automated poller at the deep check on a 15-30s
interval is the single easiest way to rack up unexpected OpenRouter spend
24/7 at zero real traffic.

## Logging

`Logger` writes structured lines to stdout/stderr — `systemd`/`journald`
captures these automatically (`journalctl -u signal-backend -f`). `journald`
has its own retention/rotation (`journalctl --vacuum-time=...` or configure
`SystemMaxUse` in `/etc/systemd/journald.conf`) — set an explicit limit, the
default can grow unbounded on disk over months. If you route logs to
CloudWatch Logs instead (via the CloudWatch agent), set an explicit retention
period on the log group — it defaults to "never expire," which silently
accrues storage cost forever.

## Known single-instance limitations (fine for now, revisit only if you scale out)

- **`data/user_memory.json`** (cross-submission repetition/advice memory) is a
  local file on this instance's disk. Fine for one EC2 instance with a normal
  root/EBS volume. If you ever run more than one instance behind a load
  balancer, each instance gets its own copy — memory becomes inconsistent
  across instances. Would need to move to the shared MySQL DB or a small
  Redis/DynamoDB table to support horizontal scaling.
- **The rate limiter is in-memory, per-instance** (already noted in the code).
  Same caveat: fine for one instance, not a real limit if you scale to
  several.

## Still open from the earlier review

The three files deleted in your working tree (`.env.example`,
`AI_DEVELOPER_CHANGE_HANDOFF_2026-07-29.md`, `CALLBACK_INTEGRATION.md`) are
still untouched — you chose to leave that decision for later. Worth resolving
before you push to the new remote so the repo state is intentional rather than
accidental.
