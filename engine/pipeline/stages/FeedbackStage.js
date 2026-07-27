// backend/pipeline/stages/FeedbackStage.js

'use strict';

const { BaseStage }        = require('./BaseStage');
const { FeedbackFallback } = require('../../domain/constants/Labels');

/**
 * FeedbackStage — Extracts + validates the feedback note from the FIRST
 * generation (the combined framework-evaluation + feedback call).
 *
 * V3 RESTRUCTURE:
 *  Feedback is now produced by the SAME call that evaluates the update
 *  against the framework (OpenRouterProvider.evaluate — a single function).
 *  This stage runs immediately after AIEvaluationStage, BEFORE scoring and
 *  BEFORE any recommendation work — feedback always exists first.
 *
 * CONTEXT CONTRACT:
 *  Reads:  context.evaluationFailed  (from AIEvaluationStage)
 *          context.rawEvaluation     (from AIEvaluationStage — contains .feedback)
 *  Writes: context.feedback          (string — always set, never undefined)
 *
 * LAYER: Pipeline/Stages
 */
class FeedbackStage extends BaseStage {
  #feedbackEngine;

  /**
   * @param {FeedbackEngine} feedbackEngine - Injected feedback service
   * @param {Logger}         logger         - Injected logger
   */
  constructor(feedbackEngine, logger) {
    super('FeedbackStage', logger);
    this.#feedbackEngine = feedbackEngine;
  }

  /**
   * @param {HabitUpdate} habitUpdate
   * @param {object}      context
   * @returns {Promise<object>} context with feedback set
   */
  async doProcess(habitUpdate, context) {
    if (context.evaluationFailed) {
      this.logger.warn(
        'Evaluation failed — applying EVAL_FAILED feedback fallback',
        { stage: this.stageName, user: habitUpdate.toUserKey() }
      );

      context.feedback = FeedbackFallback.EVAL_FAILED;
      return context;
    }

    const raw = context.rawEvaluation?.feedback;

    if (this.#feedbackEngine.validateFeedback(raw)) {
      const withReflection =
        Boolean(
          context.previousContext?.previousFeedback ||
          context.previousContext?.previousUpdate
        ) &&
        (context.rawEvaluation?.reflectedPreviousFeedback ?? 'na') !== 'na';
      context.feedback = this.#feedbackEngine.compact(raw, { withReflection });

      this.logger.debug(
        'Feedback extracted successfully',
        {
          stage:  this.stageName,
          user:   habitUpdate.toUserKey(),
          length: context.feedback.length,
        }
      );
    } else {
      this.logger.warn(
        'Invalid feedback from AI — applying EVAL_FAILED fallback',
        {
          stage:      this.stageName,
          user:       habitUpdate.toUserKey(),
          rawType:    typeof raw,
          rawPreview: String(raw ?? '').slice(0, 80),
        }
      );

      context.feedback = FeedbackFallback.EVAL_FAILED;
    }

    return context;
  }
}

module.exports = { FeedbackStage };
