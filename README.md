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
{ "userId": 123, "taskId": 45, "textUpdate": "Finished the client deck and sent it for review.", "programId": 7 }
```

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
  "recommendationStatus": "pending"
}
```

Errors: `401` (bad/missing API key), `400` (missing fields / validation),
`404` (`user not found` / `task not found`), `500` (unexpected).

The recommendation is never returned by this endpoint — it's delivered
later via `POST {ASPIRE_CALLBACK_URL}` with `x-api-key: SIGNAL_TO_ASPIRE_KEY`:
`{ feedbackId, recommendation, status: 'ready' }` or `{ feedbackId, status: 'failed' }`.

See [CALLBACK_INTEGRATION.md](/D:/aspire-habit-evaluator/signal_backend/CALLBACK_INTEGRATION.md) for the local mock-server workflow and the production callback contract the integrating application must implement.

### `GET /health`

```json
{ "status": "ok", "service": "aspire-habit-evaluator-signal-backend", "aiProvider": "OpenRouter", "recommendationProvider": "OpenRouterRecommendation" }
```

## Verification

```bash
node scripts/verify-signal.js
```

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
    UserTaskLookupRepository.js     — read-only users/customers/tasks queries (MySQL)
    FeedbackRepository.js           — read-only taskUpdateFeedbacks queries (MySQL)
  services/
    SignalProcessor.js              — the one new orchestration/business-logic file
    aspireCallback.js               — Gen 2 delivery (retry/backoff/logging)
  scripts/mock-callback-server.js   — local mock receiver for the Gen 2 callback
  routes/signal.js, health.js
  data/
    user_memory.json                — created at runtime, gitignored (the only local file written)
  scripts/verify-signal.js
```
