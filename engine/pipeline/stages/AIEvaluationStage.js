// backend/pipeline/stages/AIEvaluationStage.js

'use strict';

const { BaseStage } = require('./BaseStage');

/**
 * AIEvaluationStage — Third stage: calls AI provider with retry + rate limiting.
 *
 * CRITICAL RULE — NEVER THROWS:
 *  This stage absorbs ALL failures after retries are exhausted.
 *  It sets context.evaluationFailed = true instead of throwing.
 *  One bad AI call NEVER crashes the entire batch.
 *  ScoringStage and RecommendationStage read the failed flag and apply fallbacks.
 *
 * WHY ABSORB HERE AND NOT IN BaseStage:
 *  BaseStage.process() wraps throws in PipelineError and re-throws.
 *  AIEvaluationStage catches the error INSIDE doProcess() before it
 *  reaches BaseStage — so BaseStage never sees a throw from this stage.
 *
 * FLOW:
 *  1. RetryHandler.execute(() => evaluator.evaluate(habitUpdate))
 *     → retries up to MAX_RETRY_ATTEMPTS on AIProviderError
 *  2. RateLimiter.wait() — always called after the API call
 *     (even on failure — respects rate limits regardless)
 *  3. On success → context.rawEvaluation = { uvs, action, process, outcome,
 *                                            recommendation, tokenUsage }
 *  4. On failure → context.evaluationFailed = true
 *                  context.evaluationError  = error.message
 *
 * CONTEXT CONTRACT:
 *  Reads:  nothing (only needs habitUpdate)
 *  Writes: context.rawEvaluation     (on success)
 *          context.evaluationFailed  (on failure)
 *          context.evaluationError   (on failure)
 *
 * LAYER: Pipeline/Stages — coordinates RetryHandler + RateLimiter + IEvaluator.
 */
class AIEvaluationStage extends BaseStage {
  #evaluator;
  #retryHandler;
  #rateLimiter;

  /**
   * @param {IEvaluator}   evaluator    - Injected AI provider (IEvaluator contract)
   * @param {RetryHandler} retryHandler - Injected retry handler
   * @param {RateLimiter}  rateLimiter  - Injected rate limiter
   * @param {Logger}       logger       - Injected logger
   */
  constructor(evaluator, retryHandler, rateLimiter, logger) {
    super('AIEvaluationStage', logger);
    this.#evaluator    = evaluator;
    this.#retryHandler = retryHandler;
    this.#rateLimiter  = rateLimiter;
  }

  /**
   * @param {HabitUpdate} habitUpdate
   * @param {object}      context
   * @returns {Promise<object>} context — NEVER throws, sets failed flag on error
   */
  async doProcess(habitUpdate, context) {
    try {
      // RetryHandler wraps the evaluate call with retry + backoff
      const rawEvaluation = await this.#retryHandler.execute(
        () => this.#evaluator.evaluate(habitUpdate, context.previousContext ?? {}),
        `evaluate:${habitUpdate.toUserKey()}`
      );

      context.rawEvaluation = rawEvaluation;

      this.logger.debug(
        'AI evaluation succeeded',
        {
          stage:      this.stageName,
          user:       habitUpdate.toUserKey(),
          uvs:        rawEvaluation.uvs,
          tokenUsage: rawEvaluation.tokenUsage,
        }
      );

    } catch (error) {
      // ABSORB — never re-throw from this stage
      context.evaluationFailed = true;
      context.evaluationError  = error.message;

      this.logger.error(
        'AI evaluation failed after all retries — marking as failed, continuing batch',
        error,
        {
          stage: this.stageName,
          user:  habitUpdate.toUserKey(),
        }
      );

    } finally {
      // Skipped on the interactive path (context.skipRateLimit) — this sleep
      // exists to pace back-to-back calls in the batch loop, and is pure
      // added latency on a single-call synchronous request. See
      // AIProcessingPipeline#processInteractiveFeedback for why this is safe.
      if (!context.skipRateLimit) {
        await this.#rateLimiter.wait();
      }
    }

    return context;
  }
}

module.exports = { AIEvaluationStage };