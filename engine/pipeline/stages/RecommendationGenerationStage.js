// backend/pipeline/stages/RecommendationGenerationStage.js

'use strict';

const { BaseStage } = require('./BaseStage');
const { RecommendationEngine } = require('../../services/RecommendationEngine');
const { computeRecFocus } = require('../../services/recFocus');
const { trajectoryEnabled } = require('../../config/featureFlags');

/**
 * RecommendationGenerationStage — SECOND generation: calls the AI
 * recommendation provider with everything produced so far.
 *
 * V3 RESTRUCTURE — the recommendation is derived from all four of:
 *  1. The TASK (name + description)         — habitUpdate
 *  2. The RESPONSE (update text)            — habitUpdate
 *  3. The FRAMEWORK EVALUATION              — context.rawEvaluation / uvScore / eqScore
 *  4. The generated FEEDBACK                — context.feedback
 * Plus memory: the previous recommendation given (context.priorAdvice).
 *
 * REDESIGN (P1): when the model answers but the text is invalid (empty, leaked
 * JSON, a fallback string, too short) the stage makes ONE extra attempt. If that
 * is invalid too, the result is FAILED (context.recommendationFailed = true,
 * recommendationError = 'invalid_output') — a fallback string is never a result.
 * Bookkeeping for the callback: context.recAttempts, context.recLatencyMs,
 * context.recFocus.
 *
 * CRITICAL RULE — NEVER THROWS (mirrors AIEvaluationStage exactly):
 *  Absorbs ALL failures after retries. Sets context.recommendationFailed
 *  instead of throwing. One bad call never crashes the batch.
 *  RecommendationStage reads the flag and applies the fallback.
 *
 * CONTEXT CONTRACT:
 *  Reads:  context.evaluationFailed, context.rawEvaluation, context.uvScore,
 *          context.eqScore, context.feedback, context.repetitionResult,
 *          context.priorAdvice, context.domainContext, context.trajectory,
 *          context.updateCount
 *  Writes: context.rawRecommendation    (on success)
 *          context.recommendationFailed (on failure or skipped)
 *          context.recommendationError  (on failure)
 *          context.recAttempts / recLatencyMs / recFocus
 *
 * LAYER: Pipeline/Stages
 */
class RecommendationGenerationStage extends BaseStage {
  #recommendationGenerator;
  #retryHandler;
  #rateLimiter;

  /**
   * @param {IRecommendationGenerator} recommendationGenerator - Injected provider
   * @param {RetryHandler}             retryHandler            - Injected retry handler
   * @param {RateLimiter}              rateLimiter             - Injected rate limiter
   * @param {Logger}                   logger                  - Injected logger
   */
  constructor(recommendationGenerator, retryHandler, rateLimiter, logger) {
    super('RecommendationGenerationStage', logger);
    this.#recommendationGenerator = recommendationGenerator;
    this.#retryHandler            = retryHandler;
    this.#rateLimiter             = rateLimiter;
  }

  /**
   * @param {HabitUpdate} habitUpdate
   * @param {object}      context
   * @returns {Promise<object>} context — NEVER throws, sets failed flag on error
   */
  async doProcess(habitUpdate, context) {
    context.recAttempts  = 0;
    context.recLatencyMs = 0;

    // No evaluation → nothing to base a recommendation on. Skip the call.
    if (context.evaluationFailed) {
      context.recommendationFailed = true;
      context.recommendationError  = 'Skipped — evaluation failed';
      return context;
    }

    const evalContext = this.#buildEvalContext(context);
    context.recFocus = evalContext.recFocus;
    const startedAt = Date.now();

    try {
      const maxAttempts = 2; // first try + ONE extra when the output parses but is invalid
      let raw = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        context.recAttempts = attempt;
        raw = await this.#retryHandler.execute(
          () => this.#recommendationGenerator.generateRecommendation(habitUpdate, evalContext),
          `recommend:${habitUpdate.toUserKey()}`
        );
        if (RecommendationEngine.isValidText(raw?.recommendation)) break;
        this.logger.warn('Recommendation output invalid', {
          stage: this.stageName, user: habitUpdate.toUserKey(), attempt,
          rawPreview: String(raw?.recommendation ?? '').slice(0, 60),
        });
      }

      context.rawRecommendation = raw;

      if (!RecommendationEngine.isValidText(raw?.recommendation)) {
        context.recommendationFailed = true;
        context.recommendationError  = 'invalid_output';
      } else {
        this.logger.debug(
          'Recommendation generation succeeded',
          {
            stage:      this.stageName,
            user:       habitUpdate.toUserKey(),
            tokenUsage: raw.tokenUsage,
            attempts:   context.recAttempts,
          }
        );
      }

    } catch (error) {
      // ABSORB — never re-throw from this stage
      context.recommendationFailed = true;
      context.recommendationError  = error.message;

      this.logger.error(
        'Recommendation generation failed after all retries — marking as failed, continuing batch',
        error,
        { stage: this.stageName, user: habitUpdate.toUserKey() }
      );

    } finally {
      context.recLatencyMs = Date.now() - startedAt;
      // Skipped on the interactive path (context.skipRateLimit) — see the
      // matching comment in AIEvaluationStage.js. Batch contexts are
      // unaffected.
      if (!context.skipRateLimit) {
        await this.#rateLimiter.wait();
      }
    }

    return context;
  }

  // ── Private helpers ─────────────────────────────────────────────────────────

  /**
   * Flattens pipeline context into the plain evalContext object the
   * IRecommendationGenerator contract expects.
   */
  #buildEvalContext(context) {
    const raw = context.rawEvaluation ?? {};
    const evalContext = {
      uvs:                 context.uvScore?.value ?? raw.uvs ?? 0,
      relevance:           raw.relevance    ?? 0,
      specificity:         raw.specificity  ?? 0,
      authenticity:        raw.authenticity ?? 0,
      structure:           raw.structure    ?? 0,
      action:              raw.action       ?? 0,
      process:             raw.process      ?? 0,
      outcome:             raw.outcome      ?? 0,
      eqs:                 context.eqScore?.value ?? 0,
      validityLabel:       context.uvScore?.validityLabel ?? '',
      repetitionFlag:      context.repeatFlagOverride ?? context.repetitionResult?.flag ?? 'NONE',
      feedback:            context.feedback ?? '',
      priorRecommendation: context.priorAdvice?.lastRecommendation ?? '',
    };

    // F2 (TRAJECTORY_CONTEXT_ENABLED): focus is decided in code (weakest pillar/flag)
    // and the redesigned Gen 2 rules + history are passed along. With the flag off the
    // focus is still computed (for the callback's recFocus) but with the legacy order,
    // and nothing else is added, so the prompt is unchanged.
    const trajectory = trajectoryEnabled();
    evalContext.recFocus = computeRecFocus(evalContext, { mode: trajectory ? 'weakest' : 'legacy' });
    if (context.domainContext) evalContext.domainContext = context.domainContext;
    if (trajectory) {
      evalContext.trajectoryMode = true;
      evalContext.updateCount    = context.updateCount ?? null;
      if (context.trajectory) evalContext.trajectory = context.trajectory;
    }
    return evalContext;
  }
}

module.exports = { RecommendationGenerationStage };
