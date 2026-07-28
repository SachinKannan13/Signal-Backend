// backend/pipeline/stages/RecommendationGenerationStage.js

'use strict';

const { BaseStage } = require('./BaseStage');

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
 * CRITICAL RULE — NEVER THROWS (mirrors AIEvaluationStage exactly):
 *  Absorbs ALL failures after retries. Sets context.recommendationFailed
 *  instead of throwing. One bad call never crashes the batch.
 *  RecommendationStage reads the flag and applies the fallback.
 *
 * CONTEXT CONTRACT:
 *  Reads:  context.evaluationFailed, context.rawEvaluation, context.uvScore,
 *          context.eqScore, context.feedback, context.repetitionResult,
 *          context.priorAdvice
 *  Writes: context.rawRecommendation    (on success)
 *          context.recommendationFailed (on failure or skipped)
 *          context.recommendationError  (on failure)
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
    // No evaluation → nothing to base a recommendation on. Skip the call.
    if (context.evaluationFailed) {
      context.recommendationFailed = true;
      context.recommendationError  = 'Skipped — evaluation failed';
      return context;
    }

    const evalContext = this.#buildEvalContext(context);

    try {
      const rawRecommendation = await this.#retryHandler.execute(
        () => this.#recommendationGenerator.generateRecommendation(habitUpdate, evalContext),
        `recommend:${habitUpdate.toUserKey()}`
      );

      context.rawRecommendation = rawRecommendation;

      this.logger.debug(
        'Recommendation generation succeeded',
        {
          stage:      this.stageName,
          user:       habitUpdate.toUserKey(),
          tokenUsage: rawRecommendation.tokenUsage,
        }
      );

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
    return {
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
      repetitionFlag:      context.repetitionResult?.flag ?? 'NONE',
      feedback:            context.feedback ?? '',
      priorRecommendation: context.priorAdvice?.lastRecommendation ?? '',
    };
  }
}

module.exports = { RecommendationGenerationStage };
