# Gen 1 latency fix — what changed and why

> **Update after real-device testing:** the first version of this fix set
> `OPENROUTER_REQUIRE_FULL_PRECISION=true` by default, which broke Gen 1
> outright (`404 No endpoints found`) — deepseek-v4-flash's serving host
> doesn't declare an `fp16`/`bf16` label, and OpenRouter has no eligible
> endpoint left once that filter is applied, rather than falling back.
> Quantization labels on OpenRouter are self-reported per-provider and
> inconsistently declared, so this filter is now **off by default**
> (`OPENROUTER_REQUIRE_FULL_PRECISION=false`) — only the throughput sort is
> applied. The option is still there for models you've confirmed have
> multiple hosts that actually declare a precision label.

Diagnosis: OpenRouter's default routing was landing the evaluation call on a
slow host (observed: AkashML serving deepseek-v4-flash at ~7-45 tok/s — 2-9
seconds just to generate a <100 token reply). That single call was the whole
10+ second problem; DB lookups run in parallel and aren't the bottleneck.

## Files changed

1. **`engine/providers/shared/openRouterHttp.js`**
   Added an optional `provider` param to `callOpenRouter()` — when present,
   it's passed through as OpenRouter's top-level `provider` field. Omitted →
   behaves exactly as before.

2. **`engine/config/AppConfig.js`**
   New env-driven config: `OPENROUTER_PROVIDER_SORT` (default `throughput`)
   and `OPENROUTER_REQUIRE_FULL_PRECISION` (default `true`).

3. **`engine/providers/OpenRouterProvider.js`** (Gen 1 / evaluation)
   **`engine/providers/OpenRouterRecommendationProvider.js`** (Gen 2 / recommendation)
   Both now build `{ sort: 'throughput', quantizations: ['fp16','bf16'] }`
   from config and pass it to every call. This tells OpenRouter "give me the
   fastest full-precision host for this model," instead of its default
   (price-leaning) routing. Same model, same weights — just steered away
   from the slow host. Applied to both providers for consistency, though
   Gen 1 is the one under time pressure.

4. **`engine/pipeline/AIProcessingPipeline.js`**
   `processInteractiveFeedback()`'s context now sets `skipRateLimit: true`.

5. **`engine/pipeline/stages/AIEvaluationStage.js`**
   **`engine/pipeline/stages/RecommendationGenerationStage.js`**
   Both now skip `rateLimiter.wait()` when `context.skipRateLimit` is set.
   This 300ms sleep exists to pace back-to-back calls in the CSV batch loop
   — on the interactive path there's exactly one call per request, so it was
   pure added latency with no protective effect. The batch/CSV path (which
   never sets `skipRateLimit`) is completely unaffected — verified via test.

## Verified locally (this environment, no network access to OpenRouter/Azure)

- `node --check` passes on every modified file + `index.js` + the new benchmark script.
- Mocked end-to-end test: confirmed the outgoing OpenRouter request body now
  includes `"provider":{"sort":"throughput","quantizations":["fp16","bf16"]}`.
- Mocked pipeline test: confirmed `rateLimiter.wait()` is called **0 times**
  on the interactive path, and left untouched for the batch path.
- Ran the repo's own `node scripts/verify-signal.js` (fully mocked, no real
  DB/AI calls) against the modified code: **12/12 checks passed** — no
  regressions in Gen1/Gen2 orchestration, DB query shape, reflection
  threading, or callback retry logic.
- Booted the real server (`node index.js`) locally and hit `/health` (200
  OK) and `/api/signal` for real. The `/api/signal` call failed as
  expected — `connect ETIMEDOUT` reaching your Azure MySQL — because this
  sandbox's network is allowlisted to package registries + GitHub only;
  `openrouter.ai` and your DB host aren't reachable from here (confirmed via
  the egress proxy's own `x-deny-reason: host_not_allowed` response).

**I could not get a real before/after latency number** — that requires
hitting the real OpenRouter API, which this sandbox can't reach. To close
that gap:

### New: `scripts/benchmark-provider-routing.js`

A standalone script that calls the real OpenRouter API directly — no
Express server, no MySQL, no aspire_backend involved — with the actual Gen 1
system prompt and a realistic ~2000-token request, N times with the old
default routing and N times with the new throughput-sorted routing, and
prints both side by side plus the average time saved.

Run from your machine (needs real internet access and your `.env`'s
`OPENROUTER_API_KEY`):

```bash
cd signal_backend
npm install
node scripts/benchmark-provider-routing.js 5
```

This gives you a real, isolated A/B number for exactly this change in about
a minute, without needing to deploy anything first.

## What you still need to do

- **Set the two new env vars in the Vercel dashboard** (Project → Settings →
  Environment Variables) — they're in `.env`/`.env.example` here for local
  dev, but Vercel doesn't read the committed `.env`:
  ```
  OPENROUTER_PROVIDER_SORT=throughput
  OPENROUTER_REQUIRE_FULL_PRECISION=true
  ```
  (Both have safe defaults baked into `AppConfig.js`, so even if you forget,
  nothing breaks — it just won't apply until they're set. Setting them
  explicitly is still recommended so it's visible in your Vercel config.)
- Redeploy.

## How to verify

Submit a couple of test task updates, then pull up the same "Generation
details" view in OpenRouter you shared earlier:
- Check the **Provider** field — should no longer say AkashML (or whatever
  the slow host was) consistently.
- Check **tok/s** — should be well above the 7-45 tok/s range seen before.
- Check **Total time** (provider latency + generation) for the call itself.
- Compare a few feedback notes side-by-side against pre-change ones to
  confirm quality/tone reads the same — nothing here changed the prompt,
  model, or scoring logic, but it's worth eyeballing.
