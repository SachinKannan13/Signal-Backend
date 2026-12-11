// signal_backend/services/SignalProcessor.js

'use strict';

// The ONE piece of new business logic in this service: it orchestrates the
// concurrent lookups (Branch A/B/C), builds the HabitUpdate domain entity,
// and calls the pipeline. Everything it calls into (pipeline, providers,
// scoring, feedback/recommendation engines) is required unmodified from
// engine/ via the factory — see factory/SignalBackendFactory.js.
//
// signal_backend never writes to a database and never creates a table — it
// reads (via feedbackRepository / userTaskLookupRepository / aiContextRepository,
// all read-only) and computes. Every write (the feedback row, the recommendation
// row) is done by aspire_backend. Gen 2's whole job is: compute the recommendation,
// then deliver it via the callback in services/aspireCallback.js — there is
// no local "pending" row to track that, the callback attempt itself is the
// only state.
const { HabitUpdate } = require('../engine/domain/entities/HabitUpdate');
const { Stopwatch } = require('../engine/infrastructure/Stopwatch');
const {
  domainContextEnabled, aiContextEnabled, trajectoryEnabled, deterministicScoringEnabled,
  CONTEXT_LOOKUP_TIMEOUT_MS,
} = require('../engine/config/featureFlags');
const coaching = require('../engine/services/coaching');
const { normaliseDesignation } = require('../engine/providers/shared/domainContext');
const { deliverRecommendationCallback } = require('./aspireCallback');
const { buildCallbackPayload } = require('./details');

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
  #aiContextRepository;
  #logger;
  #callbackUrl;
  #callbackApiKey;
  #deliverCallback;

  constructor({
    pipeline,
    userTaskLookupRepository,
    feedbackRepository,
    aiContextRepository = null,
    logger,
    callbackUrl,
    callbackApiKey,
    deliverCallback = deliverRecommendationCallback,
  }) {
    this.#pipeline = pipeline;
    this.#userTaskLookupRepository = userTaskLookupRepository;
    this.#feedbackRepository = feedbackRepository;
    this.#aiContextRepository = aiContextRepository;
    this.#logger = logger;
    this.#callbackUrl = callbackUrl;
    this.#callbackApiKey = callbackApiKey;
    this.#deliverCallback = deliverCallback;
  }

  /**
   * Optional enrichment: never throws, never waits longer than the soft budget.
   * A slow or failing lookup just means "no extra context" (prompt unchanged).
   */
  async #soft(promise, label, fallback = null) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve(promise),
        new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), CONTEXT_LOOKUP_TIMEOUT_MS); }),
      ]);
    } catch (error) {
      this.#logger.warn(`Optional context lookup failed (${label}) — continuing without it`, { error: error.message });
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * F1 / P2 / P3: builds the DOMAIN CONTEXT object for the prompts, or null when the
   * flag is off or nothing useful is known (=> prompts stay byte-identical to before).
   */
  async #buildDomainContext({ task, user, programId, updateCount, userId }) {
    if (!domainContextEnabled()) return null;

    const effectiveProgramId = task.programId ?? programId ?? null;
    const base = {
      programName: task.programName ?? null,
      programDescription: task.programDescription ?? null,
      designation: normaliseDesignation(user.designation),
    };

    let aiContext = null;
    if (aiContextEnabled() && this.#aiContextRepository) {
      aiContext = await this.#soft(
        this.#aiContextRepository.getAiContext({ programId: effectiveProgramId, customerId: user.customerId ?? null }),
        'aicontexts'
      );
    }

    // goodExample is only worth the prompt space for a first update on this task, or
    // when the participant is struggling with it (needs the coaching profile).
    let includeExample = Number(updateCount) === 1;
    if (aiContext?.goodExample && !includeExample && trajectoryEnabled() && this.#aiContextRepository) {
      const profile = await this.#soft(
        this.#aiContextRepository.getCoachingProfile(userId, effectiveProgramId), 'coaching profile'
      );
      includeExample = SignalProcessor.isStruggling(profile);
    }

    const hasAnything = base.programName || base.programDescription || base.designation || aiContext;
    return hasAnything ? { ...base, aiContext, includeExample } : null;
  }

  /** A participant is "struggling" with a task when their recent average is low or falling. */
  static isStruggling(profile) {
    if (!profile) return false;
    const avg = profile.avgScoreRecent;
    const trend = profile.scoreTrend;
    return (avg !== null && avg !== undefined && avg < 5) || (trend !== null && trend !== undefined && trend <= -1);
  }

  /**
   * What Gen 2 needs besides the update itself: recent updates and cards for this ACT, the stored
   * ACT state, and (for a new ACT) the employee's level elsewhere. Background job only, so it adds
   * nothing to Gen 1 latency. Every part is tolerant: missing => omitted.
   */
  async #loadCoaching({ userId, taskId, programId, task, beforeUpdateCount = null }) {
    const repo = this.#aiContextRepository;
    const [history, stored] = await Promise.all([
      trajectoryEnabled()
        ? this.#soft(this.#feedbackRepository.getCoachingHistory(userId, { taskId, beforeUpdateCount }), 'coaching history', [])
        : [],
      repo ? this.#soft(repo.getActState(userId, programId, coaching.actKey(task.taskName, task.taskDescription)), 'act state') : null,
    ]);
    const otherLevel = !stored && repo ? await this.#soft(repo.getLatestLevel(userId), 'latest level') : null;
    return { history: history ?? [], stored: stored ?? null, otherLevel };
  }

  /**
   * GENERATION 1 — synchronous path. Resolves Branches A/B/C concurrently,
   * runs the interactive evaluation pipeline, and returns everything the
   * route needs to respond. Nothing is persisted here — aspire_backend
   * writes the feedback row (to taskUpdateFeedbacks) right after this
   * response comes back, which is what the NEXT signal for this user+task
   * will read as history.
   *
   * @param {{ userId: number, taskId: number, textUpdate: string,
   *           programId?: number|string, taskUploadId?: number|string|null }} input
   * @returns {Promise<object>} everything the route needs to respond AND to
   *   later kick off the background recommendation job.
   * @throws {NotFoundError} when the user or task doesn't exist
   * @throws {ValidationError} when the resolved HabitUpdate fails validation
   */
  async processSignal({ userId, taskId, textUpdate, programId = null, taskUploadId = null }) {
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

    // History is keyed by program + task NAME (resolved in SQL from taskId) and counts
    // status='ok' rows only — see FeedbackRepository#getHistoryForUserTask.
    const branchC = (async () => {
      const result = await this.#feedbackRepository.getHistoryForUserTask(userId, taskId, { programId });
      sw.mark('branchC');
      return result;
    })();

    // F5 exact-repeat check needs this user's earlier texts; only fetched behind the flag.
    const branchD = deterministicScoringEnabled()
      ? this.#soft(this.#feedbackRepository.getPriorTextHashes(userId, { taskId }), 'prior text hashes', null)
      : Promise.resolve(null);

    const [{ user, companyName }, task, { updateCount, previous }, priorTextHashes] =
      await Promise.all([branchA, branchB, branchC, branchD]);
    sw.mark('dbPhase');

    // Gen 1 only needs the wording level and what the employee already said they cannot get.
    const [domainContext, actState] = await Promise.all([
      this.#buildDomainContext({ task, user, programId, updateCount, userId }),
      this.#aiContextRepository
        ? this.#soft(this.#aiContextRepository.getActState(
          userId, task.programId ?? programId ?? null, coaching.actKey(task.taskName, task.taskDescription)), 'act state')
        : null,
    ]);
    sw.mark('contextPhase');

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
    const gen1 = await this.#pipeline.processInteractiveFeedback(habitUpdate, {
      previous, domainContext, updateCount, priorTextHashes,
      // `turn` rotates what the note focuses on; a first update has nothing to vary from.
      coachingNote: previous || actState
        ? { level: 'normal', ...(actState ? coaching.feedbackNote(actState) : null), turn: updateCount }
        : null,
    });
    sw.mark('gen1Pipeline');

    // A feedbackId for THIS response is generated here purely so aspire can
    // correlate the eventual Gen 2 callback with the Gen 1 response that
    // triggered it — signal_backend does not persist anything keyed by it.
    const feedbackId = `${userId}:${taskId}:${updateCount}:${Date.now()}`;

    return {
      feedbackId, userId, taskId, programId, taskUploadId, updateCount, gen1, habitUpdate, createdAt,
      taskProgramId: task.programId ?? null,
      task: { taskName: task.taskName, taskDescription: task.taskDescription },
      // branchA/B/C run concurrently — their true individual durations are in
      // `branches` (elapsed-since-start each). `phases` gives the sequential
      // view (dbPhase = slowest of A/B/C, gen1Pipeline = the AI call + scoring,
      // total = whole processSignal call) which is what a Server-Timing header
      // or a "where did the 6s go" log line actually wants.
      timings: { branches: sw.toAbsolute(), phases: sw.toJSON() },
    };
  }

  /**
   * GENERATION 2 — fire-and-forget from the route's perspective. NEVER throws —
   * wrapped in try/catch, exactly like the previous file-based version was.
   *
   * On completion, delivers the result to aspire via the callback — the
   * ONLY delivery path (no pull/GET fallback, see services/aspireCallback.js).
   *
   * An invalid / empty / fallback recommendation is delivered as status 'failed'
   * with NO text (aspire contract, services/aiFeedback/ARCHITECTURE.md) — never as 'ready'.
   *
   * @param {object} gen1Outcome - return value of processSignal()
   */
  async runBackgroundRecommendation({ feedbackId, taskUploadId = null, userId, taskId, taskProgramId = null, programId = null, updateCount = null, habitUpdate, gen1, task = null }) {
    let result;
    try {
      const act = task ?? { taskName: habitUpdate.taskName, taskDescription: habitUpdate.taskDescription };
      const coachingInput = await this.#loadCoaching({
        userId, taskId, programId: taskProgramId ?? programId, task: act,
      });
      if (gen1.context) gen1.context.updateCount = updateCount;
      result = await this.#pipeline.processInteractiveRecommendation(habitUpdate, gen1, { coachingInput });
      result.act = { key: coaching.actKey(act.taskName, act.taskDescription), taskName: act.taskName, programId: taskProgramId ?? programId };
    } catch (error) {
      this.#logger.error('Background recommendation job crashed', error, { feedbackId });
      result = { recommendation: '', failed: true, failureReason: 'job_crashed', attempts: 0, latencyMs: 0, recFocus: null };
    }

    await this.#deliver({ feedbackId, taskUploadId, result });
  }

  async #deliver({ feedbackId, taskUploadId, result }) {
    const payload = buildCallbackPayload({ feedbackId, taskUploadId, result });
    if (payload.status === 'failed') {
      this.#logger.warn('Recommendation failed — sending status failed (no text)', {
        feedbackId, taskUploadId, failureReason: payload.failureReason,
      });
    }
    return this.#deliverCallback(payload, {
      callbackUrl: this.#callbackUrl,
      apiKey: this.#callbackApiKey,
      logger: this.#logger,
    });
  }

  // ── P4: regenerate ────────────────────────────────────────────────────────

  /**
   * Resolves everything the regenerate job needs from the DB (read-only) or throws
   * NotFoundError. Cheap enough to run synchronously before answering 202, so an
   * unknown upload/feedback gets a real 404.
   *
   * @param {{ taskUploadId: number|string }} input
   * @returns {Promise<object>} a prepared job for runRegeneration()
   */
  async prepareRegeneration({ taskUploadId }) {
    const upload = await this.#userTaskLookupRepository.getUploadForRegeneration(taskUploadId);
    if (!upload) throw new NotFoundError('taskUpload / feedback row not found');
    if (upload.text === null || upload.text === undefined) throw new NotFoundError('taskUpload text not found');

    const [userWithCompany, task] = await Promise.all([
      this.#userTaskLookupRepository.getUserWithCompany(upload.userId),
      this.#userTaskLookupRepository.getTaskById(upload.taskId),
    ]);
    if (!userWithCompany) throw new NotFoundError('user not found');
    if (!task) throw new NotFoundError('task not found');

    return { taskUploadId, upload, user: userWithCompany, task };
  }

  /**
   * Re-runs Gen 2 ONLY for an existing update and delivers the normal callback with
   * taskUploadId. Idempotent: running it twice just delivers the callback twice
   * (Aspire only fills a recommendation that is still missing/failed).
   * NEVER throws.
   */
  async runRegeneration({ taskUploadId, upload, user, task }) {
    const { companyName, ...userRow } = user;
    // feedbackId = what Aspire stored as signalFeedbackId when the update was first processed;
    // the callback also carries taskUploadId so Aspire can match either way.
    const feedbackId = upload.signalFeedbackId || `regen:${taskUploadId}`;
    let result;
    try {
      const habitUpdate = new HabitUpdate({
        name: userRow.name,
        userId: String(upload.userId),
        empId: String(upload.userId),
        programName: companyName || 'Aspire',
        taskName: task.taskName,
        taskDescription: task.taskDescription,
        textUpdate: upload.text ?? '',
      });

      const meta = this.#aiContextRepository
        ? await this.#soft(this.#aiContextRepository.getAiMeta(taskUploadId), 'taskupdateaimetas')
        : null;
      const gen1 = SignalProcessor.buildSyntheticGen1(upload, meta);

      const updateCount = Number(upload.updateCount) || null;
      const domainContext = await this.#buildDomainContext({
        task, user: userRow, programId: upload.programId ?? null, updateCount, userId: upload.userId,
      });
      gen1.context.domainContext = domainContext;
      gen1.context.updateCount = updateCount;
      gen1.context.textHash = meta?.textHash ?? null;

      const coachingInput = await this.#loadCoaching({
        userId: upload.userId, taskId: upload.taskId, task,
        programId: task.programId ?? upload.programId ?? null,
        beforeUpdateCount: updateCount,      // only history BEFORE this update
      });
      result = await this.#pipeline.processInteractiveRecommendation(habitUpdate, gen1, { coachingInput });
      result.act = { key: coaching.actKey(task.taskName, task.taskDescription), taskName: task.taskName, programId: task.programId ?? upload.programId ?? null };
    } catch (error) {
      this.#logger.error('Regeneration job crashed', error, { taskUploadId });
      result = { recommendation: '', failed: true, failureReason: 'job_crashed', attempts: 0, latencyMs: 0, recFocus: null };
    }
    return this.#deliver({ feedbackId, taskUploadId, result });
  }

  /**
   * Rebuilds the pipeline context Gen 2 reads, from the stored feedback row (+ the
   * taskupdateaimetas row when Aspire has one). Without a meta row the pillars/flags
   * are approximated from the stored UVS/EQS (documented in README).
   */
  static buildSyntheticGen1(upload, meta) {
    const uvs = Number(upload.uvs) || 0;
    const eqs = Number(upload.eqs) || 0;
    const evaluationFailed = String(upload.feedbackStatus ?? '').toLowerCase() !== 'ok';
    const num = (v, d) => (v === null || v === undefined ? d : Number(v));

    const raw = meta
      ? {
          relevance: num(meta.relevance, 0), specificity: num(meta.specificity, 0),
          authenticity: num(meta.authenticity, 0), structure: num(meta.structure, 0),
          action: num(meta.actionFlag, 0), process: num(meta.processFlag, 0), outcome: num(meta.outcomeFlag, 0),
        }
      : {
          relevance: uvs / 4, specificity: uvs / 4, authenticity: uvs / 4, structure: uvs / 4,
          action: eqs >= 1 ? 1 : 0, process: eqs >= 2 ? 1 : 0, outcome: eqs >= 3 ? 1 : 0,
        };

    return {
      shortCircuit: false,
      evaluationFailed,
      uvs,
      eqs,
      score: Number(upload.score) || 0,
      validityLabel: upload.validityLabel ?? '',
      feedback: upload.feedback ?? '',
      reflectedPrevFeedback: upload.reflectedPrevFeedback ?? 'na',
      rawEvaluation: raw,
      context: {
        evaluationFailed,
        rawEvaluation: raw,
        uvScore: { value: uvs, validityLabel: upload.validityLabel ?? '' },
        finalScore: { value: Number(upload.score) || 0 },
        eqScore: { value: eqs },
        feedback: upload.feedback ?? '',
        repetitionResult: { flag: meta?.repetitionFlag ?? 'NONE' },
        priorAdvice: null,
        skipRateLimit: true,
        recommendationFailed: false,
        recommendationError: null,
      },
    };
  }
}

module.exports = { SignalProcessor, NotFoundError };
