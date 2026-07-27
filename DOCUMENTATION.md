# signal_backend — Deep-Dive Documentation

Standalone Node/Express microservice, fully self-contained and deployed to
Vercel. Talks to `aspire_backend` (a separate production service, different
host/container) over HTTP. This document covers **only** `signal_backend/` —
its purpose, its exact request flow, every file in it, its data shapes, its
API contract, how to run and test it, and the known gaps/next steps.

---

## Table of contents

1. [What problem this solves](#1-what-problem-this-solves)
2. [Design principles](#2-design-principles)
3. [Architecture diagram](#3-architecture-diagram)
4. [The exact request flow](#4-the-exact-request-flow)
5. [File-by-file reference](#5-file-by-file-reference)
6. [Data shapes](#6-data-shapes)
7. [API reference](#7-api-reference)
8. [Environment variables](#8-environment-variables)
9. [Setup & running](#9-setup--running)
10. [Deploying to Vercel](#10-deploying-to-vercel)
11. [Sample requests](#11-sample-requests)
12. [Verification / testing](#12-verification--testing)
13. [Error handling philosophy](#13-error-handling-philosophy)
14. [Concurrency model](#14-concurrency-model)
15. [Isolation & storage guarantees](#15-isolation--storage-guarantees)
16. [Known open questions](#16-known-open-questions)
17. [Troubleshooting](#17-troubleshooting)

---

## 1. What problem this solves

`aspire_backend` needs a way to send a participant's habit update ("signal")
to an evaluation engine and get feedback back **fast** (a few seconds),
without also waiting for the slower, less time-critical recommendation text.
`signal_backend` is a small, independent, **stateless** service that:

- Accepts one signal per participant update: `{ userId, taskId, textUpdate, programId? }`.
- Looks up, via read-only queries against aspire's production database, who
  the user is, what the task is, and which numbered update this is for that
  user+task.
- Runs the UVS/EQS scoring + feedback engine (vendored into `engine/` — see
  §2 and §15).
- Returns feedback + scores synchronously (~2-3s).
- Generates the recommendation **afterward**, in the background, and
  delivers it to `aspire_backend` via an HTTP callback — the only delivery
  path (no pull/GET fallback).

`signal_backend` **never writes to a database and never creates a table.**
It reads (users, customers, tasks, and `taskUpdateFeedbacks` — all read-only)
and it computes. Every write — the feedback row, the recommendation row,
everything — is done by `aspire_backend`.

It is deliberately small: one new orchestration class
(`services/SignalProcessor.js`), a callback helper
(`services/aspireCallback.js`), two small repositories, two routes, and a
composition-root factory. Everything else — domain entities, scoring math,
AI prompt construction, retry/rate-limit logic — lives in `engine/`, a
self-contained copy of the relevant slice of the main backend's evaluation
engine.

---

## 2. Design principles

| Principle | How it's enforced here |
|---|---|
| **Fully self-contained deployable unit** | `engine/` is a vendored copy of the domain-pure evaluation engine (entities, services, providers, pipeline stages, `WeightedScoringStrategy`, `Logger`/`RetryHandler`/`RateLimiter`/`UserMemoryStore`/`MySQLPool`, `AppConfig`, `errors`). Every `require()` in `signal_backend/` resolves inside `signal_backend/` itself — zero paths reach outside this folder. `signal_backend` deploys with its own `node_modules`, its own `.env`, no sibling `backend/`, `frontend/`, or `test_backend/` folder needed at runtime. |
| **No storage ownership** | `signal_backend` never writes to a database and never creates a table. `repositories/UserTaskLookupRepository.js` and `repositories/FeedbackRepository.js` only ever run read-only `SELECT`s (bound parameters, never string interpolation, never the `password` column). There is no `RecommendationRepository` — Gen 2 has nothing to persist. |
| **Delivery, not storage, for Gen 2** | The recommendation is pushed to `aspire_backend` via an HTTP callback (`services/aspireCallback.js`) as soon as it's computed — never written to a local file or table. Retries a couple of times with backoff on non-2xx; logs loudly on exhausted retries since there is no fallback path. |
| **Serverless-safe** | `index.js` guards `app.listen()` behind `require.main === module` so the same Express app can run as a Vercel function (`api/index.js` + `vercel.json`) or as a local long-lived process. Gen 2's background work is wrapped in Vercel's `waitUntil()` (`routes/signal.js`) so a frozen/torn-down function instance can't silently drop it. `MySQLPool`'s connection limit is kept small (see `engine/infrastructure/db/MySQLPool.js`) since many concurrent Vercel instances can each hold their own pool. |
| **Never throws past the background boundary** | `SignalProcessor#runBackgroundRecommendation` wraps every step in try/catch. A crash in Gen 2 can never take down the process or leak into an HTTP response that has already been sent. |
| **Auth on both directions** | Inbound `POST /api/signal` requires `x-api-key: ASPIRE_TO_SIGNAL_KEY`. Outbound recommendation callback sends `x-api-key: SIGNAL_TO_ASPIRE_KEY`. |

---

## 3. Architecture diagram

```
                         ┌─────────────────────────────┐
                         │   aspire_backend             │
                         │   (separate host/container)  │
                         └──────────────┬───────────────┘
                                        │ POST /api/signal
                                        │ x-api-key: ASPIRE_TO_SIGNAL_KEY
                                        │ { userId, taskId, textUpdate, programId? }
                                        ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ signal_backend/  (Vercel function, or own Node process locally)           │
│                                                                             │
│  routes/signal.js ──► services/SignalProcessor.js                         │
│                              │                                             │
│                              │  Promise.all( Branch A, Branch B, Branch C )│
│                              │                                             │
│         Branch A: users → customers        (MySQL, read-only)             │
│         Branch B: tasks                     (MySQL, read-only)            │
│         Branch C: taskUpdateFeedbacks       (MySQL, read-only —           │
│                    COUNT for updateCount,    owned & written by aspire)   │
│                    latest row for reflection)                             │
│                              │                                             │
│                              ▼                                             │
│                     new HabitUpdate({ ... })   ◄── engine/domain          │
│                              │                                             │
│                              ▼                                             │
│      pipeline.processInteractiveFeedback()     ◄── engine/pipeline        │
│                (GEN 1 — blocking)                                          │
│                              │                                             │
│                              ▼                                             │
│                    HTTP 201 response sent ─────────────────► aspire_backend│
│                    (aspire writes the taskUpdateFeedbacks row from this)  │
│                              │                                             │
│                              │ (response already sent — waitUntil() keeps │
│                              │  this invocation alive until it resolves)  │
│                              ▼                                             │
│    pipeline.processInteractiveRecommendation()  ◄── engine/pipeline       │
│                (GEN 2 — background)                                       │
│                              │                                             │
│                              ▼                                             │
│         services/aspireCallback.js — POST the result, retry on failure    │
│                                                                             │
└──────────────────────────────┬──────────────────────────────────────────┘
                                │ POST {ASPIRE_CALLBACK_URL}
                                │ x-api-key: SIGNAL_TO_ASPIRE_KEY
                                │ { feedbackId, recommendation, status: 'ready'|'failed' }
                                ▼
                         ┌─────────────────────────────┐
                         │   aspire_backend             │
                         │   flips its own pending row   │
                         │   to ready, in its own DB     │
                         └─────────────────────────────┘
```

---

## 4. The exact request flow

### Step 0 — auth + validation

`index.js` mounts `requireApiKey` (in `routes/signal.js`) in front of the
router — a request without a matching `x-api-key: ASPIRE_TO_SIGNAL_KEY`
header gets `401` before anything else runs. `routes/signal.js` then rejects
the request with `400` if `userId`, `taskId`, or `textUpdate` is missing from
the JSON body (`textUpdate` must be a string, but an **empty** string is
allowed — an empty update is a valid domain case, handled downstream by
`HabitUpdate.isEmpty()` / the pipeline's `ValidationStage`). `programId` is
accepted optionally and passed through, unvalidated, to Branch C.

### Step 1 — three concurrent branches (`SignalProcessor#processSignal`)

```js
const [{ user, companyName }, task, { updateCount, previous }] = await Promise.all([
  branchA, // getUserById → getCompanyName
  branchB, // getTaskById
  branchC, // feedbackRepository.getHistoryForUserTask
]);
```

- **Branch A** — `userTaskLookupRepository.getUserById(userId)`. If no row,
  throws `NotFoundError('user not found')` (mapped to HTTP 404). On success,
  immediately follows up with `getCompanyName(user.customerId)` (sequential
  *within* branch A, since it needs `customerId` from the first query — but
  this whole branch runs concurrently with B and C).
- **Branch B** — `userTaskLookupRepository.getTaskById(taskId)`. If no row,
  throws `NotFoundError('task not found')` (mapped to HTTP 404).
- **Branch C** — `feedbackRepository.getHistoryForUserTask(userId, taskId, { programId })`.
  Runs two read-only queries against aspire's `taskUpdateFeedbacks` table
  concurrently: `COUNT(*)` (for `updateCount`) and the most recent row by
  `updateCount`/`createdAt` (for the reflection-check "previous" context). No
  row found → this is update #1. A row found → the reflection loop threads
  its `feedback` text into Gen 1's prompt.

If either Branch A or B rejects, `Promise.all` short-circuits and the error
propagates up to the route handler, which maps `NotFoundError` → 404.

### Step 2 — build the domain entity

```js
new HabitUpdate({
  name:            user.name,
  userId:          String(userId),
  empId:           String(userId),
  programName:     companyName || 'Aspire',
  taskName:        task.taskName,
  taskDescription: task.taskDescription,
  textUpdate:      textUpdate ?? '',
});
```

`HabitUpdate` is `engine/domain/entities/HabitUpdate.js`, required
unmodified from the vendored engine.

### Step 3 — GEN 1 (blocking)

```js
const gen1 = await pipeline.processInteractiveFeedback(habitUpdate, { previous });
```

`pipeline` is `engine/pipeline/AIProcessingPipeline.js`, wired with the real
`OpenRouterProvider` via `factory/SignalBackendFactory.js`. This one call
runs: `ValidationStage → RepetitionStage → AIEvaluationStage (UVS + EQS +
feedback + reflection check) → FeedbackStage → ScoringStage`. It never
throws — on internal failure it returns a safe fallback result instead.

### Step 4 — respond `201`

`routes/signal.js` sends the response as soon as `processSignal()` resolves.
Nothing is persisted by `signal_backend` at this point — `aspire_backend` is
expected to write the `taskUpdateFeedbacks` row right after receiving this
response, which is what Branch C will read as history on the *next* signal
for this user+task. `recommendationStatus` is always `"pending"` in this
response — Gen 2 hasn't started yet, and its result is never returned by this
endpoint (delivered later via the callback).

### Step 5 — GEN 2 (background, kept alive via `waitUntil`)

```js
waitUntil(
  signalProcessor.runBackgroundRecommendation(outcome).catch(...)
);
```

Inside `runBackgroundRecommendation`:

1. `pipeline.processInteractiveRecommendation(habitUpdate, gen1)` — runs
   `RecommendationGenerationStage → RecommendationStage`, reusing the same
   `context` object Gen 1 built (framework scores + feedback + prior advice
   from `UserMemoryStore`).
2. `services/aspireCallback.js#deliverRecommendationCallback` — `POST`s
   `{ feedbackId, recommendation, status: 'ready' }` (or
   `{ feedbackId, status: 'failed' }`) to `ASPIRE_CALLBACK_URL` with
   `x-api-key: SIGNAL_TO_ASPIRE_KEY`. Retries up to 3 times with a linear
   backoff on non-2xx/network error. If every attempt fails, logs a loud
   `error` (not just a per-request warning) since that recommendation is now
   permanently lost — there's no local place it could be re-read from later.
3. If *anything* above throws unexpectedly, the outer try/catch in
   `SignalProcessor` logs it and still attempts the callback with a
   `status: 'failed'` payload and a generic fallback message — this path is
   guaranteed to never produce an unhandled rejection or crash the process.

---

## 5. File-by-file reference

```
signal_backend/
├── .env                              # real secrets, not for version control
├── .env.example                      # template
├── package.json / package-lock.json
├── nodemon.json
├── vercel.json                       # Vercel routing config
├── index.js                          # Express app assembly (app.listen guarded)
├── api/
│   └── index.js                      # Vercel serverless entry point
├── engine/                           # vendored, self-contained evaluation engine
│   ├── config/AppConfig.js
│   ├── domain/                       # entities, valueObjects, constants
│   ├── dto/                          # (not currently required by signal_backend)
│   ├── errors/
│   ├── infrastructure/               # Logger, RetryHandler, RateLimiter,
│   │                                 # UserMemoryStore, db/MySQLPool
│   ├── interfaces/
│   ├── pipeline/                     # AIProcessingPipeline + all 7 stages
│   ├── providers/                    # OpenRouterProvider(s) + MockProvider(s)
│   ├── services/                     # TextNormalizer, UVSValidator, EQSCalculator,
│   │                                 # HabitScorer, FeedbackEngine, RecommendationEngine, ...
│   └── strategies/WeightedScoringStrategy.js
├── factory/
│   └── SignalBackendFactory.js       # composition root
├── repositories/
│   ├── UserTaskLookupRepository.js   # MySQL reads: users, customers, tasks
│   └── FeedbackRepository.js         # MySQL reads: taskUpdateFeedbacks (read-only)
├── services/
│   ├── SignalProcessor.js            # the orchestration logic (see §4)
│   └── aspireCallback.js             # Gen 2 delivery — retry/backoff/logging
├── routes/
│   ├── signal.js                     # POST /api/signal + requireApiKey middleware
│   └── health.js                     # GET /health
├── scripts/
│   └── verify-signal.js              # dependency-free smoke test
├── data/
│   └── user_memory.json              # created at runtime, gitignored — the ONLY
│                                      # local file this service still writes
├── README.md
└── DOCUMENTATION.md                   # this file
```

### `index.js`

Loads `.env`, calls `createSignalBackend()`, builds a `SignalProcessor`
(wired with the aspire callback URL/key from `process.env`), mounts
`/health` and `/api/signal` (the latter behind `requireApiKey`), installs a
global Express error handler, kicks off `mysqlPool.healthCheck()`
(fire-and-forget — never blocks boot), warns loudly at boot if the callback
env vars aren't set, and exports `{ app }`. Only starts a real
`app.listen()` (and registers `SIGTERM`/`SIGINT` shutdown handlers) when run
directly (`require.main === module`) — on Vercel, `api/index.js` requires
this module and just uses the exported `app` per-invocation.

### `api/index.js`

Vercel's entry point. Re-exports `{ app }` from `../index.js`. `vercel.json`
routes every path (`/health`, `/api/signal`) through this file.

### `engine/`

A vendored copy of the relevant slice of the main backend's evaluation
engine — domain entities, pipeline stages, OpenRouter providers, scoring
services, `WeightedScoringStrategy`, infrastructure (`Logger`,
`RetryHandler`, `RateLimiter`, `UserMemoryStore`, `MySQLPool`), `AppConfig`,
and `errors`. Copied in (not required from a sibling folder) so
`signal_backend` has zero `require`/`import` paths reaching outside its own
folder — see §2. Also includes `MockProvider` / `MockRecommendationProvider`
and the two `IIdentifiable`/`IHealthCheckable` interfaces they implement,
used only by `scripts/verify-signal.js`.

One intentional divergence from the source: `engine/infrastructure/db/MySQLPool.js`
uses `connectionLimit: 3` instead of `10` — see the comment in that file and
§2's "Serverless-safe" row.

**Not in scope for this service, and not changed here:** the
scoring/feedback/recommendation logic itself (UVS/EQS calculation,
`FeedbackEngine`, `RecommendationEngine`, prompt content, pipeline stages).
`engine/` should be treated as a snapshot to keep in sync with the source
backend when that logic changes upstream, not a place to make new business
logic changes.

### `factory/SignalBackendFactory.js`

The single place that knows every concrete class in play. Assembles, in
order:

1. `Logger`, `RetryHandler`, `RateLimiter` (infrastructure).
2. `UserMemoryStore`, pointed at `signal_backend/data/user_memory.json`.
3. `OpenRouterProvider` + `OpenRouterRecommendationProvider` (real AI calls,
   using this process's own `.env`).
4. The scoring stack: `WeightedScoringStrategy`, `TextNormalizer`,
   `RepetitionAnalyzer`, `UVSValidator`, `EQSCalculator`, `HabitScorer`,
   `FeedbackEngine`, `RecommendationEngine`.
5. All seven pipeline stages + `AIProcessingPipeline`.
6. `MySQLPool` — this service's own connection pool, meant to be pointed at
   **read-only** credentials in production (`SELECT` only on `users`,
   `customers`, `tasks`, `taskUpdateFeedbacks`).
7. `UserTaskLookupRepository(mysqlPool, ...)`.
8. `FeedbackRepository(mysqlPool, ...)` — read-only, no file path, no
   separate recommendation repository (there's nothing for Gen 2 to
   persist).

Returns everything `index.js` needs: `{ pipeline, aiProvider,
recommendationProvider, memoryStore, mysqlPool, userTaskLookupRepository,
feedbackRepository, config, logger }`.

### `repositories/UserTaskLookupRepository.js`

Unchanged from before — three read-only methods, each a single
bound-parameter query:

| Method | Query | Returns |
|---|---|---|
| `getUserById(userId)` | `SELECT id, name, customerId FROM users WHERE id = ? LIMIT 1` | `{ id, name, customerId }` or `null` |
| `getCompanyName(customerId)` | `SELECT name AS companyName FROM customers WHERE id = ? LIMIT 1` | `{ companyName }` or `null` |
| `getTaskById(taskId)` | `SELECT id, taskName, taskDescription FROM tasks WHERE id = ? LIMIT 1` | `{ id, taskName, taskDescription }` or `null` |

Never selects `password`. Never writes.

### `repositories/FeedbackRepository.js`

Read-only. One method:

| Method | Behavior |
|---|---|
| `getHistoryForUserTask(userId, taskId, { programId })` | Runs `SELECT COUNT(*) ... FROM taskUpdateFeedbacks WHERE userId = ? AND taskId = ? [AND programId = ?]` and, concurrently, a `SELECT ... ORDER BY updateCount DESC, createdAt DESC LIMIT 1` against the same table. Returns `{ updateCount: count + 1, previous: { taskName, taskDescription, textUpdate, feedback } | null }`. If `programId` is provided, it's added as an extra `AND` filter on both queries. If MySQL is disabled, returns `{ updateCount: 1, previous: null }` and logs a warning (rather than throwing) so local dev without a DB doesn't hard-fail — production requests still 500 in that case because `UserTaskLookupRepository`'s own queries will throw first. |

### `services/SignalProcessor.js`

The only new business-logic file. Exports `SignalProcessor` and
`NotFoundError`. Two public methods:

- `processSignal({ userId, taskId, textUpdate, programId })` — runs the
  entire synchronous path in [§4](#4-the-exact-request-flow) and returns
  `{ feedbackId, userId, taskId, programId, updateCount, gen1, habitUpdate,
  createdAt }`. `feedbackId` here is a locally generated correlation string
  (`` `${userId}:${taskId}:${updateCount}:${Date.now()}` ``) — signal_backend
  persists nothing, so this exists purely so aspire can match the eventual
  Gen 2 callback to the Gen 1 response that triggered it.
- `runBackgroundRecommendation(outcome)` — runs Gen 2 + the callback
  delivery, never throws.

### `services/aspireCallback.js`

`deliverRecommendationCallback(payload, { callbackUrl, apiKey, logger, ... })`
— `POST`s the payload with `x-api-key`, retrying up to `retryAttempts`
(default 3) times with a linear backoff (`backoffMs * attempt`, default
500ms) on non-2xx or network error. Returns `true` on success, `false` if
every attempt failed or the config is missing (in which case it logs an
`error` immediately without attempting a request). `fetchFn` and `delayFn`
are injectable for tests (see `scripts/verify-signal.js`).

### `routes/signal.js`

Exports `createSignalRouter` and `requireApiKey`. `requireApiKey` checks
`req.headers['x-api-key']` against `process.env.ASPIRE_TO_SIGNAL_KEY`,
`401`s on mismatch. The router's `POST /` (mounted at `/api/signal`, behind
`requireApiKey`) validates the body, calls `signalProcessor.processSignal()`,
maps `NotFoundError` → 404 and `ValidationError` (from `engine/errors`,
thrown by `HabitUpdate`'s constructor) → 400, anything else unexpected → 500
(logged). On success, sends the `201` response, **then** wraps
`signalProcessor.runBackgroundRecommendation(outcome)` in Vercel's
`waitUntil()`.

### `routes/health.js`

`GET /` (mounted at `/health`). Returns `{ status: 'ok', service:
'aspire-habit-evaluator-signal-backend', aiProvider: aiProvider.getName(),
recommendationProvider: recommendationProvider.getName() }`. Always `200` —
doesn't check MySQL or provider health.

### `scripts/verify-signal.js`

Dependency-free smoke test (no real MySQL server, no real OpenRouter calls,
no real HTTP calls for the callback, no running HTTP server). See
[§12](#12-verification--testing).

---

## 6. Data shapes

### `taskUpdateFeedbacks` (owned by aspire, read-only from here)

Not this service's schema to define — documented here only so
`FeedbackRepository`'s queries make sense. One row per update, written by
aspire right after our Gen 1 response comes back:

```
userId, taskId, updateCount, feedback, taskName, taskDescription,
textUpdate, createdAt, scores..., (optionally) programId
```

### `data/user_memory.json`

The only file this service still writes. Managed entirely by
`engine/infrastructure/UserMemoryStore.js` (unmodified). Tracks, per
user+task: the last N raw update texts (for cross-signal repetition
detection) and the last recommendation given (so Gen 2 is told not to repeat
it verbatim). On Vercel this file lives on an ephemeral filesystem — see
[§16](#16-known-open-questions).

---

## 7. API reference

### `POST /api/signal`

**Headers:** `x-api-key: <ASPIRE_TO_SIGNAL_KEY>` (required, `401` otherwise).

**Request body:**

| Field | Type | Required | Notes |
|---|---|---|---|
| `userId` | number | yes | Must exist in the `users` table. |
| `taskId` | number | yes | Must exist in the `tasks` table. |
| `textUpdate` | string | yes | May be `''` (empty update is a valid domain case). |
| `programId` | number/string | no | Forward-compatible — accepted and passed through to the `taskUpdateFeedbacks` read query as an extra filter if present; not required. |

**Success — `201`:**

```json
{
  "feedbackId": "123:45:2:1753601234567",
  "userId": 123,
  "taskId": 45,
  "updateCount": 2,
  "feedback": "…18-30 words…",
  "scores": {
    "uvs": 78,
    "eqs": 2,
    "score": 81.5,
    "validityLabel": "GOOD",
    "qualityLabel": "High-Quality Execution"
  },
  "reflectedPrevFeedback": "yes",
  "recommendationStatus": "pending"
}
```

`reflectedPrevFeedback` is `na` (first update, or model didn't return a
verdict) or one of `yes | partial | no` (subsequent updates).

**Errors:**

| Status | Body | Cause |
|---|---|---|
| 401 | `{ "error": "Unauthorized" }` | Missing/incorrect `x-api-key`. |
| 400 | `{ "error": "userId, taskId, and textUpdate are required" }` | One of the three required fields is missing from the JSON body. |
| 400 | `{ "error": "<ValidationError message>" }` | `HabitUpdate` construction failed. |
| 404 | `{ "error": "user not found" }` | No row in `users` for `userId`. |
| 404 | `{ "error": "task not found" }` | No row in `tasks` for `taskId`. |
| 500 | `{ "error": "Internal server error" }` | Unexpected failure (e.g. MySQL unreachable). Logged server-side with full context. |

The recommendation is **never** returned by this endpoint. It's delivered
later, asynchronously, via a `POST` from this service to
`ASPIRE_CALLBACK_URL`:

```
POST {ASPIRE_CALLBACK_URL}
x-api-key: {SIGNAL_TO_ASPIRE_KEY}
Content-Type: application/json

{ "feedbackId": "<same id returned above>", "recommendation": "...", "status": "ready" }
```

or `{ "feedbackId": "...", "status": "failed" }` on failure.

### `GET /health`

No auth required.

```json
{
  "status": "ok",
  "service": "aspire-habit-evaluator-signal-backend",
  "aiProvider": "OpenRouter",
  "recommendationProvider": "OpenRouterRecommendation"
}
```

---

## 8. Environment variables

See `.env.example` for the full annotated template. Most are read via
`engine/config/AppConfig.js` (the vendored `AppConfig` — required unmodified,
same frozen-singleton pattern as the source backend). The four aspire-
integration variables (`ASPIRE_TO_SIGNAL_KEY`, `SIGNAL_TO_ASPIRE_KEY`,
`ASPIRE_CALLBACK_URL`) are read directly from `process.env` in `index.js` /
`routes/signal.js` — they're specific to this service's integration, not
part of the shared engine config.

| Variable | Required? | Default | Purpose |
|---|---|---|---|
| `PORT` | no | `3001` (set to `4002` here) | HTTP port for local dev; irrelevant on Vercel. |
| `OPENROUTER_API_KEY` | **yes** | — | OpenRouter account key. |
| `OPENROUTER_HTTP_REFERER` | **yes** | — | Required by OpenRouter's attribution policy. |
| `OPENROUTER_APP_NAME` | **yes** | — | Sent as `X-Title` header. |
| `OPENROUTER_MODEL_EVALUATION` | no | `deepseek/deepseek-v4-flash` | Model for the Gen 1 call. |
| `OPENROUTER_MODEL_RECOMMENDATION` | no | falls back to default | Model for the Gen 2 call. |
| `OPENROUTER_MAX_TOKENS_EVALUATION` | no | `1400` | Completion token budget, Gen 1. |
| `OPENROUTER_MAX_TOKENS_RECOMMENDATION` | no | `600` | Completion token budget, Gen 2. |
| `OPENROUTER_DISABLE_REASONING` | no | `true` | Sends `reasoning:{enabled:false}` so hybrid-reasoning models don't burn the budget on invisible thinking tokens. |
| `MAX_RETRY_ATTEMPTS` | no | `3` | Retries per AI provider call before giving up. |
| `RATE_LIMIT_DELAY_MS` | no | `300` | Minimum delay enforced between consecutive AI calls. |
| `MEMORY_ENABLED` | no | `true` | Master switch for `UserMemoryStore`. |
| `MEMORY_FILE_PATH` | no | `data/user_memory.json` | Relative paths resolve against `signal_backend/`. |
| `MEMORY_MAX_UPDATES_PER_TASK` | no | `10` | FIFO cap on remembered raw update texts per user+task. |
| `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | no (needed for MySQL features) | host `127.0.0.1`, port `3306`, rest empty | **Read-only** credentials — `SELECT` only on `users`, `customers`, `tasks`, `taskUpdateFeedbacks`. Empty `DB_USER`/`DB_NAME` disables MySQL entirely. |
| `DB_TIMEZONE` | no | `+05:30` | Used for `CONVERT_TZ` health probe. |
| `ASPIRE_TO_SIGNAL_KEY` | **yes** (for production auth) | — | Shared secret aspire sends on inbound `POST /api/signal` (`x-api-key`). |
| `SIGNAL_TO_ASPIRE_KEY` | **yes** (for the callback) | — | Shared secret we send aspire on the recommendation callback. |
| `ASPIRE_CALLBACK_URL` | **yes** (for the callback) | — | Aspire's callback endpoint. Every Gen 2 result is lost if this is wrong/unset — `index.js` warns loudly at boot if either callback var is missing. |

---

## 9. Setup & running

```bash
cd signal_backend
npm install                # only this folder — no sibling backend/ install needed
cp .env.example .env       # or edit the .env already provided
npm run dev                 # nodemon, http://localhost:4002
# or
npm start                    # plain node, no auto-restart
```

`rm -rf node_modules && npm install && npm run dev` from inside
`signal_backend/` alone, with nothing above it, should boot cleanly — that's
the acceptance test for "self-contained."

On successful boot you'll see:

```
[INFO] [UserMemoryStore] User memory loaded | {"file":"...user_memory.json","users":0}
[WARN] [SignalBackend] ASPIRE_CALLBACK_URL / SIGNAL_TO_ASPIRE_KEY not set — ...   (until those are configured)
[INFO] [SignalBackend] Signal backend started | {"port":4002}
[INFO] [MySQLPool] MySQL connection OK | {"host":"...","db":"..."}   (async, doesn't block boot)
```

---

## 10. Deploying to Vercel

1. `vercel --prod` from `signal_backend/` (or connect the repo and let it
   auto-deploy on push).
2. Set every variable in §8 in the Vercel dashboard (Project → Settings →
   Environment Variables) — **not** in a committed `.env`.
3. Confirm `GET https://<your-vercel-domain>/health` returns `200`.
4. Share the resulting URL with aspire for their `SIGNAL_BASE_URL`.
5. Coordinate with aspire to exchange `ASPIRE_TO_SIGNAL_KEY`,
   `SIGNAL_TO_ASPIRE_KEY`, `ASPIRE_CALLBACK_URL`, and the read-only DB
   credentials before flipping `AI_FEEDBACK_ENABLED` on for real users.

`vercel.json` routes every path through `api/index.js`, which re-exports the
same Express `app` — no route code changes needed for the serverless
adaptation itself.

---

## 11. Sample requests

**curl:**

```bash
curl -X POST http://localhost:4002/api/signal \
  -H "Content-Type: application/json" \
  -H "x-api-key: $ASPIRE_TO_SIGNAL_KEY" \
  -d '{"userId": 123, "taskId": 45, "textUpdate": "Finished the client deck and sent it for review."}'
```

Send the **same** `userId`/`taskId` again with different `textUpdate` text to
see `updateCount` advance and `reflectedPrevFeedback` come back as
`yes`/`partial`/`no` instead of `na` — assuming aspire has, in the meantime,
written the `taskUpdateFeedbacks` row for the first call (this service
doesn't do that itself).

---

## 12. Verification / testing

```bash
node scripts/verify-signal.js
```

Dependency-free smoke test — no real MySQL server, no real OpenRouter calls,
no real network call for the callback, no HTTP server spun up:

- `UserTaskLookupRepository` / `FeedbackRepository` run against a small
  in-memory fake pool (seeded with one user/customer/task and a growable
  `taskUpdateFeedbacks` table), asserting every query is fully parameterized.
- The pipeline runs against `MockProvider` / `MockRecommendationProvider`
  (`engine/providers/`), wired up the same way `factory/SignalBackendFactory.js`
  wires the real providers.
- The aspire callback is faked via an injectable `fetchFn` — exercises the
  retry/backoff/payload-shape/logging logic without any real network call.

12 checks, covering: updateCount progression across two signals for the same
pair (via `COUNT(*) + 1` against the fake `taskUpdateFeedbacks` table),
reflection-check threading, callback payload shape and auth header, callback
retry-then-succeed, callback exhausting retries (returns `false`, logs an
error), 404s for unknown user/task, and zero string-interpolated SQL anywhere
in the run. Exit code `1` if any check fails — safe to wire into CI.

---

## 13. Error handling philosophy

Three layers, each with a distinct job:

1. **Auth + input validation** (`routes/signal.js`) — `401` for a bad/missing
   API key, `400` for malformed requests, before any lookup runs.
2. **Domain/lookup failures** (`SignalProcessor#processSignal`) —
   `NotFoundError` (404) and `ValidationError` (400) are *expected* failure
   modes with a known cause; the route maps them directly. Anything else
   unexpected bubbles up as a logged `500`.
3. **Background failures** (`SignalProcessor#runBackgroundRecommendation`) —
   never allowed to escape as an unhandled rejection or crash the process.
   Every failure is caught, logged with context (`feedbackId`), and
   best-effort delivered to aspire as `status: 'failed'` with a
   human-readable fallback message. If the callback itself can't be
   delivered after retries, that's logged loudly separately (see
   `services/aspireCallback.js`) since there's no fallback storage to fall
   back on.

The Gen 1 pipeline call itself (`processInteractiveFeedback`) also never
throws — it wraps internally and returns a safe fallback result
(`evaluationFailed: true`, fallback feedback text) rather than propagating an
AI-provider error into the request path.

---

## 14. Concurrency model

- **Cross-user parallelism is fully supported and isolated.** Many different
  users can hit `/api/signal` at the same time; each request builds its own
  `HabitUpdate`, its own pipeline `context`, and reads only rows scoped to
  its own `userId`+`taskId`. Nothing is shared between concurrent requests
  except the underlying `MySQLPool` connection pool (safe — that's what
  connection pools are for; kept small per-instance since Vercel can run
  many concurrent instances).
- **A single user is assumed to submit sequentially.** `updateCount` is
  derived by reading `taskUpdateFeedbacks` at request time — there is no
  row-level locking on this side (aspire owns the table and any locking
  around its own writes). If the *same* user+task pair receives two signals
  genuinely concurrently, both could compute the same `updateCount`. Per the
  change-request spec, this isn't a concern in practice: signal_backend only
  ever needs *previous* update history (today's current update hasn't been
  read yet), and aspire always persists a row before the next call comes in.
- **No writes on this side at all** — there's no write serialization to
  reason about here anymore; every mutation is aspire's.

---

## 15. Isolation & storage guarantees

- `backend/`, `frontend/`, `test_backend/` (the original monorepo siblings)
  — never required from directly. `engine/` is a vendored, self-contained
  copy; nothing in `signal_backend/` reaches outside its own folder.
- `signal_backend` never writes to a database and never creates a table. The
  only local file it still writes is `data/user_memory.json` (repetition
  detection / prior-advice memory — a different concern from the
  request-scoped `taskUpdateFeedbacks` history, see
  `factory/SignalBackendFactory.js`'s comment on this).
- Production tables (`users`, `customers`, `tasks`, `taskUpdateFeedbacks`) —
  strictly read-only from this service. No `INSERT`/`UPDATE`/`DELETE`/`CREATE`
  is ever issued.

---

## 16. Known open questions

Carried over from the change-request docs — not yet resolved with aspire:

- **`(userId, taskId)` vs. `(userId, taskId, programId)` keying.**
  `FeedbackRepository#getHistoryForUserTask` accepts `programId` as an
  optional extra filter, but defaults to keying on `(userId, taskId)` alone
  when it's absent. If aspire confirms `updateCount`/history should reset
  per-program, `programId` needs to become a required field on both the
  request body and the read query.
- **`data/user_memory.json` on Vercel's ephemeral filesystem.** Unlike the
  MySQL-backed reads, this file is *written* by this service, and Vercel
  functions don't guarantee a persistent filesystem across invocations. In
  practice this degrades gracefully (repetition detection / "don't repeat
  the last tip" just resets more often than intended) rather than failing
  requests, but it's a known gap if perfect cross-invocation memory turns
  out to matter. Not addressed by this change set — flagging for a future
  pass (e.g. moving this into the `taskUpdateFeedbacks` read/aspire's domain,
  or an external cache).
- **`GET /health` doesn't check MySQL or AI-provider health** — always
  returns `200`. Add `aiProvider.isHealthy()` /
  `recommendationProvider.isHealthy()` checks here if you want that parity
  with the source backend's health route.

---

## 17. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Every signal returns `500` with `MySQL is not configured` in the logs | `DB_USER`/`DB_NAME` empty, or DB unreachable from where this process is running. | Fill in read-only DB creds; confirm network reachability to `DB_HOST:DB_PORT`. |
| `401 Unauthorized` on every `/api/signal` call | Missing/incorrect `x-api-key` header, or `ASPIRE_TO_SIGNAL_KEY` not set in this service's env. | Confirm both sides are using the same shared secret. |
| `{"error":"user not found"}` / `{"error":"task not found"}` | The `userId`/`taskId` you sent doesn't exist in the `users`/`tasks` tables. | Use a real id. |
| Recommendations never seem to arrive at aspire | Callback delivery is failing — check for `ASPIRE CALLBACK DELIVERY FAILED` in the logs. | Verify `ASPIRE_CALLBACK_URL` and `SIGNAL_TO_ASPIRE_KEY` are correct and aspire's endpoint is reachable/healthy. |
| `ASPIRE CALLBACK MISCONFIGURED` at boot or on every Gen 2 completion | `ASPIRE_CALLBACK_URL` or `SIGNAL_TO_ASPIRE_KEY` isn't set. | Set both env vars — every recommendation is silently lost until this is fixed. |
| `updateCount` isn't advancing across repeated signals for the same user+task | aspire hasn't written the `taskUpdateFeedbacks` row from the previous signal yet (out-of-band, on aspire's side), or `programId` filtering is excluding the row you expect. | Confirm aspire's write landed; check whether `programId` is being sent inconsistently across calls. |
| Deploy boots but every request 500s with a module-resolution error | Something under `engine/` was edited to require a package not in `package.json`'s `dependencies`, or a stray `require('../../backend/...')` was reintroduced. | `grep -rn "require('\.\./\.\./backend" signal_backend/` should return nothing; re-run `rm -rf node_modules && npm install && npm run dev`. |
