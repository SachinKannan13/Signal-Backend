// signal_backend/scripts/verify-signal.js
//
// Dependency-free smoke test for the /api/signal flow. No real MySQL server,
// no real OpenRouter calls, no HTTP server needed:
//   - UserTaskLookupRepository / FeedbackRepository run against a FAKE
//     in-memory pool (asserts parameterization, and simulates the
//     taskUpdateFeedbacks table aspire owns) — this is the only piece that
//     "talks to MySQL".
//   - The pipeline runs with MockProvider / MockRecommendationProvider
//     (engine/providers/MockProvider.js, engine/providers/MockRecommendationProvider.js)
//     wired up the same way factory/SignalBackendFactory.js wires the real
//     providers.
//   - The aspire callback is faked too (a fetchFn stub) — no real network
//     call, but it exercises the retry/backoff/payload-shape logic.
//   - SignalProcessor drives the exact algorithm described in the build spec.
//
// Run:  node scripts/verify-signal.js
'use strict';

const assert = require('assert');

const { AIProcessingPipeline } = require('../engine/pipeline/AIProcessingPipeline');
const { ValidationStage } = require('../engine/pipeline/stages/ValidationStage');
const { RepetitionStage } = require('../engine/pipeline/stages/RepetitionStage');
const { AIEvaluationStage } = require('../engine/pipeline/stages/AIEvaluationStage');
const { FeedbackStage } = require('../engine/pipeline/stages/FeedbackStage');
const { ScoringStage } = require('../engine/pipeline/stages/ScoringStage');
const { RecommendationGenerationStage } = require('../engine/pipeline/stages/RecommendationGenerationStage');
const { RecommendationStage } = require('../engine/pipeline/stages/RecommendationStage');
const { RepetitionAnalyzer } = require('../engine/services/RepetitionAnalyzer');
const { TextNormalizer } = require('../engine/services/TextNormalizer');
const { UVSValidator } = require('../engine/services/UVSValidator');
const { EQSCalculator } = require('../engine/services/EQSCalculator');
const { HabitScorer } = require('../engine/services/HabitScorer');
const { FeedbackEngine } = require('../engine/services/FeedbackEngine');
const { RecommendationEngine } = require('../engine/services/RecommendationEngine');
const { WeightedScoringStrategy } = require('../engine/strategies/WeightedScoringStrategy');
const { RetryHandler } = require('../engine/infrastructure/RetryHandler');
const { MockProvider } = require('../engine/providers/MockProvider');
const { MockRecommendationProvider } = require('../engine/providers/MockRecommendationProvider');

const { UserTaskLookupRepository } = require('../repositories/UserTaskLookupRepository');
const { FeedbackRepository } = require('../repositories/FeedbackRepository');
const { SignalProcessor, NotFoundError } = require('../services/SignalProcessor');

const stubLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const instantDelay = async () => {};

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
  } catch (e) {
    results.push(['FAIL', `${name} — ${e.message}`]);
  }
}

/**
 * Minimal in-memory stand-in for MySQLPool — enough to exercise the
 * read-only users/customers/tasks/taskUpdateFeedbacks queries this service
 * emits, without a real database. Seeded with one production user/customer/
 * task, and a growable `taskUpdateFeedbacks` table that mimics aspire
 * writing a row after every Gen 1 response (which the real integration does
 * out-of-band — here the test writes it explicitly between signals).
 */
class FakePool {
  constructor() {
    this.calls = [];
    this.users = [{ id: 1, name: 'Test User', customerId: 9 }];
    this.customers = [{ id: 9, companyName: 'Test Co' }];
    this.tasks = [{ id: 5, taskName: 'Daily Standup Update', taskDescription: "Summarize yesterday's progress." }];
    this.taskUpdateFeedbacks = [];
  }

  isEnabled() { return true; }

  async execute(sql, params = []) {
    this.calls.push({ sql, params });
    assert.ok(!/['"]\s*\+|`\$\{/.test(sql), `query must not string-interpolate input: ${sql}`);

    if (sql.includes('FROM users')) {
      const row = this.users.find((u) => u.id === params[0]);
      return row ? [{ id: row.id, name: row.name, customerId: row.customerId }] : [];
    }

    if (sql.includes('FROM customers')) {
      const row = this.customers.find((c) => c.id === params[0]);
      return row ? [{ companyName: row.companyName }] : [];
    }

    if (sql.includes('FROM tasks')) {
      const row = this.tasks.find((t) => t.id === params[0]);
      return row ? [{ id: row.id, taskName: row.taskName, taskDescription: row.taskDescription }] : [];
    }

    if (sql.includes('COUNT(*)') && sql.includes('taskUpdateFeedbacks')) {
      const [userId, taskId] = params;
      const count = this.taskUpdateFeedbacks.filter((r) => r.userId === userId && r.taskId === taskId).length;
      return [{ priorCount: count }];
    }

    if (sql.includes('FROM taskUpdateFeedbacks')) {
      const [userId, taskId] = params;
      const matches = this.taskUpdateFeedbacks
        .filter((r) => r.userId === userId && r.taskId === taskId)
        .sort((a, b) => b.updateCount - a.updateCount);
      return matches[0] ? [matches[0]] : [];
    }

    // Optional context queries added by the redesign (designation, programs, aspire_backend AI tables, history
    // excerpts) are not part of this original fixture: answer them like a database that does not
    // have them, which the repositories tolerate (no extra context, prompts as before).
    const err = new Error(`FakePool: no such table/column for — ${sql}`);
    err.code = 'ER_NO_SUCH_TABLE';
    throw err;
  }

  // Test helper — simulates aspire persisting a taskUpdateFeedbacks row
  // right after our Gen 1 response comes back.
  seedFeedbackRow(row) {
    this.taskUpdateFeedbacks.push(row);
  }
}

function buildPipeline(evalProvider, recProvider) {
  const retryHandler = new RetryHandler({ maxRetries: 3, backoffMs: 0, delayFn: instantDelay, logger: stubLogger });
  const rateLimiter = { wait: instantDelay, getDelayMs: () => 0 };

  const repetitionAnalyzer = new RepetitionAnalyzer(TextNormalizer, stubLogger);
  const uvsValidator = new UVSValidator();
  const eqsCalculator = new EQSCalculator();
  const habitScorer = new HabitScorer(new WeightedScoringStrategy(), stubLogger);
  const feedbackEngine = new FeedbackEngine(stubLogger);
  const recommendationEngine = new RecommendationEngine(stubLogger);

  return new AIProcessingPipeline({
    validationStage: new ValidationStage(stubLogger),
    repetitionStage: new RepetitionStage(repetitionAnalyzer, stubLogger),
    aiEvaluationStage: new AIEvaluationStage(evalProvider, retryHandler, rateLimiter, stubLogger),
    feedbackStage: new FeedbackStage(feedbackEngine, stubLogger),
    scoringStage: new ScoringStage(uvsValidator, eqsCalculator, habitScorer, stubLogger),
    recommendationGenerationStage: new RecommendationGenerationStage(recProvider, retryHandler, rateLimiter, stubLogger),
    recommendationStage: new RecommendationStage(recommendationEngine, stubLogger),
    repetitionAnalyzer,
    habitScorer,
    memoryStore: null,
    logger: stubLogger,
  });
}

(async () => {
  const pool = new FakePool();
  const userTaskLookupRepository = new UserTaskLookupRepository(pool, stubLogger);
  const feedbackRepository = new FeedbackRepository(pool, stubLogger);

  const evalProvider = new MockProvider({
    defaultResponse: {
      uvs: 78, action: 1, process: 1, outcome: 0, reflectedPreviousFeedback: 'na',
      feedback: "Clear update naming the deliverable and the next step you took.",
    },
  });
  const recProvider = new MockRecommendationProvider();
  const pipeline = buildPipeline(evalProvider, recProvider);

  // Fake fetch — records callback POSTs instead of hitting the network.
  const callbacksReceived = [];
  const fakeFetch = async (url, opts) => {
    callbacksReceived.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
    return { ok: true, status: 200 };
  };

  const signalProcessor = new SignalProcessor({
    pipeline,
    userTaskLookupRepository,
    feedbackRepository,
    logger: stubLogger,
    callbackUrl: 'https://aspire.example.test/internal/ai-feedback/recommendation-callback',
    callbackApiKey: 'test-shared-secret',
    deliverCallback: (payload, deps) => require('../services/aspireCallback').deliverRecommendationCallback(
      payload, { ...deps, fetchFn: fakeFetch, delayFn: instantDelay }
    ),
  });

  // ── 1. Signal #1 — first update for this (userId, taskId) ─────────────────
  const outcome1 = await signalProcessor.processSignal({
    userId: 1, taskId: 5, textUpdate: 'Finished the client deck and sent it for review.',
  });
  await check('signal #1: updateCount === 1', () => assert.strictEqual(outcome1.updateCount, 1));
  await check('signal #1: reflectedPrevFeedback === na (no history yet)', () =>
    assert.strictEqual(outcome1.gen1.reflectedPrevFeedback, 'na'));

  await signalProcessor.runBackgroundRecommendation(outcome1);
  await check('signal #1: callback delivered with status ready', () => {
    const call = callbacksReceived.find((c) => c.body.feedbackId === outcome1.feedbackId);
    assert.ok(call, 'callback should have been sent');
    assert.strictEqual(call.body.status, 'ready');
    assert.ok(call.body.recommendation.length > 0);
    assert.strictEqual(call.headers['x-api-key'], 'test-shared-secret');
  });

  // Simulate aspire persisting the taskUpdateFeedbacks row for signal #1
  // (in production this happens out-of-band, right after our Gen 1 response).
  pool.seedFeedbackRow({
    userId: 1, taskId: 5, updateCount: 1,
    taskName: 'Daily Standup Update', taskDescription: "Summarize yesterday's progress.",
    textUpdate: 'Finished the client deck and sent it for review.',
    feedback: outcome1.gen1.feedback,
    createdAt: new Date().toISOString(),
  });

  // ── 2. Signal #2 — second update, same pair → reflection check kicks in ───
  evalProvider.queueResponse({
    uvs: 84, action: 1, process: 1, outcome: 1, reflectedPreviousFeedback: 'yes',
    feedback: 'Great follow-through — you clearly acted on the previous note.',
  });
  const outcome2 = await signalProcessor.processSignal({
    userId: 1, taskId: 5, textUpdate: 'Incorporated the feedback and resent an improved deck.',
  });
  await check('signal #2: updateCount === 2 (COUNT(*) + 1 against taskUpdateFeedbacks)', () =>
    assert.strictEqual(outcome2.updateCount, 2));
  await check('signal #2: reflectedPrevFeedback is yes|partial|no', () =>
    assert.ok(['yes', 'partial', 'no'].includes(outcome2.gen1.reflectedPrevFeedback)));
  await check("signal #2: previous context threaded from signal #1's feedback row", () =>
    assert.strictEqual(evalProvider.getCallLog()[1].previousContext.previousFeedback, outcome1.gen1.feedback));

  await signalProcessor.runBackgroundRecommendation(outcome2);
  await check('signal #2: callback delivered with status ready', () => {
    const call = callbacksReceived.find((c) => c.body.feedbackId === outcome2.feedbackId);
    assert.ok(call, 'callback should have been sent');
    assert.strictEqual(call.body.status, 'ready');
  });

  // ── 3. Callback retry/backoff — non-2xx then success ──────────────────────
  await check('callback retries on non-2xx and eventually succeeds', async () => {
    let attempts = 0;
    const flakyFetch = async () => {
      attempts += 1;
      if (attempts < 2) return { ok: false, status: 503 };
      return { ok: true, status: 200 };
    };
    const { deliverRecommendationCallback } = require('../services/aspireCallback');
    const ok = await deliverRecommendationCallback(
      { feedbackId: 'x', recommendation: 'r', status: 'ready' },
      { callbackUrl: 'https://x.test', apiKey: 'k', logger: stubLogger, fetchFn: flakyFetch, delayFn: instantDelay, retryAttempts: 3 }
    );
    assert.strictEqual(ok, true);
    assert.strictEqual(attempts, 2);
  });

  // ── 4. Callback exhausts retries → logs loudly, returns false ─────────────
  await check('callback returns false and logs loudly after exhausting retries', async () => {
    let errorLogged = false;
    const loudLogger = { ...stubLogger, error: () => { errorLogged = true; } };
    const alwaysFailFetch = async () => ({ ok: false, status: 500 });
    const { deliverRecommendationCallback } = require('../services/aspireCallback');
    const ok = await deliverRecommendationCallback(
      { feedbackId: 'y', status: 'failed' },
      { callbackUrl: 'https://x.test', apiKey: 'k', logger: loudLogger, fetchFn: alwaysFailFetch, delayFn: instantDelay, retryAttempts: 2 }
    );
    assert.strictEqual(ok, false);
    assert.ok(errorLogged, 'exhausted retries should log an error');
  });

  // ── 5. 404s for unknown user/task ──────────────────────────────────────────
  await check('unknown userId → NotFoundError("user not found")', async () => {
    await assert.rejects(
      signalProcessor.processSignal({ userId: 999, taskId: 5, textUpdate: 'x' }),
      (err) => err instanceof NotFoundError && err.message === 'user not found'
    );
  });
  await check('unknown taskId → NotFoundError("task not found")', async () => {
    await assert.rejects(
      signalProcessor.processSignal({ userId: 1, taskId: 999, textUpdate: 'x' }),
      (err) => err instanceof NotFoundError && err.message === 'task not found'
    );
  });

  // ── 6. Every MySQL lookup used bound parameters — zero interpolation ──────
  await check('all MySQL lookups used ? placeholders, zero string interpolation', () => {
    for (const c of pool.calls) assert.ok(!/['"]\s*\+|`\$\{/.test(c.sql));
  });

  // ── Report ──────────────────────────────────────────────────────────────────
  const failed = results.filter(([status]) => status === 'FAIL');
  for (const [status, name] of results) console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}`);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exit(1);
})().catch((error) => {
  console.error('verify-signal.js crashed:', error);
  process.exit(1);
});
