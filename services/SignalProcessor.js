// signal_backend/services/SignalProcessor.js

'use strict';

// The ONE piece of new business logic in this service: it orchestrates the
// concurrent lookups (Branch A/B/C), builds the HabitUpdate domain entity,
// and calls the pipeline. Everything it calls into (pipeline, providers,
// scoring, feedback/recommendation engines) is required unmodified from
// engine/ via the factory — see factory/SignalBackendFactory.js.
//
// signal_backend never writes to a database and never creates a table — it
// reads (via feedbackRepository / userTaskLookupRepository, both read-only)
// and computes. Every write (the feedback row, the recommendation row) is
// done by aspire_backend. Gen 2's whole job is: compute the recommendation,
// then deliver it via the callback in services/aspireCallback.js — there is
// no local "pending" row to track that, the callback attempt itself is the
// only state.
const { HabitUpdate } = require('../engine/domain/entities/HabitUpdate');
const { Stopwatch } = require('../engine/infrastructure/Stopwatch');
const { deliverRecommendationCallback } = require('./aspireCallback');

/** Thrown when a signal references a userId/taskId that doesn't exist. */
class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
    this.status = 404;
  }
}

class SignalProcessor {
  #pipeline;
  #userTaskLookupRepository;
  #feedbackRepository;
  #logger;
  #callbackUrl;
  #callbackApiKey;
  #deliverCallback;

  constructor({
    pipeline,
    userTaskLookupRepository,
    feedbackRepository,
    logger,
    callbackUrl,
    callbackApiKey,
    deliverCallback = deliverRecommendationCallback,
  }) {
    this.#pipeline = pipeline;
    this.#userTaskLookupRepository = userTaskLookupRepository;
    this.#feedbackRepository = feedbackRepository;
    this.#logger = logger;
    this.#callbackUrl = callbackUrl;
    this.#callbackApiKey = callbackApiKey;
    this.#deliverCallback = deliverCallback;
  }

  /**
   * GENERATION 1 — synchronous path. Resolves Branches A/B/C concurrently,
   * runs the interactive evaluation pipeline, and returns everything the
   * route needs to respond. Nothing is persisted here — aspire_backend
   * writes the feedback row (to taskUpdateFeedbacks) right after this
   * response comes back, which is what the NEXT signal for this user+task
   * will read as history.
   *
   * @param {{ userId: number, taskId: number, textUpdate: string, programId?: number|string }} input
   * @returns {Promise<object>} everything the route needs to respond AND to
   *   later kick off the background recommendation job.
   * @throws {NotFoundError} when the user or task doesn't exist
   * @throws {ValidationError} when the resolved HabitUpdate fails validation
   */
  async processSignal({ userId, taskId, textUpdate, programId = null }) {
    const sw = new Stopwatch();

    // Branch A used to be two SEQUENTIAL cross-region queries (user, then
    // company via user.customerId) — since A/B/C run concurrently with each
    // other, that made Branch A the critical path of the whole DB phase.
    // getUserWithCompany() is one LEFT JOIN query instead; see
    // UserTaskLookupRepository#getUserWithCompany. Falls back to 'Aspire'
    // for companyName exactly as before when customerId/company is absent.
    const branchA = (async () => {
      const userWithCompany = await this.#userTaskLookupRepository.getUserWithCompany(userId);
      if (!userWithCompany) throw new NotFoundError('user not found');
      const { companyName, ...user } = userWithCompany;
      sw.mark('branchA');
      return { user, companyName: companyName ?? null };
    })();

    const branchB = (async () => {
      const task = await this.#userTaskLookupRepository.getTaskById(taskId);
      if (!task) throw new NotFoundError('task not found');
      sw.mark('branchB');
      return task;
    })();

    const branchC = (async () => {
      const result = await this.#feedbackRepository.getHistoryForUserTask(userId, taskId, { programId });
      sw.mark('branchC');
      return result;
    })();

    const [{ user, companyName }, task, { updateCount, previous }] = await Promise.all([branchA, branchB, branchC]);
    sw.mark('dbPhase');

    const habitUpdate = new HabitUpdate({
      name: user.name,
      userId: String(userId),
      empId: String(userId),
      programName: companyName || 'Aspire',
      taskName: task.taskName,
      taskDescription: task.taskDescription,
      textUpdate: textUpdate ?? '',
    });

    const createdAt = new Date().toISOString();

    // GEN 1 — blocking, this is what the caller waits for.
    const gen1 = await this.#pipeline.processInteractiveFeedback(habitUpdate, { previous });
    sw.mark('gen1Pipeline');

    // A feedbackId for THIS response is generated here purely so aspire can
    // correlate the eventual Gen 2 callback with the Gen 1 response that
    // triggered it — signal_backend does not persist anything keyed by it.
    const feedbackId = `${userId}:${taskId}:${updateCount}:${Date.now()}`;

    return {
      feedbackId, userId, taskId, programId, updateCount, gen1, habitUpdate, createdAt,
      // branchA/B/C run concurrently — their true individual durations are in
      // `branches` (elapsed-since-start each). `phases` gives the sequential
      // view (dbPhase = slowest of A/B/C, gen1Pipeline = the AI call + scoring,
      // total = whole processSignal call) which is what a Server-Timing header
      // or a "where did the 6s go" log line actually wants.
      timings: { branches: sw.toAbsolute(), phases: sw.toJSON() },
    };
  }

  /**
   * GENERATION 2 — fire-and-forget from the route's perspective (the route
   * wraps this in Vercel's waitUntil() so the invocation stays alive until
   * it resolves — see routes/signal.js). NEVER throws — wrapped in
   * try/catch, exactly like the previous file-based version was.
   *
   * On completion, delivers the result to aspire via the callback — the
   * ONLY delivery path (no pull/GET fallback, see services/aspireCallback.js).
   *
   * @param {object} gen1Outcome - return value of processSignal()
   */
  async runBackgroundRecommendation({ feedbackId, habitUpdate, gen1 }) {
    let recommendation;
    let failed;
    try {
      const result = await this.#pipeline.processInteractiveRecommendation(habitUpdate, gen1);
      recommendation = result.recommendation;
      failed = result.failed;
    } catch (error) {
      this.#logger.error('Background recommendation job crashed', error, { feedbackId });
      recommendation = 'Recommendation could not be generated - please try again later.';
      failed = true;
    }

    const payload = failed
      ? { feedbackId, status: 'failed' }
      : { feedbackId, recommendation, status: 'ready' };

    await this.#deliverCallback(payload, {
      callbackUrl: this.#callbackUrl,
      apiKey: this.#callbackApiKey,
      logger: this.#logger,
    });
  }
}

module.exports = { SignalProcessor, NotFoundError };
