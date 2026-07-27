// backend/pipeline/stages/RecommendationStage.js

'use strict';

const { BaseStage }              = require('./BaseStage');
const { RecommendationFallback } = require('../../domain/constants/Labels');

/**
 * RecommendationStage — Final stage: validates + length-caps the
 * recommendation produced by RecommendationGenerationStage.
 *
 * V3 RESTRUCTURE:
 *  The recommendation no longer comes from the evaluation call. It comes
 *  from the dedicated second generation (context.rawRecommendation) and is
 *  enforced to stay SHORT via RecommendationEngine.compact().
 *
 * CONTEXT CONTRACT:
 *  Reads:  context.evaluationFailed, context.recommendationFailed,
 *          context.rawRecommendation
 *  Writes: context.recommendation (string — always set, never undefined)
 *
 * LAYER: Pipeline/Stages
 */
class RecommendationStage extends BaseStage {
  #recommendationEngine;

  /**
   * @param {RecommendationEngine} recommendationEngine - Injected service
   * @param {Logger}               logger               - Injected logger
   */
  constructor(recommendationEngine, logger) {
    super('RecommendationStage', logger);
    this.#recommendationEngine = recommendationEngine;
  }

  /**
   * @param {HabitUpdate} habitUpdate
   * @param {object}      context
   * @returns {Promise<object>} context with recommendation set
   */
  async doProcess(habitUpdate, context) {
    if (context.evaluationFailed) {
      context.recommendation = RecommendationFallback.EVAL_FAILED;
      return context;
    }

    if (context.recommendationFailed) {
      this.logger.warn(
        'Recommendation generation failed — applying MODEL_ERROR fallback',
        { stage: this.stageName, user: habitUpdate.toUserKey() }
      );

      context.recommendation = RecommendationFallback.MODEL_ERROR;
      return context;
    }

    const raw = context.rawRecommendation?.recommendation;

    if (this.#recommendationEngine.validateRecommendation(raw)) {
      context.recommendation = this.#recommendationEngine.compact(raw);

      this.logger.debug(
        'Recommendation extracted successfully',
        {
          stage:  this.stageName,
          user:   habitUpdate.toUserKey(),
          length: context.recommendation.length,
        }
      );
    } else {
      this.logger.warn(
        'Invalid recommendation from AI — applying EVAL_FAILED fallback',
        {
          stage:      this.stageName,
          user:       habitUpdate.toUserKey(),
          rawType:    typeof raw,
          rawPreview: String(raw ?? '').slice(0, 80),
        }
      );

      context.recommendation = RecommendationFallback.EVAL_FAILED;
    }

    return context;
  }
}

module.exports = { RecommendationStage };
