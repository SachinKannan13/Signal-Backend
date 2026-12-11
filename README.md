# signal_backend — signal-driven feedback + recommendation service

Standalone, fully self-contained Node/Express service, deployable to Vercel
and talking to `aspire_backend` over HTTP. It vendors its own copy of the
evaluation engine (domain entities, services, providers, pipeline stages —
see `engine/`) and adds exactly one new thing: a `POST /api/signal` endpoint
that `aspire_backend` calls once per participant update, returning framework
feedback in seconds while the recommendation is generated afterward in the
background and delivered via callback.

**Hard rule:** `signal_backend` never writes to a database and never creates
a table. It reads (`users`, `customers`, `tasks`, `taskUpdateFeedbacks` — all
read-only) and it computes. Every write is done by `aspire_backend`.

See **DOCUMENTATION.md** for the full deep-dive (architecture diagram,
file-by-file reference, data shapes, API reference, deploy steps, error
handling, known open questions). This file is just the quick-start.

## What it does

1. `aspire_backend` sends `{ userId, taskId, textUpdate, programId? }` with
   an `x-api-key` header once per participant update.
2. This service resolves the user/task/update-history (read-only, concurrent
   lookups), runs **Generation 1** (UVS + EQS scoring + feedback, including
   the reflection-on-previous-feedback check) synchronously, and responds
   `201` in ~2-3s. Nothing is persisted here — `aspire_backend` writes the
   `taskUpdateFeedbacks` row right after this response comes back.
3. **Generation 2** (the recommendation) runs afterward, in the background,
   kept alive via Vercel's `waitUntil()`. When it finishes, the result is
   `POST`ed to `ASPIRE_CALLBACK_URL` — the only delivery path, retried a
   couple of times on failure, logged loudly if delivery is ultimately lost.

## Setup

```bash
cd signal_backend
npm install
cp .env.example .env   # fill in OpenRouter key, read-only MySQL creds,
                        # ASPIRE_TO_SIGNAL_KEY / SIGNAL_TO_ASPIRE_KEY / ASPIRE_CALLBACK_URL
npm run dev             # http://localhost:4002
```

For full local end-to-end testing of the background recommendation callback,
start the included mock receiver in a second terminal:

```bash
npm run mock:callback
```

With the default local `.env`, it listens on
`http://localhost:2575/internal/ai-feedback/recommendation-callback` and logs
every callback body it receives.

`rm -rf node_modules && npm install && npm run dev` from inside
`signal_backend/` alone should boot cleanly — nothing here requires a
sibling `backend/`, `frontend/`, or `test_backend/` folder.

## Deploy (Vercel)

```bash
vercel --prod
```

Set every variable from `.env.example` in the Vercel dashboard (not in a
committed `.env`), then confirm `GET /health` returns `200`. See
DOCUMENTATION.md §10 for the full checklist.

## API

### `POST /api/signal`

Headers: `x-api-key: <ASPIRE_TO_SIGNAL_KEY>`

```json
{ "userId": 123, "taskId": 45, "textUpdate": "Finished the client deck and sent it for review.", "programId": 7, "taskUploadId": 9001 }
```

`programId` and `taskUploadId` are optional (an old caller without them works unchanged).

Response `201` (~2-3s):

```json
{
  "feedbackId": "123:45:2:1753601234567",
  "userId": 123,
  "taskId": 45,
  "updateCount": 2,
  "feedback": "…18-30 words…",
  "scores": { "uvs": 78, "eqs": 2, "score": 81.5, "validityLabel": "GOOD", "qualityLabel": "High-Quality Execution" },
  "reflectedPrevFeedback": "yes",
  "recommendationStatus": "pending",
  "evaluationFailed": false,
  "taskUploadId": 9001,
  "details": {
    "relevance": 20, "specificity": 18, "authenticity": 20, "structure": 20,
    "action": 1, "process": 1, "outcome": 0,
    "repetitionFlag": "NONE", "textHash": "<sha256 of lowercased, whitespace-collapsed, trimmed text>",
    "genModel": "<model id>", "promptVersion": "sig-2026.12.3", "latencyMs": 1840, "failureReason": null
  }
}
```

`evaluationFailed`, `taskUploadId` and `details` are the optional fields added by the
feedback redesign (contract: aspire_backend's `services/aiFeedback/ARCHITECTURE.md`,
"Contract with signal_backend"). When the Gen 1 AI call failed after retries, `evaluationFailed` is `true`
(the zero scores and fallback feedback text are still sent for old Aspire builds), the
`details` pillars/flags are `null` and `details.failureReason` says why. Old consumers
ignore all three fields.

Errors: `401` (bad/missing API key), `400` (missing fields / validation),
`404` (`user not found` / `task not found`), `500` (unexpected).

The recommendation is never returned by this endpoint — it's delivered
later via `POST {ASPIRE_CALLBACK_URL}` with `x-api-key: SIGNAL_TO_ASPIRE_KEY`:
`{ feedbackId, recommendation, status: 'ready' }`, `{ feedbackId, status: 'none' }` (nothing worth saying) or `{ feedbackId, status: 'failed' }`.
The payload now also carries (optional) `taskUploadId`, `recFocus`, `recAttempts`, `recLatencyMs`
and, on failure, `failureReason`. **An invalid / empty / fallback recommendation is always
sent as `status: 'failed'` with no text** (after ONE extra attempt inside the Gen 2 stage) —
the strings "No Update Submitted", "Evaluation failed - …" and "Recommendation could not be
generated - …" are never delivered as `ready`.

See [CALLBACK_INTEGRATION.md](/D:/aspire-habit-evaluator/signal_backend/CALLBACK_INTEGRATION.md) for the local mock-server workflow and the production callback contract the integrating application must implement.

### `POST /api/recommendation/regenerate`

Headers: `x-api-key: <ASPIRE_TO_SIGNAL_KEY>` (constant-time compare, same quota as `/api/signal`).

```json
{ "taskUploadId": 9001 }
```

Re-runs **Gen 2 only** for an update whose recommendation is missing/failed. Responds `202`
immediately (`{ "status": "accepted", "taskUploadId": 9001 }`); the job (tracked in
`app.locals.inFlightJobs`, drained on SIGTERM) reads the upload text, task, stored feedback
row and the user's history from the DB **read-only**, and then calls the normal callback with
`feedbackId` (= the stored `signalFeedbackId`) and `taskUploadId`. `404` when the upload,
its text, its feedback row, the user or the task is missing; `400` for a bad body; `401`
without the key. Idempotent: a repeat call while the job runs starts nothing new
(`alreadyRunning: true`); a later call simply regenerates and re-delivers.
If Aspire has written a `taskupdateaimetas` row, the real pillars/flags are used; otherwise
they are approximated from the stored UVS/EQS (flags from EQS 1/2/3 = action / +process /
+outcome). Only history *before* this update (`updateCount <` its own) is passed to Gen 2.

### `GET /health`

```json
{ "status": "ok", "service": "aspire-habit-evaluator-signal-backend", "aiProvider": "OpenRouter", "recommendationProvider": "OpenRouterRecommendation" }
```

## Feedback redesign features (always on)

There are no environment switches for the redesign: nothing reads `.env` for it, so no new `.env` line is needed.

- **Domain context** — a `DOMAIN CONTEXT` block (program name + description, normalised designation) goes into the Gen 1 and Gen 2 user prompts, plus a system rule "interpret ambiguous task terms inside this domain, never suggest outside topics". Skipped silently when data is missing.
- **`aicontexts`** — read per program (falls back to customer, cached 5 min); enriches the block with field / audience / brief / glossary / avoid-topics. `goodExample` is used only on a participant's first update of a task or when their `usercoachingprofiles` row says they are struggling.
- **Coaching decision** — Gen 2 gets the last 5 ok updates (up to 1500 chars each) with their cards and the `useractstates` row. The model only judges the update (ACT requirements met / missing / unavailable) and drafts wording; `engine/services/coaching.js` decides the state, wording level and card (`required`, `workaround`, `quality`, `encourage`, `keep`, `optional`) or no card at all (callback `status: 'none'`).
- **Deterministic scoring** — Gen 1 `temperature: 0` + `seed` 42 (best effort, depends on the upstream host), a "polish / length / English fluency must not change scores" calibration rule, and exact-repeat detection: the same sha256 `textHash` as an earlier **ok** update of the same user + program/task name sets the repetition flag to `REPEAT` and caps the score at 3 (scale 0-10).
- **Soft budget** — optional context lookups on the Gen 1 path wait at most 1500 ms; on timeout/error the prompt simply has no extra context.
- Also always on: `evaluationFailed` + `taskUploadId` echo + `details`, failed-not-ready Gen 2 with one extra attempt, `status = 'ok'` filter in the history queries, history keyed by program + task **name** (falls back to the old `taskId` key if the join or columns are not readable), and `POST /api/recommendation/regenerate`.

To change a constant (cap score, seed, budget) edit `engine/config/featureFlags.js`.

**Database access** (all SELECT; nothing is ever written): the read-only login needs `SELECT` on `programs`, `aicontexts`, `usercoachingprofiles`, `useractstates`, `taskupdateaimetas`, `taskUpdateRecommendations`. aspire_backend creates the AI tables (see aspire_backend's `services/aiFeedback/ARCHITECTURE.md`); the DBA grants the login once per schema. A missing table or grant is logged once at `warn` and the service carries on without that context.

## Verification

```bash
npm test                              # both scripts below
node scripts/verify-signal.js         # original smoke test
node scripts/test-feedback-redesign.js   # redesign tests P1-P4 (fake pool, mock providers, fake fetch; no DB / network / LLM)
```

Live quality eval of the redesign (owner-run, calls the real LLM — never automatic):

```bash
node scripts/eval-quality.js
```

The golden set now includes identical-text pairs, informal-vs-polished pairs and an
ambiguous-term domain case (`data/eval/golden-set.json`); see the header of
`scripts/eval-quality.js`.

Dependency-free smoke test (fake MySQL pool, mock AI providers, faked
callback HTTP call) — 12 checks covering updateCount progression, the
reflection loop, callback retry/backoff/logging, 404s, and zero
string-interpolated SQL. See DOCUMENTATION.md §12.

## Folder layout

```
signal_backend/
  .env / .env.example
  package.json / nodemon.json / vercel.json
  index.js                          — Express app (app.listen guarded for Vercel)
  api/index.js                      — Vercel serverless entry point
  engine/                           — vendored, self-contained evaluation engine
  factory/SignalBackendFactory.js   — composition root
  repositories/
    UserTaskLookupRepository.js     — read-only users/customers/tasks/programs queries (MySQL)
    FeedbackRepository.js           — read-only taskUpdateFeedbacks history / trajectory queries (MySQL)
    AiContextRepository.js          — read-only aicontexts / usercoachingprofiles / taskupdateaimetas (tolerant of missing tables)
  services/
    SignalProcessor.js              — the one new orchestration/business-logic file
    aspireCallback.js               — Gen 2 delivery (retry/backoff/logging; never sends a fallback as "ready")
    details.js                      — response `details` + callback payload builders
  routes/recommendation.js          — POST /api/recommendation/regenerate
  scripts/mock-callback-server.js   — local mock receiver for the Gen 2 callback
  routes/signal.js, health.js
  data/
    user_memory.json                — created at runtime, gitignored (the only local file written)
  scripts/verify-signal.js
```
