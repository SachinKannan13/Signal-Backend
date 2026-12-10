// signal_backend/scripts/test-feedback-redesign.js
//
// Dependency-free tests for the feedback/recommendation redesign (CONTRACT.md), phases P1-P4.
// No database, no network, no real LLM: a fake in-memory pool, Mock providers, and a fake
// `fetch` that captures the request an LLM provider WOULD have sent.
//
// Run:  node scripts/test-feedback-redesign.js
'use strict';

const assert = require('assert');
const http = require('http');
const express = require('express');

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
const { OpenRouterProvider } = require('../engine/providers/OpenRouterProvider');
const { OpenRouterRecommendationProvider } = require('../engine/providers/OpenRouterRecommendationProvider');
const { HabitUpdate } = require('../engine/domain/entities/HabitUpdate');
const { normaliseDesignation } = require('../engine/providers/shared/domainContext');
const { getPromptVersion, PROMPT_VERSION } = require('../engine/providers/shared/evaluationPrompt');
const { textHash } = require('../engine/services/textHash');
const { computeRecFocus } = require('../engine/services/recFocus');
const coaching = require('../engine/services/coaching');

const { UserTaskLookupRepository } = require('../repositories/UserTaskLookupRepository');
const { FeedbackRepository } = require('../repositories/FeedbackRepository');
const { AiContextRepository } = require('../repositories/AiContextRepository');
const { SignalProcessor } = require('../services/SignalProcessor');
const { deliverRecommendationCallback, sanitizePayload } = require('../services/aspireCallback');
const { createSignalRouter, requireApiKey } = require('../routes/signal');
const { createRecommendationRouter } = require('../routes/recommendation');

const stubLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const instantDelay = async () => {};
const FALLBACKS = [
  'No Update Submitted',
  'Evaluation failed - please review manually',
  'Evaluation failed - model error',
  'Recommendation could not be generated - please try again later.',
];

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', `${name} — ${e.message}`]); }
}

/** Runs fn with env overrides, restoring afterwards (async-safe). */
async function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

// ── Fake pool ────────────────────────────────────────────────────────────────

class FakePool {
  constructor() {
    this.calls = [];
    this.failOn = [];                       // [{ includes: 'substring', code: 'ER_...' }]
    this.users = [{ id: 1, name: 'Test User', customerId: 9, designation: 'Jr.MedicalCoder' }];
    this.userVariables = [];
    this.customers = [{ id: 9, companyName: 'S2M' }];
    this.programs = [{ id: 685, programName: 'Medical Coding Mastery', programDescription: '<p>Daily habits for  medical coders</p>' }];
    this.tasks = [
      { id: 5, taskName: 'Explain a coding concept', taskDescription: 'Explain one coding concept simply.', programId: 685 },
      { id: 6, taskName: 'Explain a coding concept', taskDescription: 'Explain one coding concept simply (span).', programId: 685 },
      { id: 7, taskName: 'Explain a coding concept', taskDescription: 'Same name, other program.', programId: 999 },
    ];
    this.feedbacks = [];                    // taskUpdateFeedbacks rows
    this.uploads = {};                      // id -> text
    this.recommendations = [];              // { taskUpdateFeedbackId, status, recommendation }
    this.hab_aicontexts = [];
    this.profiles = [];
    this.aimeta = [];
    this.actStates = [];                    // hab_useractstates rows
    this.disableDesignation = false;
  }

  isEnabled() { return true; }

  #sameTask(taskId, row, viaName) {
    if (!viaName) return row.taskId === taskId;
    const cur = this.tasks.find((t) => t.id === taskId);
    const t = this.tasks.find((x) => x.id === row.taskId);
    return Boolean(cur && t && cur.taskName === t.taskName && cur.programId === t.programId);
  }

  #filterFeedbacks(sql, params) {
    const [userId, taskId] = params;
    const viaName = sql.includes('cur.taskName');
    const statusOk = sql.includes("f.status = 'ok'");
    let rows = this.feedbacks.filter((r) => r.userId === userId && this.#sameTask(taskId, r, viaName)
      && (!statusOk || r.status === 'ok'));
    if (sql.includes('f.updateCount < ?')) rows = rows.filter((r) => r.updateCount < params[params.length - 1]);
    return rows.sort((a, b) => b.updateCount - a.updateCount);
  }

  async execute(sql, params = []) {
    this.calls.push({ sql, params });
    assert.ok(!/['"]\s*\+|`\$\{/.test(sql), `query must not string-interpolate input: ${sql}`);
    for (const f of this.failOn) {
      if (sql.includes(f.includes)) { const e = new Error(`simulated ${f.code}`); e.code = f.code; throw e; }
    }

    if (sql.includes('FROM uservariables')) {
      const r = this.userVariables.find((u) => u.userId === params[0]);
      return r ? [{ designation: r.designation }] : [];
    }
    if (sql.includes('FROM users')) {
      const row = this.users.find((u) => u.id === params[0]);
      if (!row) return [];
      const out = { id: row.id, name: row.name, customerId: row.customerId, companyName: this.customers.find((c) => c.id === row.customerId)?.companyName ?? null };
      if (sql.includes('u.designation')) out.designation = row.designation;
      return [out];
    }
    if (sql.includes('FROM customers')) {
      const row = this.customers.find((c) => c.id === params[0]);
      return row ? [{ companyName: row.companyName }] : [];
    }
    if (sql.includes('FROM tasks')) {
      const row = this.tasks.find((t) => t.id === params[0]);
      if (!row) return [];
      const out = { id: row.id, taskName: row.taskName, taskDescription: row.taskDescription };
      if (sql.includes('programId')) out.programId = row.programId;
      if (sql.includes('programs p')) {
        const p = this.programs.find((x) => x.id === row.programId);
        out.programName = p?.programName ?? null;
        out.programDescription = p?.programDescription ?? null;
      }
      return [out];
    }
    if (sql.includes('FROM hab_useractstates')) {
      const rows = this.actStates.filter((s) => s.userId === params[0]);
      if (!sql.includes('actKey = ?')) return rows.slice(-1);
      return rows.filter((s) => s.programId === params[1] && s.actKey === params[2]);
    }
    if (sql.includes('AS cardText')) {
      return this.#filterFeedbacks(sql, params).slice(0, 8).map((f) => {
        const card = this.recommendations.find((r) => r.taskUpdateFeedbackId === f.id && r.status === 'ready');
        const m = this.aimeta.find((x) => x.taskUploadId === f.taskUploadId) ?? {};
        return {
          feedbackId: f.id, text: this.uploads[f.taskUploadId] ?? null, score: f.score, createdAt: f.createdAt ?? new Date(),
          cardText: card?.recommendation ?? null, seenAt: card?.seenAt ?? null, repetitionFlag: m.repetitionFlag,
          actComplete: m.actComplete, decision: m.recDecision, topic: m.recTopic, level: m.recLevel,
        };
      });
    }
    if (sql.includes('FROM hab_aicontexts')) {
      const [scopeType, scopeId] = params;
      const r = this.hab_aicontexts.find((c) => c.scopeType === scopeType && c.scopeId === scopeId && c.isActive !== 0);
      return r ? [r] : [];
    }
    if (sql.includes('FROM hab_usercoachingprofiles')) {
      const r = this.profiles.find((p) => p.userId === params[0] && p.programId === params[1]);
      return r ? [r] : [];
    }
    if (sql.includes('FROM hab_taskupdateaimeta')) {
      const r = this.aimeta.find((m) => m.taskUploadId === params[0]);
      return r ? [r] : [];
    }
    if (sql.includes('FROM taskUpdateRecommendations')) {
      const fbs = this.#filterFeedbacks(sql, params);
      return this.recommendations
        .filter((r) => r.status === 'ready' && r.recommendation !== null && fbs.some((f) => f.id === r.taskUpdateFeedbackId))
        .sort((a, b) => b.id - a.id).slice(0, 3).map((r) => ({ recommendation: r.recommendation }));
    }
    if (sql.includes('WHERE f.taskUploadId = ?')) {
      const f = this.feedbacks.filter((r) => r.taskUploadId === params[0]).sort((a, b) => b.id - a.id)[0];
      return f ? [{ ...f, feedbackId: f.id, feedbackStatus: f.status, text: this.uploads[f.taskUploadId] ?? null }] : [];
    }
    if (sql.includes('COUNT(*)') && sql.includes('taskUpdateFeedbacks')) {
      return [{ priorCount: this.#filterFeedbacks(sql, params).length }];
    }
    if (sql.includes('SELECT tu.text AS text, f.score')) {
      return this.#filterFeedbacks(sql, params).slice(0, 3).map((f) => ({
        text: this.uploads[f.taskUploadId] ?? null, score: f.score, reflectedPrevFeedback: f.reflectedPrevFeedback ?? null,
      }));
    }
    if (sql.includes('SELECT tu.text AS text')) {
      return this.#filterFeedbacks(sql, params).slice(0, 200).map((f) => ({ text: this.uploads[f.taskUploadId] ?? null }));
    }
    if (sql.includes('FROM taskUpdateFeedbacks')) {
      const m = this.#filterFeedbacks(sql, params)[0];
      if (!m) return [];
      const t = this.tasks.find((x) => x.id === m.taskId);
      return [{ taskName: t?.taskName, taskDescription: t?.taskDescription, textUpdate: this.uploads[m.taskUploadId] ?? null, feedback: m.feedback }];
    }
    throw new Error(`FakePool: unhandled query — ${sql}`);
  }

  addFeedback(row, text) {
    const id = this.feedbacks.length + 1;
    const full = { id, status: 'ok', taskUploadId: 100 + id, score: 6, reflectedPrevFeedback: 'na', feedback: 'prior feedback', ...row };
    this.feedbacks.push(full);
    this.uploads[full.taskUploadId] = text ?? `update text ${id}`;
    return full;
  }
}

// ── Builders ─────────────────────────────────────────────────────────────────

const GOOD = {
  uvs: 78, relevance: 20, specificity: 18, authenticity: 20, structure: 20,
  action: 1, process: 1, outcome: 0, reflectedPreviousFeedback: 'na', feedback: 'Clear update naming the deliverable and the step taken.',
};
const GOOD_REC = { recommendation: 'Nice work! Going forward, add what changed after you re-coded the denied claim and which guideline you used.' };

function buildPipeline(evalProvider, recProvider) {
  const retryHandler = new RetryHandler({ maxRetries: 3, backoffMs: 0, delayFn: instantDelay, logger: stubLogger });
  const rateLimiter = { wait: instantDelay, getDelayMs: () => 0 };
  const repetitionAnalyzer = new RepetitionAnalyzer(TextNormalizer, stubLogger);
  return new AIProcessingPipeline({
    validationStage: new ValidationStage(stubLogger),
    repetitionStage: new RepetitionStage(repetitionAnalyzer, stubLogger),
    aiEvaluationStage: new AIEvaluationStage(evalProvider, retryHandler, rateLimiter, stubLogger),
    feedbackStage: new FeedbackStage(new FeedbackEngine(stubLogger), stubLogger),
    scoringStage: new ScoringStage(new UVSValidator(), new EQSCalculator(), new HabitScorer(new WeightedScoringStrategy(), stubLogger), stubLogger),
    recommendationGenerationStage: new RecommendationGenerationStage(recProvider, retryHandler, rateLimiter, stubLogger),
    recommendationStage: new RecommendationStage(new RecommendationEngine(stubLogger), stubLogger),
    repetitionAnalyzer,
    habitScorer: new HabitScorer(new WeightedScoringStrategy(), stubLogger),
    memoryStore: null,
    logger: stubLogger,
  });
}

function build({ evalOpts = {}, recOpts = {}, pool = new FakePool() } = {}) {
  const evalProvider = new MockProvider({ defaultResponse: GOOD, ...evalOpts });
  const recProvider = new MockRecommendationProvider({ defaultResponse: GOOD_REC, ...recOpts });
  const callbacks = [];
  const fakeFetch = async (url, opts) => { callbacks.push(JSON.parse(opts.body)); return { ok: true, status: 200 }; };
  const aiRepo = new AiContextRepository(pool, stubLogger);
  const processor = new SignalProcessor({
    pipeline: buildPipeline(evalProvider, recProvider),
    userTaskLookupRepository: new UserTaskLookupRepository(pool, stubLogger),
    feedbackRepository: new FeedbackRepository(pool, stubLogger),
    aiContextRepository: aiRepo,
    logger: stubLogger,
    callbackUrl: 'https://aspire.example.test/cb',
    callbackApiKey: 'test-key',
    deliverCallback: (payload, deps) => deliverRecommendationCallback(payload, { ...deps, fetchFn: fakeFetch, delayFn: instantDelay }),
  });
  return { pool, evalProvider, recProvider, processor, callbacks, aiRepo };
}

/** Starts a tiny express app (the real routers) on a random port. */
async function startApp(processor, { apiKey = 'good-key' } = {}) {
  process.env.ASPIRE_TO_SIGNAL_KEY = apiKey;
  const app = express();
  app.locals.inFlightJobs = new Set();
  app.use(express.json());
  app.use((req, res, next) => { req.correlationId = 'test'; next(); });
  app.use('/api/signal', requireApiKey(stubLogger), createSignalRouter({ signalProcessor: processor, logger: stubLogger }));
  app.use('/api/recommendation', requireApiKey(stubLogger), createRecommendationRouter({ signalProcessor: processor, logger: stubLogger }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, key = apiKey) => {
    const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const drain = () => Promise.allSettled([...app.locals.inFlightJobs]);
  return { app, server, post, drain, close: () => new Promise((r) => server.close(r)) };
}

function fakeLlmFetch(content) {
  const sent = [];
  const fn = async (url, opts) => {
    sent.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { total_tokens: 10 } }) };
  };
  fn.sent = sent;
  return fn;
}
const FAKE_CFG = {
  OPENROUTER_API_KEY: 'test-not-real', OPENROUTER_MODEL_EVALUATION: 'test/eval-model', OPENROUTER_MODEL_RECOMMENDATION: 'test/rec-model',
  OPENROUTER_HTTP_REFERER: 'x', OPENROUTER_APP_NAME: 'x', OPENROUTER_DISABLE_REASONING: true,
};
const hu = (extra = {}) => new HabitUpdate({
  name: 'Secret Participant Name', programName: 'S2M', taskName: 'Explain a coding concept',
  taskDescription: 'Explain one coding concept simply.', textUpdate: 'I explained modifier 25 to a new coder using two claims.', ...extra,
});
const DC = { programName: 'Medical Coding Mastery', programDescription: 'Daily habits for medical coders', designation: 'Jr.MedicalCoder' };

(async () => {
  // ═════════════════════════ P1 ═════════════════════════════════════════════
  await check('P1 route: OLD body (no taskUploadId/programId) works; old fields intact + new optional fields', async () => {
    const { processor, pool } = build();
    const s = await startApp(processor);
    const r = await s.post('/api/signal', { userId: 1, taskId: 5, textUpdate: 'I explained modifier 25 using two claims.' });
    await s.drain(); await s.close();
    assert.strictEqual(r.status, 201);
    for (const k of ['feedbackId', 'userId', 'taskId', 'updateCount', 'feedback', 'scores', 'reflectedPrevFeedback', 'recommendationStatus']) assert.ok(k in r.body, `missing ${k}`);
    for (const k of ['uvs', 'eqs', 'score', 'validityLabel', 'qualityLabel']) assert.ok(k in r.body.scores, `missing scores.${k}`);
    assert.strictEqual(r.body.recommendationStatus, 'pending');
    assert.strictEqual(r.body.evaluationFailed, false);
    assert.strictEqual(r.body.taskUploadId, null);
    assert.ok(pool.calls.length > 0);
  });

  await check('P1 route: taskUploadId + programId are accepted and echoed (response and callback)', async () => {
    const { processor, callbacks } = build();
    const s = await startApp(processor);
    const r = await s.post('/api/signal', { userId: 1, taskId: 5, textUpdate: 'I explained modifier 25.', taskUploadId: 4242, programId: 685 });
    await s.drain(); await s.close();
    assert.strictEqual(r.body.taskUploadId, 4242);
    const cb = callbacks.find((c) => c.feedbackId === r.body.feedbackId);
    assert.strictEqual(cb.taskUploadId, 4242);
    assert.strictEqual(cb.status, 'ready');
    assert.strictEqual(cb.recAttempts, 1);
    assert.ok(Number.isFinite(cb.recLatencyMs));
    assert.ok(typeof cb.recFocus === 'string' && cb.recFocus.length > 0);
  });

  await check('P1 route: failed Gen 1 call => evaluationFailed:true, zero scores, fallback text (old builds), callback failed', async () => {
    const { processor, callbacks } = build({ evalOpts: { shouldFail: true } });
    const s = await startApp(processor);
    const r = await s.post('/api/signal', { userId: 1, taskId: 5, textUpdate: 'I explained modifier 25.', taskUploadId: 9 });
    await s.drain(); await s.close();
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.evaluationFailed, true);
    assert.strictEqual(r.body.scores.score, 0);
    assert.strictEqual(r.body.scores.uvs, 0);
    assert.ok(/failed/i.test(r.body.feedback));
    const cb = callbacks.find((c) => c.feedbackId === r.body.feedbackId);
    assert.strictEqual(cb.status, 'failed');
    assert.ok(!('recommendation' in cb));
    assert.strictEqual(cb.failureReason, 'evaluation_failed');
    assert.strictEqual(cb.taskUploadId, 9);
  });

  for (const bad of ['', '   ', 'Evaluation failed - please review manually', '{"recommendation":"x"}', 'ok ok']) {
    await check(`P1 Gen 2: invalid output ${JSON.stringify(bad)} twice => FAILED (no text), exactly 2 attempts`, async () => {
      const { processor, recProvider, callbacks } = build({ recOpts: { defaultResponse: { recommendation: bad } } });
      const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'I explained modifier 25.' });
      await processor.runBackgroundRecommendation(o);
      assert.strictEqual(recProvider.getCallCount(), 2);
      const cb = callbacks[0];
      assert.strictEqual(cb.status, 'failed');
      assert.ok(!('recommendation' in cb));
      assert.strictEqual(cb.failureReason, 'invalid_output');
      assert.strictEqual(cb.recAttempts, 2);
    });
  }

  await check('P1 Gen 2: invalid first output, valid on the ONE extra attempt => ready', async () => {
    const { processor, recProvider, callbacks } = build();
    recProvider.queueResponse({ recommendation: '' });
    recProvider.queueResponse(GOOD_REC);
    const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'I explained modifier 25.' });
    await processor.runBackgroundRecommendation(o);
    assert.strictEqual(recProvider.getCallCount(), 2);
    assert.strictEqual(callbacks[0].status, 'ready');
    assert.strictEqual(callbacks[0].recAttempts, 2);
    assert.ok(callbacks[0].recommendation.length > 10);
  });

  await check('P1 Gen 2: provider throwing => failed with failureReason, no fallback text', async () => {
    const { processor, callbacks } = build({ recOpts: { shouldFail: true } });
    const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'I explained modifier 25.' });
    await processor.runBackgroundRecommendation(o);
    assert.strictEqual(callbacks[0].status, 'failed');
    assert.ok(!('recommendation' in callbacks[0]));
    assert.ok(callbacks[0].failureReason);
  });

  await check('P1 Gen 2: empty update (short-circuit) => failed no_update, never "No Update Submitted" as ready', async () => {
    const { processor, callbacks } = build();
    const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: '   ' });
    await processor.runBackgroundRecommendation(o);
    assert.strictEqual(callbacks[0].status, 'failed');
    assert.strictEqual(callbacks[0].failureReason, 'no_update');
    assert.ok(!('recommendation' in callbacks[0]));
  });

  await check('P1 callback: a "ready" payload carrying any fallback string is delivered as failed without text', () => {
    for (const f of FALLBACKS) {
      const p = sanitizePayload({ feedbackId: 'x', status: 'ready', recommendation: f });
      assert.strictEqual(p.status, 'failed', f);
      assert.ok(!('recommendation' in p));
    }
    const ok = sanitizePayload({ feedbackId: 'x', status: 'ready', recommendation: 'Nice work! Add the number of claims you reviewed.' });
    assert.strictEqual(ok.status, 'ready');
    const failedWithText = sanitizePayload({ feedbackId: 'x', status: 'failed', recommendation: 'leak' });
    assert.ok(!('recommendation' in failedWithText));
  });

  await check('P1 history: failed/timeout/eval_failed rows are NOT counted (status = ok only)', async () => {
    const { processor, pool } = build();
    pool.addFeedback({ userId: 1, taskId: 5, updateCount: 1, programId: 685, status: 'ok' }, 'first ok');
    pool.addFeedback({ userId: 1, taskId: 5, updateCount: 2, programId: 685, status: 'failed' }, 'failed one');
    pool.addFeedback({ userId: 1, taskId: 5, updateCount: 3, programId: 685, status: 'timeout' }, 'timeout one');
    pool.addFeedback({ userId: 1, taskId: 5, updateCount: 4, programId: 685, status: 'eval_failed' }, 'eval failed one');
    const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'third real update here.' });
    assert.strictEqual(o.updateCount, 2);
    assert.ok(pool.calls.some((c) => c.sql.includes("f.status = 'ok'") && c.sql.includes('COUNT(*)')), 'count query must filter status');
    assert.ok(pool.calls.some((c) => c.sql.includes("f.status = 'ok'") && c.sql.includes('LIMIT 1')), 'previous-update query must filter status');
    assert.strictEqual(o.gen1.context.previousContext.previousUpdate, 'first ok');
  });

  await check('P1 history: keyed by program + task NAME (Dot/Span variants share it; other program does not)', async () => {
    const { processor, pool } = build();
    pool.addFeedback({ userId: 1, taskId: 5, updateCount: 1, programId: 685 }, 'update on task 5');
    pool.addFeedback({ userId: 1, taskId: 7, updateCount: 1, programId: 999 }, 'same name, other program');
    const viaVariant = await processor.processSignal({ userId: 1, taskId: 6, textUpdate: 'second update on the variant task id 6.' });
    assert.strictEqual(viaVariant.updateCount, 2, 'task 6 shares name+program with task 5');
    assert.strictEqual(viaVariant.gen1.context.previousContext.previousUpdate, 'update on task 5');
    const other = await processor.processSignal({ userId: 1, taskId: 7, textUpdate: 'a fresh update in the other program.' });
    assert.strictEqual(other.updateCount, 2, 'task 7 (program 999) only sees its own history');
    assert.strictEqual(other.gen1.context.previousContext.previousUpdate, 'same name, other program');
  });

  await check('P1 history: falls back to the old taskId key when the new join/columns fail', async () => {
    const { processor, pool } = build();
    pool.addFeedback({ userId: 1, taskId: 5, updateCount: 1, programId: 685 }, 'update on task 5');
    pool.failOn.push({ includes: 'cur.taskName', code: 'ER_BAD_FIELD_ERROR' });
    const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'another update on task five.' });
    assert.strictEqual(o.updateCount, 2);
    pool.failOn.push({ includes: "f.status = 'ok'", code: 'ER_BAD_FIELD_ERROR' });   // status column missing too
    const o2 = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'another update on task five again.' });
    assert.strictEqual(o2.updateCount, 2, 'last-resort unfiltered legacy query still works');
  });

  await check('P1 F1-lite ON: processor builds domain context; Gen 1 + Gen 2 prompts carry it + system rule; no participant name in Gen 2', async () => {
    await withEnv({ DOMAIN_CONTEXT_ENABLED: 'true' }, async () => {
      const { processor, evalProvider } = build();
      await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'I explained modifier 25.' });
      const dc = evalProvider.getCallLog()[0].previousContext.domainContext;
      assert.strictEqual(dc.programName, 'Medical Coding Mastery');
      assert.strictEqual(dc.designation, 'Jr. Medical Coder');

      const f1 = fakeLlmFetch({ ...GOOD });
      await new OpenRouterProvider(FAKE_CFG, { fetchFn: f1 }).evaluate(hu(), { domainContext: dc });
      const [sys, usr] = [f1.sent[0].messages[0].content, f1.sent[0].messages[1].content];
      assert.ok(usr.includes('DOMAIN CONTEXT'));
      assert.ok(usr.includes('Program: Medical Coding Mastery'));
      assert.ok(usr.includes('Participant role: Jr. Medical Coder'));
      assert.ok(usr.includes('Daily habits for medical coders'));
      assert.ok(!usr.includes('<p>'), 'HTML stripped');
      assert.ok(sys.includes('DOMAIN CONTEXT RULE'));
      assert.ok(sys.startsWith(OpenRouterProvider.SYSTEM_PROMPT));

      const f2 = fakeLlmFetch(GOOD_REC);
      await new OpenRouterRecommendationProvider(FAKE_CFG, { fetchFn: f2 }).generateRecommendation(hu(), { relevance: 20, eqs: 2, domainContext: dc });
      // (the name check below is on the Gen 2 request)
      const [sys2, usr2] = [f2.sent[0].messages[0].content, f2.sent[0].messages[1].content];
      assert.ok(usr2.includes('DOMAIN CONTEXT') && sys2.includes('DOMAIN CONTEXT RULE'));
      assert.ok(!usr2.includes('Secret Participant Name'), 'participant name must not be added to Gen 2');
      assert.ok(!/location|team/i.test(usr2.split('HABIT UPDATE')[0]));
    });
  });

  await check('P1 domain context with data missing => no block and no domain rule', async () => {
    await withEnv({ DOMAIN_CONTEXT_ENABLED: 'true' }, async () => {
      const pool = new FakePool();
      pool.tasks = [{ id: 5, taskName: 'T', taskDescription: 'D', programId: null }];
      pool.programs = []; pool.users[0].designation = '';
      const { processor, evalProvider } = build({ pool });
      await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'something done today.' });
      assert.strictEqual(evalProvider.getCallLog()[0].previousContext.domainContext, null);
      const f1 = fakeLlmFetch({ ...GOOD });
      await new OpenRouterProvider(FAKE_CFG, { fetchFn: f1 }).evaluate(hu(), { domainContext: null });
      assert.ok(!f1.sent[0].messages[1].content.includes('DOMAIN CONTEXT'));
      assert.ok(!f1.sent[0].messages[0].content.includes('DOMAIN CONTEXT RULE'));
    });
  });

  await check('P1 F1-lite: designation falls back to uservariables; schema errors fall back to the old queries', async () => {
    await withEnv({ DOMAIN_CONTEXT_ENABLED: 'true' }, async () => {
      const pool = new FakePool();
      pool.users[0].designation = '';
      pool.userVariables.push({ userId: 1, designation: 'SrMedicalCoder' });
      const { processor, evalProvider } = build({ pool });
      await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'did a thing today.' });
      assert.strictEqual(evalProvider.getCallLog()[0].previousContext.domainContext.designation, 'Sr. Medical Coder');

      pool.failOn.push({ includes: 'programs p', code: 'ER_NO_SUCH_TABLE' }, { includes: 'u.designation', code: 'ER_BAD_FIELD_ERROR' });
      const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'did a second thing today.' });
      assert.ok(o.updateCount >= 1, 'request still succeeds with the older queries');
    });
  });

  await check('P1 normaliseDesignation', () => {
    assert.strictEqual(normaliseDesignation('Jr.MedicalCoder'), 'Jr. Medical Coder');
    assert.strictEqual(normaliseDesignation('SrMedicalCoder'), 'Sr. Medical Coder');
    assert.strictEqual(normaliseDesignation('  medical_coder '), 'medical coder');
    assert.strictEqual(normaliseDesignation('Jr Medical Coder'), 'Jr. Medical Coder');
    assert.strictEqual(normaliseDesignation('QA Auditor'), 'QA Auditor');
    assert.strictEqual(normaliseDesignation('null'), '');
    assert.strictEqual(normaliseDesignation(null), '');
  });

  await check('P1 Labels/engine: validateRecommendation rejects every fallback string', () => {
    for (const f of FALLBACKS) assert.strictEqual(RecommendationEngine.isValidText(f), false, f);
    assert.strictEqual(RecommendationEngine.isValidText('Nice work! Add the numbers you used.'), true);
  });

  // ═════════════════════════ P2 ═════════════════════════════════════════════
  await check('P2 details: pillars, flags, repetitionFlag, textHash (sha256 of normalised text), genModel, promptVersion, latencyMs, failureReason', async () => {
    const { processor } = build();
    const s = await startApp(processor);
    const text = '  I Explained   modifier 25\n to a new coder.  ';
    const r = await s.post('/api/signal', { userId: 1, taskId: 5, textUpdate: text, taskUploadId: 1 });
    await s.drain(); await s.close();
    const d = r.body.details;
    assert.deepStrictEqual(Object.keys(d).sort(), ['action', 'authenticity', 'failureReason', 'genModel', 'latencyMs', 'outcome', 'process', 'promptVersion', 'relevance', 'repetitionFlag', 'specificity', 'structure', 'textHash'].sort());
    assert.strictEqual(d.relevance, 20); assert.strictEqual(d.specificity, 18); assert.strictEqual(d.authenticity, 20); assert.strictEqual(d.structure, 20);
    assert.strictEqual(d.action, 1); assert.strictEqual(d.process, 1); assert.strictEqual(d.outcome, 0);
    assert.strictEqual(d.textHash, textHash('i explained modifier 25 to a new coder.'));
    assert.strictEqual(d.textHash, require('crypto').createHash('sha256').update('i explained modifier 25 to a new coder.').digest('hex'));
    assert.strictEqual(d.promptVersion, getPromptVersion());
    assert.ok(Number.isFinite(d.latencyMs));
    assert.strictEqual(d.failureReason, null);
    assert.ok(['NONE', 'POSSIBLE_REPEAT', 'REPEAT'].includes(d.repetitionFlag));
  });

  await check('P2 details on failed evaluation: pillars null, failureReason set', async () => {
    const { processor } = build({ evalOpts: { shouldFail: true } });
    const s = await startApp(processor);
    const r = await s.post('/api/signal', { userId: 1, taskId: 5, textUpdate: 'I explained modifier 25.' });
    await s.drain(); await s.close();
    assert.strictEqual(r.body.details.relevance, null);
    assert.ok(r.body.details.failureReason);
    assert.ok(r.body.details.textHash);
  });

  await check('P2 hab_aicontexts: program -> customer fallback chain; fields enrich the block; avoidTopics/glossary/brief present', async () => {
    await withEnv({ DOMAIN_CONTEXT_ENABLED: 'true', AICONTEXT_ENABLED: 'true' }, async () => {
      const { processor, pool, evalProvider } = build();
      pool.hab_aicontexts.push({ scopeType: 'customer', scopeId: 9, domain: 'Medical coding (healthcare revenue cycle)', audienceRole: 'Medical coders and QA auditors', brief: 'Coders assign ICD-10/CPT codes.', glossary: { 'coding concept': 'a medical coding rule such as a modifier' }, goodExample: 'EXAMPLE_TEXT', avoidTopics: '["programming","software"]' });
      await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'did a thing today.' });
      const dc = evalProvider.getCallLog()[0].previousContext.domainContext;
      assert.strictEqual(dc.aiContext.scopeType, 'customer');
      const f1 = fakeLlmFetch({ ...GOOD });
      await new OpenRouterProvider(FAKE_CFG, { fetchFn: f1 }).evaluate(hu(), { domainContext: dc });
      const usr = f1.sent[0].messages[1].content;
      assert.ok(usr.includes('Field: Medical coding (healthcare revenue cycle)'));
      assert.ok(usr.includes('Audience: Medical coders and QA auditors'));
      assert.ok(usr.includes('Glossary: coding concept = a medical coding rule'));
      assert.ok(usr.includes('Do not bring in: programming, software'));
      assert.ok(usr.includes('EXAMPLE_TEXT'), 'first update of the task => example included');

      pool.hab_aicontexts.push({ scopeType: 'program', scopeId: 685, domain: 'PROGRAM LEVEL DOMAIN' });
      const fresh = new AiContextRepository(pool, stubLogger);
      assert.strictEqual((await fresh.getAiContext({ programId: 685, customerId: 9 })).domain, 'PROGRAM LEVEL DOMAIN');
    });
  });

  await check('P2 hab_aicontexts: goodExample only on the first update or when struggling', async () => {
    await withEnv({ DOMAIN_CONTEXT_ENABLED: 'true', AICONTEXT_ENABLED: 'true', TRAJECTORY_CONTEXT_ENABLED: 'true' }, async () => {
      const { processor, pool, evalProvider } = build();
      pool.hab_aicontexts.push({ scopeType: 'program', scopeId: 685, domain: 'D', goodExample: 'EXAMPLE_TEXT' });
      pool.addFeedback({ userId: 1, taskId: 5, updateCount: 1, programId: 685 }, 'earlier');
      await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'second update here.' });
      assert.strictEqual(evalProvider.getCallLog()[0].previousContext.domainContext.includeExample, false);
      pool.profiles.push({ userId: 1, programId: 685, avgScoreRecent: 3.2, scoreTrend: -2, recurringGap: 'specificity', reflectionRate: 0.2 });
      const p2 = build({ pool });
      await p2.processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'third update here.' });
      assert.strictEqual(p2.evalProvider.getCallLog()[0].previousContext.domainContext.includeExample, true);
    });
  });

  await check('P2 hab_aicontexts: missing table / grant => behaves as today, warns once, caches', async () => {
    await withEnv({ DOMAIN_CONTEXT_ENABLED: 'true', AICONTEXT_ENABLED: 'true' }, async () => {
      const pool = new FakePool();
      pool.failOn.push({ includes: 'FROM hab_aicontexts', code: 'ER_NO_SUCH_TABLE' });
      let warns = 0;
      const repo = new AiContextRepository(pool, { ...stubLogger, warn: () => { warns += 1; } });
      assert.strictEqual(await repo.getAiContext({ programId: 685, customerId: 9 }), null);
      assert.strictEqual(await repo.getAiContext({ programId: 685, customerId: 9 }), null);
      assert.strictEqual(await repo.getAiContext({ programId: 1, customerId: 2 }), null);
      assert.strictEqual(warns, 1, 'warn once');
      const { processor, evalProvider } = build({ pool });
      await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'did a thing today.' });
      assert.strictEqual(evalProvider.getCallLog()[0].previousContext.domainContext.aiContext, null);
    });
  });

  await check('P2 hab_aicontexts: cached briefly in memory (TTL)', async () => {
    const pool = new FakePool();
    pool.hab_aicontexts.push({ scopeType: 'program', scopeId: 685, domain: 'D1' });
    let now = 1000;
    const repo = new AiContextRepository(pool, stubLogger, { now: () => now, ttlMs: 5000 });
    await repo.getAiContext({ programId: 685 });
    await repo.getAiContext({ programId: 685 });
    assert.strictEqual(pool.calls.filter((c) => c.sql.includes('hab_aicontexts')).length, 1);
    now += 6000;
    pool.hab_aicontexts[0].domain = 'D2';
    assert.strictEqual((await repo.getAiContext({ programId: 685 })).domain, 'D2');
  });

  await check('P2 hab_aicontexts: a failing lookup never breaks Gen 1 (swallowed => no context)', async () => {
    await withEnv({ DOMAIN_CONTEXT_ENABLED: 'true', AICONTEXT_ENABLED: 'true' }, async () => {
      const { processor, aiRepo, evalProvider } = build();
      aiRepo.getAiContext = async () => { throw new Error('boom'); };
      await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'did a thing today.' });
      assert.strictEqual(evalProvider.getCallLog()[0].previousContext.domainContext.aiContext, null);
    });
  });

  // ═════════════════════════ P3 ═════════════════════════════════════════════
  await check('P3 history: last 5 ok updates (up to 1500 chars) with their cards reach Gen 2 and its prompt; failed/other rows excluded', async () => {
    const { processor, recProvider, pool } = build();
    const long = `start ${'x'.repeat(900)} CANNOT-GET-BASELINE`;
    for (let i = 1; i <= 7; i += 1) {
      const f = pool.addFeedback({ userId: 1, taskId: 5, updateCount: i, programId: 685, score: i }, i === 7 ? long : `update number ${i}`);
      pool.recommendations.push({ id: i, taskUpdateFeedbackId: f.id, status: 'ready', recommendation: `CARD ${i} text for the participant.`, seenAt: new Date() });
    }
    pool.addFeedback({ userId: 1, taskId: 5, updateCount: 8, programId: 685, status: 'failed' }, 'FAILED UPDATE TEXT');
    pool.addFeedback({ userId: 2, taskId: 5, updateCount: 1, programId: 685 }, 'OTHER USER');

    const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'new update today with details.' });
    await processor.runBackgroundRecommendation(o);
    const ec = recProvider.getCallLog()[0].evalContext;
    assert.strictEqual(ec.coaching.history.length, 5);
    assert.ok(ec.coaching.history[0].text.includes('CANNOT-GET-BASELINE'), 'long text is not cut at 200 chars');
    assert.ok(ec.coaching.history[0].seen);
    const t = JSON.stringify(ec.coaching.history);
    assert.ok(!t.includes('FAILED UPDATE TEXT') && !t.includes('OTHER USER'));

    const f2 = fakeLlmFetch({ requirements: [] });
    await new OpenRouterRecommendationProvider(FAKE_CFG, { fetchFn: f2 }).generateRecommendation(hu(), ec);
    const [sys, usr] = [f2.sent[0].messages[0].content, f2.sent[0].messages[1].content];
    assert.ok(sys.startsWith('You assess one daily habit update'));
    assert.ok(usr.includes('ACT TEXT: Explain one coding concept simply.'));
    assert.ok(usr.includes('LAST CARD SHOWN: CARD 7'));
    assert.ok(usr.includes('CANNOT-GET-BASELINE'));
    assert.ok(usr.includes('WORDING LEVEL: normal'));
    assert.strictEqual(f2.sent[0].temperature, 0);
  });

  await check('P3 Gen 2 rule priority is decided in code: relevance 0 -> task behaviour; repeat -> new content; else weakest', () => {
    assert.strictEqual(computeRecFocus({ relevance: 0, specificity: 0, action: 0 }, { mode: 'weakest' }), 'relevance');
    assert.strictEqual(computeRecFocus({ relevance: 20, repetitionFlag: 'REPEAT', action: 0 }, { mode: 'weakest' }), 'repeat');
    assert.strictEqual(computeRecFocus({ relevance: 20, repetitionFlag: 'POSSIBLE_REPEAT' }, { mode: 'weakest' }), 'repeat');
    assert.strictEqual(computeRecFocus({ relevance: 20, specificity: 5, authenticity: 20, structure: 20, action: 1, process: 1, outcome: 1 }, { mode: 'weakest' }), 'specificity');
    assert.strictEqual(computeRecFocus({ relevance: 25, specificity: 25, authenticity: 25, structure: 25, action: 1, process: 0, outcome: 1 }, { mode: 'weakest' }), 'process');
    assert.strictEqual(computeRecFocus({ relevance: 25, specificity: 25, authenticity: 25, structure: 25, action: 1, process: 1, outcome: 1 }, { mode: 'weakest' }), 'specificity');
    // legacy order unchanged when the flag is off
    assert.strictEqual(computeRecFocus({ relevance: 20, specificity: 1, action: 1, process: 0, outcome: 0 }, { mode: 'legacy' }), 'outcome');
  });

  await check('P3 deterministic scoring (always on): Gen 1 temperature 0 + seed 42 + calibration rule; promptVersion tagged', async () => {
    await withEnv({}, async () => {
      const f1 = fakeLlmFetch({ ...GOOD });
      await new OpenRouterProvider(FAKE_CFG, { fetchFn: f1 }).evaluate(hu());
      assert.strictEqual(f1.sent[0].temperature, 0);
      assert.strictEqual(f1.sent[0].seed, 42);
      assert.ok(f1.sent[0].messages[0].content.includes('SCORING CALIBRATION RULE'));
      assert.ok(/polish|fluency/i.test(f1.sent[0].messages[0].content));
      assert.ok(getPromptVersion().includes('det'));
    });
  });

  await check('P3 F5 exact repeat (always on): repetitionFlag REPEAT + score capped at 3, consistent in details and Gen 2', async () => {
    await withEnv({}, async () => {
      const { processor, pool, recProvider } = build();
      pool.addFeedback({ userId: 1, taskId: 5, updateCount: 1, programId: 685 }, 'I explained modifier 25 to a new coder.');
      const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'I explained modifier 25 to a new coder.' });
      assert.strictEqual(o.gen1.repetitionFlag, 'REPEAT');
      assert.ok(o.gen1.score <= 3);
      await processor.runBackgroundRecommendation(o);
      assert.strictEqual(recProvider.getCallLog()[0].evalContext.repetitionFlag, 'REPEAT');
      // a different text is untouched
      const o2 = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'Completely different work on a denial today.' });
      assert.ok(!o2.gen1.exactRepeat);
      assert.ok(o2.gen1.score > 3);
    });
  });

  await check('P3 F5 exact repeat: only OK updates of the SAME user+task count (failed row / other user / other program ignored)', async () => {
    await withEnv({ DETERMINISTIC_SCORING_ENABLED: 'true', REPEAT_CAP_MODE: 'cap' }, async () => {
      const { processor, pool } = build();
      const same = 'same words as before here.';
      pool.addFeedback({ userId: 1, taskId: 5, updateCount: 1, programId: 685, status: 'failed' }, same);
      pool.addFeedback({ userId: 2, taskId: 5, updateCount: 1, programId: 685 }, same);
      pool.addFeedback({ userId: 1, taskId: 7, updateCount: 1, programId: 999 }, same);
      const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: same });
      assert.ok(!o.gen1.exactRepeat);
    });
  });

  await check('P3 flags: hab_usercoachingprofiles / history tables missing => Gen 2 still runs, prompt falls back gracefully', async () => {
    await withEnv({ TRAJECTORY_CONTEXT_ENABLED: 'true' }, async () => {
      const pool = new FakePool();
      pool.failOn.push({ includes: 'hab_usercoachingprofiles', code: 'ER_NO_SUCH_TABLE' }, { includes: 'taskUpdateRecommendations', code: 'ER_TABLEACCESS_DENIED_ERROR' }, { includes: 'hab_useractstates', code: 'ER_NO_SUCH_TABLE' });
      const { processor, callbacks } = build({ pool });
      const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'did a thing today.' });
      await processor.runBackgroundRecommendation(o);
      assert.strictEqual(callbacks[0].status, 'ready');
    });
  });

  // ═════════════════════════ P4 ═════════════════════════════════════════════
  const seedUpload = (pool, over = {}) => pool.addFeedback({
    userId: 1, taskId: 5, updateCount: 2, programId: 685, taskUploadId: 555, signalFeedbackId: '1:5:2:1700000000000',
    uvs: 70, eqs: 2, score: 6.5, validityLabel: 'NEEDS DETAIL', feedback: 'You described the claim. The result is missing.', ...over,
  }, 'I re-coded the denied claim using modifier 25.');

  await check('P4 regenerate: auth required (401 without / wrong key)', async () => {
    const { processor, pool } = build(); seedUpload(pool);
    const s = await startApp(processor);
    const a = await s.post('/api/recommendation/regenerate', { taskUploadId: 555 }, null);
    const b = await s.post('/api/recommendation/regenerate', { taskUploadId: 555 }, 'wrong-key');
    await s.close();
    assert.strictEqual(a.status, 401); assert.strictEqual(b.status, 401);
  });

  await check('P4 regenerate: 400 on bad body; 404 when upload/feedback missing; no callback sent', async () => {
    const { processor, callbacks } = build();
    const s = await startApp(processor);
    const bad = await s.post('/api/recommendation/regenerate', { taskUploadId: 'abc' });
    const none = await s.post('/api/recommendation/regenerate', {});
    const missing = await s.post('/api/recommendation/regenerate', { taskUploadId: 999999 });
    await s.drain(); await s.close();
    assert.strictEqual(bad.status, 400); assert.strictEqual(none.status, 400);
    assert.strictEqual(missing.status, 404);
    assert.strictEqual(callbacks.length, 0);
  });

  await check('P4 regenerate: 404 when the upload row exists without text', async () => {
    const { processor, pool } = build(); const f = seedUpload(pool); delete pool.uploads[f.taskUploadId];
    const s = await startApp(processor);
    const r = await s.post('/api/recommendation/regenerate', { taskUploadId: 555 });
    await s.close();
    assert.strictEqual(r.status, 404);
  });

  await check('P4 regenerate: 202 immediately; Gen 2 ONLY (no Gen 1 call); callback carries feedbackId + taskUploadId + status ready; read-only SQL', async () => {
    const { processor, pool, evalProvider, recProvider, callbacks } = build();
    seedUpload(pool);
    const s = await startApp(processor);
    const r = await s.post('/api/recommendation/regenerate', { taskUploadId: 555 });
    assert.strictEqual(r.status, 202);
    assert.strictEqual(r.body.status, 'accepted');
    await s.drain(); await s.close();
    assert.strictEqual(evalProvider.getCallCount(), 0, 'Gen 1 must not run');
    assert.strictEqual(recProvider.getCallCount(), 1);
    assert.strictEqual(callbacks.length, 1);
    assert.strictEqual(callbacks[0].status, 'ready');
    assert.strictEqual(callbacks[0].taskUploadId, 555);
    assert.strictEqual(callbacks[0].feedbackId, '1:5:2:1700000000000');
    assert.ok(pool.calls.every((c) => /^\s*SELECT/i.test(c.sql)), 'only SELECT statements');
    // the stored feedback is what Gen 2 saw
    assert.strictEqual(recProvider.getCallLog()[0].evalContext.feedback, 'You described the claim. The result is missing.');
    assert.strictEqual(recProvider.getCallLog()[0].habitUpdate.textUpdate, 'I re-coded the denied claim using modifier 25.');
  });

  await check('P4 regenerate: uses hab_taskupdateaimeta pillars/flags when present; history excludes this and later updates', async () => {
    await withEnv({ TRAJECTORY_CONTEXT_ENABLED: 'true' }, async () => {
      const { processor, pool, recProvider } = build();
      const earlier = pool.addFeedback({ userId: 1, taskId: 5, updateCount: 1, programId: 685 }, 'EARLIER UPDATE');
      pool.recommendations.push({ id: 1, taskUpdateFeedbackId: earlier.id, status: 'ready', recommendation: 'EARLIER REC given before.' });
      seedUpload(pool);
      const later = pool.addFeedback({ userId: 1, taskId: 5, updateCount: 3, programId: 685 }, 'LATER UPDATE');
      pool.recommendations.push({ id: 3, taskUpdateFeedbackId: later.id, status: 'ready', recommendation: 'LATER REC should not appear.' });
      pool.aimeta.push({ taskUploadId: 555, relevance: 20, specificity: 4, authenticity: 20, structure: 20, actionFlag: 1, processFlag: 1, outcomeFlag: 1, repetitionFlag: 'NONE', textHash: 'abc' });
      const s = await startApp(processor);
      await s.post('/api/recommendation/regenerate', { taskUploadId: 555 });
      await s.drain(); await s.close();
      const ec = recProvider.getCallLog()[0].evalContext;
      assert.strictEqual(ec.specificity, 4);
      assert.strictEqual(ec.recFocus, 'specificity');
      const t = JSON.stringify(ec.coaching.history);
      assert.ok(t.includes('EARLIER UPDATE') && t.includes('EARLIER REC'));
      assert.ok(!t.includes('LATER'));
    });
  });

  await check('P4 regenerate: without hab_taskupdateaimeta (table missing) approximates from stored scores and still works', async () => {
    const { processor, pool, callbacks } = build();
    seedUpload(pool);
    pool.failOn.push({ includes: 'FROM hab_taskupdateaimeta', code: 'ER_NO_SUCH_TABLE' });
    const s = await startApp(processor);
    await s.post('/api/recommendation/regenerate', { taskUploadId: 555 });
    await s.drain(); await s.close();
    assert.strictEqual(callbacks[0].status, 'ready');
  });

  await check('P4 regenerate: idempotent — a second call while running starts no second job; a later call re-delivers', async () => {
    const { processor, pool, recProvider, callbacks } = build();
    seedUpload(pool);
    // slow Gen 2 so the first job is still running when the second request arrives
    const origGen = recProvider.generateRecommendation.bind(recProvider);
    let release; const gate = new Promise((r) => { release = r; });
    recProvider.generateRecommendation = async (...a) => { await gate; return origGen(...a); };
    const s = await startApp(processor);
    const r1 = await s.post('/api/recommendation/regenerate', { taskUploadId: 555 });
    const r2 = await s.post('/api/recommendation/regenerate', { taskUploadId: 555 });
    assert.strictEqual(r1.status, 202); assert.strictEqual(r2.status, 202);
    assert.strictEqual(r2.body.alreadyRunning, true);
    release(); await s.drain();
    assert.strictEqual(callbacks.length, 1);
    const r3 = await s.post('/api/recommendation/regenerate', { taskUploadId: 555 });
    assert.strictEqual(r3.status, 202);
    await s.drain(); await s.close();
    assert.strictEqual(callbacks.length, 2);
  });

  await check('P4 regenerate: Gen 2 invalid output => callback failed (no text) with taskUploadId', async () => {
    const { processor, pool, callbacks } = build({ recOpts: { defaultResponse: { recommendation: 'Evaluation failed - model error' } } });
    seedUpload(pool);
    const s = await startApp(processor);
    await s.post('/api/recommendation/regenerate', { taskUploadId: 555 });
    await s.drain(); await s.close();
    assert.strictEqual(callbacks[0].status, 'failed');
    assert.ok(!('recommendation' in callbacks[0]));
    assert.strictEqual(callbacks[0].taskUploadId, 555);
  });

  await check('P4 regenerate: a feedback row that is not ok (eval_failed) => callback failed evaluation_failed, no model call', async () => {
    const { processor, pool, recProvider, callbacks } = build();
    seedUpload(pool, { status: 'eval_failed' });
    const s = await startApp(processor);
    await s.post('/api/recommendation/regenerate', { taskUploadId: 555 });
    await s.drain(); await s.close();
    assert.strictEqual(callbacks[0].status, 'failed');
    assert.strictEqual(callbacks[0].failureReason, 'evaluation_failed');
    assert.strictEqual(recProvider.getCallCount(), 0);
  });

  // ═════════════════════════ cross-cutting ══════════════════════════════════
  await check('end to end: a balanced employee with nothing new to say gets status "none", with state saved for Aspire', async () => {
    const { processor, recProvider, pool, callbacks } = build();
    for (let i = 1; i <= 3; i += 1) {
      const f = pool.addFeedback({ userId: 1, taskId: 5, updateCount: i, programId: 685, score: 9 }, `good update ${i}`);
      pool.aimeta.push({ taskUploadId: f.taskUploadId, actComplete: 'complete', recDecision: i === 3 ? 'keep' : 'encourage' });
    }
    pool.actStates.push({
      userId: 1, programId: 685, actKey: coaching.actKey('Explain a coding concept', 'Explain one coding concept simply.'),
      level: 'normal', requirementsJson: { items: [{ id: 'r1', quote: 'Explain one coding concept', kind: 'action' }], parked: [] }, constraintsJson: [],
    });
    recProvider.queueResponse({ assessment: { requirements: [{ id: 'r1', status: 'met' }], drafts: {} } });
    const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'Explained modifier 25 with two claims and the coder fixed both.' });
    o.gen1.context.finalScore = { value: 9 };
    await processor.runBackgroundRecommendation(o);
    const cb = callbacks[0];
    assert.strictEqual(cb.status, 'none');
    assert.strictEqual(cb.recDecision, 'none');
    assert.strictEqual(cb.actState, 'balanced');
    assert.ok(!('recommendation' in cb) && cb.actKey);
  });

  await check('every query is parameterised and read-only (SELECT only)', async () => {
    const { processor, pool } = build();
    pool.addFeedback({ userId: 1, taskId: 5, updateCount: 1, programId: 685 }, 'x');
    await withEnv({ DOMAIN_CONTEXT_ENABLED: 'true', AICONTEXT_ENABLED: 'true', TRAJECTORY_CONTEXT_ENABLED: 'true', DETERMINISTIC_SCORING_ENABLED: 'true' }, async () => {
      const o = await processor.processSignal({ userId: 1, taskId: 5, textUpdate: 'again something done today.' });
      await processor.runBackgroundRecommendation(o);
    });
    assert.ok(pool.calls.length > 5);
    for (const c of pool.calls) assert.ok(/^\s*SELECT/i.test(c.sql), c.sql);
  });

  // ── Report ────────────────────────────────────────────────────────────────
  const failed = results.filter(([s]) => s === 'FAIL');
  for (const [status, name] of results) console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}`);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('test-feedback-redesign.js crashed:', e); process.exit(1); });
