// backend/pipeline/AIProcessingPipeline.js

'use strict';

const { EvaluationResult }       = require('../domain/entities/EvaluationResult');
const { RepetitionResult }       = require('../domain/valueObjects/RepetitionResult');
const { RecommendationFallback } = require('../domain/constants/Labels');
const { textHash } = require('../services/textHash');
const { classifyFailure } = require('../services/failureReason');
const {
  deterministicScoringEnabled, repeatCapMode, repeatCapMaxScore,
} = require('../config/featureFlags');

/**
 * AIProcessingPipeline — V3 stage order (feedback FIRST, recommendation SECOND):
 *
 *  1. ValidationStage               — empty update? short-circuit
 *  2. RepetitionStage               — repeat detection (history seeded from memory)
 *  3. AIEvaluationStage             — GENERATION 1 (single function/call):
 *                                     framework evaluation (UVS + EQS) + FEEDBACK
 *  4. FeedbackStage                 — validate + set context.feedback
 *  5. ScoringStage                  — typed value objects (UVS/EQS/FinalScore)
 *  6. RecommendationGenerationStage — GENERATION 2: recommendation derived from
 *                                     task + response + framework scores + feedback
 *                                     (+ previous advice from memory)
 *  7. RecommendationStage           — validate + enforce short length
 *
 * MEMORY (optional — null when disabled):
 *  - createHistory() seeds repetition history from past uploads
 *  - processRow() reads prior advice, records the row after processing
 *  - finalizeBatch() flushes memory to disk
 */
class AIProcessingPipeline {
  #validationStage;
  #repetitionStage;
  #aiEvaluationStage;
  #feedbackStage;
  #scoringStage;
  #recommendationGenerationStage;
  #recommendationStage;
  #repetitionAnalyzer;
  #habitScorer;
  #memoryStore;
  #logger;

  constructor({
    validationStage,
    repetitionStage,
    aiEvaluationStage,
    feedbackStage,
    scoringStage,
    recommendationGenerationStage,
    recommendationStage,
    repetitionAnalyzer,
    habitScorer,
    memoryStore = null,
    logger,
  }) {
    this.#validationStage               = validationStage;
    this.#repetitionStage               = repetitionStage;
    this.#aiEvaluationStage             = aiEvaluationStage;
    this.#feedbackStage                 = feedbackStage;
    this.#scoringStage                  = scoringStage;
    this.#recommendationGenerationStage = recommendationGenerationStage;
    this.#recommendationStage           = recommendationStage;
    this.#repetitionAnalyzer            = repetitionAnalyzer;
    this.#habitScorer                   = habitScorer;
    this.#memoryStore                   = memoryStore;
    this.#logger                        = logger;
  }

  async processRow(habitUpdate, sharedHistory) {
    this.#logger.info('Processing row', {
      user: habitUpdate.toUserKey(),
      task: habitUpdate.taskName,
    });

    const context = {
      history: sharedHistory,
      shortCircuit: false,
      result: null,
      repetitionResult: null,
      // Generation 1 — framework evaluation + feedback
      rawEvaluation: null,
      evaluationFailed: false,
      evaluationError: null,
      feedback: null,
      // Scoring
      uvScore: null,
      eqScore: null,
      finalScore: null,
      // Memory context (previous advice for this user+task)
      priorAdvice: this.#memoryStore?.getPriorContext(habitUpdate) ?? null,
      // Generation 2 — recommendation
      rawRecommendation: null,
      recommendationFailed: false,
      recommendationError: null,
      recommendation: null,
    };

    await this.#validationStage.process(habitUpdate, context);
    if (context.shortCircuit) return context.result;

    await this.#repetitionStage.process(habitUpdate, context);

    // GENERATION 1 — evaluate against framework + produce feedback (one call)
    await this.#aiEvaluationStage.process(habitUpdate, context);
    await this.#feedbackStage.process(habitUpdate, context);

    // Scoring — typed value objects from the framework evaluation
    await this.#scoringStage.process(habitUpdate, context);

    // GENERATION 2 — recommendation from task + response + scores + feedback
    await this.#recommendationGenerationStage.process(habitUpdate, context);
    await this.#recommendationStage.process(habitUpdate, context);

    const result = this.#assembleResult(habitUpdate, context);
    this.#recordMemory(habitUpdate, result);
    return result;
  }

  /**
   * INTERACTIVE PATH — Generation 1 only (participant "Add Act" flow).
   *
   * Runs Validation → Repetition → AIEvaluation (framework + feedback,
   * WITH previous-submission context for the reflection loop) → Feedback →
   * Scoring, and returns a flat result the /api/act route can persist and
   * send back within seconds. Does NOT run the recommendation — that is
   * generated in the background via processInteractiveRecommendation().
   *
   * NEVER THROWS — on any unexpected failure returns a safe fallback,
   * exactly like the batch path.
   *
   * @param {HabitUpdate} habitUpdate
   * @param {object}  [opts]
   * @param {object}  [opts.previous] - previous submission row
   *                  ({ textUpdate, feedback, taskName, ... }) or null
   * @param {object}  [opts.domainContext] - DOMAIN CONTEXT data for the prompt
   *                  (flag-guarded upstream; null = prompt unchanged)
   * @param {number}  [opts.updateCount]   - 1-based update number for this user+task
   * @param {Set<string>} [opts.priorTextHashes] - textHash of this user's previous
   *                  ok updates for the same program+task (exact-repeat detection;
   *                  only passed when DETERMINISTIC_SCORING_ENABLED)
   * @returns {Promise<object>} flat Gen 1 result + the pipeline context
   *                            (needed later by the recommendation job)
   */
  async processInteractiveFeedback(habitUpdate, {
    previous = null, domainContext = null, updateCount = null, priorTextHashes = null, coachingNote = null,
  } = {}) {
    const startedAt = Date.now();
    const hash = textHash(habitUpdate.textUpdate);
    const context = {
      domainContext,
      updateCount,
      textHash: hash,
      // RateLimiter.wait() exists to pace back-to-back calls inside a single
      // process's batch loop (processBatch/processRow) — it's a fixed sleep,
      // not a real cross-request limiter (see RateLimiter.js), so it does
      // nothing to protect against concurrent interactive requests anyway.
      // On the interactive path there's exactly one AI call per request, on
      // aspire_backend's synchronous request path, so the sleep is pure
      // added latency for no benefit. Skipped here; batch contexts (built in
      // processRow(), no skipRateLimit set) are completely unaffected.
      skipRateLimit: true,
      history: this.createHistory(),
      shortCircuit: false,
      result: null,
      repetitionResult: null,
      previousContext: {
        previousUpdate:          previous?.textUpdate       ?? '',
        previousFeedback:        previous?.feedback         ?? '',
        previousTaskName:        previous?.taskName         ?? '',
        previousTaskDescription: previous?.taskDescription  ?? '',
        domainContext,
        ...(coachingNote ? { coachingNote } : {}),
      },
      rawEvaluation: null,
      evaluationFailed: false,
      evaluationError: null,
      feedback: null,
      uvScore: null,
      eqScore: null,
      finalScore: null,
      priorAdvice: this.#memoryStore?.getPriorContext(habitUpdate) ?? null,
      rawRecommendation: null,
      recommendationFailed: false,
      recommendationError: null,
      recommendation: null,
    };

    try {
      await this.#validationStage.process(habitUpdate, context);

      if (context.shortCircuit) {
        // Empty update — result is the NO_UPDATE null object
        const r = context.result;
        return {
          shortCircuit: true,
          evaluationFailed: false,
          uvs: r.uvScore.value,
          eqs: r.eqScore.value,
          score: r.finalScore.value,
          validityLabel: r.validityLabel,
          qualityLabel: r.qualityLabel,
          feedback: r.feedback,
          reflectedPrevFeedback: 'na',
          rawEvaluation: null,
          textHash: hash,
          repetitionFlag: 'NONE',
          failureReason: null,
          latencyMs: Date.now() - startedAt,
          context,
        };
      }

      await this.#repetitionStage.process(habitUpdate, context);
      await this.#aiEvaluationStage.process(habitUpdate, context);   // Gen 1 (+ reflection)
      await this.#feedbackStage.process(habitUpdate, context);
      await this.#scoringStage.process(habitUpdate, context);

      const hasPrev = Boolean(
        context.previousContext.previousFeedback || context.previousContext.previousUpdate
      );

      // F5 exact-repeat rule (DETERMINISTIC_SCORING_ENABLED only): the same normalised
      // text as a previous ok update of this user+task. REPEAT_CAP_MODE=off (default)
      // only records it; 'cap' marks the repetition flag REPEAT and caps the score.
      let score = context.finalScore?.value ?? 0;
      let qualityLabel = context.finalScore?.qualityLabel
        ?? context.eqScore?.qualityLabel
        ?? 'Mechanical';
      let repetitionFlag = context.repetitionResult?.flag ?? 'NONE';
      const exactRepeat = Boolean(
        !context.evaluationFailed && deterministicScoringEnabled()
        && priorTextHashes && priorTextHashes.has(hash)
      );
      context.exactRepeat = exactRepeat;
      if (exactRepeat) {
        this.#logger.info('Exact repeat of a previous update detected', {
          user: habitUpdate.toUserKey(), mode: repeatCapMode(),
        });
        if (repeatCapMode() === 'cap') {
          repetitionFlag = 'REPEAT';
          context.repeatFlagOverride = 'REPEAT';
          const cap = repeatCapMaxScore();
          if (score > cap) {
            score = cap;
            if (qualityLabel === 'High-Quality Execution') qualityLabel = 'Basic Execution';
          }
        }
      }

      return {
        shortCircuit: false,
        evaluationFailed: context.evaluationFailed,
        uvs:   context.uvScore?.value ?? 0,
        eqs:   context.eqScore?.value ?? 0,
        score,
        validityLabel: context.uvScore?.validityLabel ?? 'SUSPECT',
        qualityLabel,
        textHash: hash,
        repetitionFlag,
        exactRepeat,
        failureReason: context.evaluationFailed ? classifyFailure(context.evaluationError) : null,
        latencyMs: Date.now() - startedAt,
        feedback: context.feedback ?? '',
        reflectedPrevFeedback: hasPrev
          ? (context.rawEvaluation?.reflectedPreviousFeedback ?? 'na')
          : 'na',
        rawEvaluation: context.rawEvaluation,
        context,
      };
    } catch (error) {
      this.#logger.error('processInteractiveFeedback failed unexpectedly', error, {
        user: habitUpdate.toUserKey(),
      });
      const { FeedbackFallback } = require('../domain/constants/Labels');
      return {
        shortCircuit: false,
        evaluationFailed: true,
        uvs: 0, eqs: 0, score: 0,
        validityLabel: 'SUSPECT',
        qualityLabel: 'Mechanical',
        feedback: FeedbackFallback.EVAL_FAILED,
        reflectedPrevFeedback: 'na',
        rawEvaluation: null,
        textHash: hash,
        repetitionFlag: 'NONE',
        failureReason: 'pipeline_error',
        latencyMs: Date.now() - startedAt,
        context,
      };
    }
  }

  /**
   * INTERACTIVE PATH — Generation 2 in the background.
   *
   * Reuses the SAME context produced by processInteractiveFeedback (framework
   * scores + feedback + prior advice), runs the recommendation stages, records
   * the loop into user memory, and returns:
   *   { recommendation, failed, failureReason, attempts, latencyMs, recFocus }
   *
   * REDESIGN: `failed` is true for EVERY case that has no real recommendation
   * (empty update, failed evaluation, provider error, invalid/empty/fallback
   * output). In those cases `recommendation` is '' — a fallback string is never
   * returned as a result.
   *
   * NEVER THROWS.
   *
   * @param {HabitUpdate} habitUpdate
   * @param {object}      gen1Result - return value of processInteractiveFeedback
   * @param {object}      [extra]    - { coachingInput } history + stored state for Gen 2
   * @returns {Promise<{ recommendation: string, failed: boolean, failureReason: string|null,
   *                     attempts: number, latencyMs: number, recFocus: string|null }>}
   */
  async processInteractiveRecommendation(habitUpdate, gen1Result, extra = {}) {
    const failedResult = (failureReason, context = null) => ({
      recommendation: '',
      failed: true,
      failureReason,
      attempts: context?.recAttempts ?? 0,
      latencyMs: context?.recLatencyMs ?? 0,
      recFocus: context?.recFocus ?? null,
    });

    try {
      const context = gen1Result.context;

      if (gen1Result.shortCircuit) {
        return failedResult('no_update');
      }
      if (gen1Result.evaluationFailed) {
        return failedResult('evaluation_failed');
      }

      if (extra.coachingInput !== undefined) context.coachingInput = extra.coachingInput;

      await this.#recommendationGenerationStage.process(habitUpdate, context);
      await this.#recommendationStage.process(habitUpdate, context);

      if (context.recommendationFailed) {
        return failedResult(classifyFailure(context.recommendationError), context);
      }

      // 'none' is a real outcome: there is nothing worth saying about this update.
      if (context.noCard) {
        return {
          recommendation: '', noCard: true, failed: false, failureReason: null,
          attempts: context.recAttempts ?? 1, latencyMs: context.recLatencyMs ?? 0,
          recFocus: context.recFocus ?? null, coaching: context.coachingResult,
        };
      }

      const recommendation = context.recommendation ?? '';
      if (!recommendation || Object.values(RecommendationFallback).includes(recommendation)) {
        return failedResult('invalid_output', context);
      }

      // Persist the loop's memory exactly like the batch path
      if (this.#memoryStore) {
        this.#memoryStore.record(habitUpdate, { recommendation });
        await this.#memoryStore.flush();
      }

      return {
        recommendation,
        failed: false,
        failureReason: null,
        attempts: context.recAttempts ?? 1,
        latencyMs: context.recLatencyMs ?? 0,
        recFocus: context.recFocus ?? null,
        coaching: context.coachingResult ?? null,
      };
    } catch (error) {
      this.#logger.error('processInteractiveRecommendation failed unexpectedly', error, {
        user: habitUpdate.toUserKey(),
      });
      return failedResult('job_crashed');
    }
  }

  /**
   * Creates the repetition history for a batch. When memory is enabled,
   * the history is pre-seeded with updates remembered from previous
   * uploads so cross-batch copy-paste is detected.
   */
  createHistory() {
    const history = this.#repetitionAnalyzer.createHistory();
    this.#memoryStore?.seedHistory(this.#repetitionAnalyzer, history);
    return history;
  }

  async processBatch(habitUpdates) {
    if (!habitUpdates || habitUpdates.length === 0) {
      this.#logger.warn('processBatch() called with empty input');
      return [];
    }

    this.#logger.info('Starting batch', { totalRows: habitUpdates.length });
    const sharedHistory = this.createHistory();
    const results = [];

    for (let i = 0; i < habitUpdates.length; i++) {
      const habitUpdate = habitUpdates[i];
      this.#logger.debug('Processing row ' + (i + 1) + '/' + habitUpdates.length, {
        user: habitUpdate.toUserKey(),
        row: i + 1,
      });

      try {
        const result = await this.processRow(habitUpdate, sharedHistory);
        results.push(result);
      } catch (error) {
        this.#logger.error(
          'Row ' + (i + 1) + ' failed unexpectedly - using forFailedEvaluation()',
          error,
          { user: habitUpdate.toUserKey(), row: i + 1 }
        );

        const fallbackResult = EvaluationResult.forFailedEvaluation(
          habitUpdate,
          RepetitionResult.empty(),
          error.message
        );
        results.push(fallbackResult);
      }
    }

    this.#logger.info('Batch complete', {
      totalRows: habitUpdates.length,
      processedRows: results.length,
    });

    return results;
  }

  /**
   * Computes per-user average scores across all results, and flushes
   * user memory to disk (fire-and-forget — writes are chained inside
   * the store and never throw).
   *
   * @param {EvaluationResult[]} results
   * @returns {Map<string, number>} userKey to average final score (2dp)
   */
  finalizeBatch(results) {
    this.#memoryStore?.flush();
    return this.#habitScorer.computeUserAverages(results);
  }

  // ── Private helpers ─────────────────────────────────────────────────────────

  /**
   * Records the processed row into user memory. Fallback recommendations
   * are never stored as "advice given".
   */
  #recordMemory(habitUpdate, result) {
    if (!this.#memoryStore) return;

    const rec = result?.recommendation ?? '';
    const isFallback = Object.values(RecommendationFallback).includes(rec);

    this.#memoryStore.record(habitUpdate, {
      recommendation: isFallback ? '' : rec,
    });
  }

  #assembleResult(habitUpdate, context) {
    if (context.evaluationFailed) {
      return EvaluationResult.forFailedEvaluation(
        habitUpdate,
        context.repetitionResult ?? RepetitionResult.empty(),
        context.evaluationError ?? ''
      );
    }

    return new EvaluationResult({
      habitUpdate,
      uvScore:          context.uvScore,
      eqScore:          context.eqScore,
      finalScore:       context.finalScore,
      repetitionResult: context.repetitionResult ?? RepetitionResult.empty(),
      recommendation:   context.recommendation ?? '',
      feedback:         context.feedback ?? '',
      avgScore:         0,
    });
  }
}

module.exports = { AIProcessingPipeline };
