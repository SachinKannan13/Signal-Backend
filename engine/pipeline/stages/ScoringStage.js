// backend/pipeline/stages/ScoringStage.js

'use strict';

const { BaseStage } = require('./BaseStage');
const { UVScore }   = require('../../domain/valueObjects/UVScore');
const { EQScore }   = require('../../domain/valueObjects/EQScore');
const { FinalScore }= require('../../domain/valueObjects/FinalScore');

/**
 * ScoringStage — Fourth stage: converts raw AI output to typed value objects.
 *
 * RESPONSIBILITY:
 *  1. If evaluation failed → set zero scores in context, continue
 *  2. If evaluation succeeded → validate UVS, calculate EQS, compute FinalScore
 *
 * DELEGATES TO:
 *  - UVSValidator.validate()     → UVScore (clamping + label)
 *  - EQSCalculator.calculate()   → EQScore (binary caps)
 *  - HabitScorer.score()         → FinalScore (formula + SUSPECT cap)
 *
 * CONTEXT CONTRACT:
 *  Reads:  context.rawEvaluation   (from AIEvaluationStage)
 *          context.evaluationFailed
 *  Writes: context.uvScore         (UVScore value object)
 *          context.eqScore         (EQScore value object)
 *          context.finalScore      (FinalScore value object)
 *
 * LAYER: Pipeline/Stages — converts raw data to domain value objects.
 */
class ScoringStage extends BaseStage {
  #uvsValidator;
  #eqsCalculator;
  #habitScorer;

  /**
   * @param {UVSValidator}  uvsValidator  - Injected validator service
   * @param {EQSCalculator} eqsCalculator - Injected calculator service
   * @param {HabitScorer}   habitScorer   - Injected scorer service
   * @param {Logger}        logger        - Injected logger
   */
  constructor(uvsValidator, eqsCalculator, habitScorer, logger) {
    super('ScoringStage', logger);
    this.#uvsValidator  = uvsValidator;
    this.#eqsCalculator = eqsCalculator;
    this.#habitScorer   = habitScorer;
  }

  /**
   * @param {HabitUpdate} habitUpdate
   * @param {object}      context
   * @returns {Promise<object>} context with uvScore, eqScore, finalScore set
   */
  async doProcess(habitUpdate, context) {
    // Graceful degradation — evaluation failed, use zero scores
    if (context.evaluationFailed) {
      this.logger.warn(
        'Evaluation failed — applying zero scores',
        { stage: this.stageName, user: habitUpdate.toUserKey() }
      );

      context.uvScore    = UVScore.zero();
      context.eqScore    = EQScore.zero();
      context.finalScore = FinalScore.zero();

      return context;
    }

    const raw = context.rawEvaluation;

    // Convert raw AI numbers to typed, validated value objects
    const uvScore    = this.#uvsValidator.validate(raw.uvs);
    const eqScore    = this.#eqsCalculator.calculate({
      action:  raw.action,
      process: raw.process,
      outcome: raw.outcome,
    });
    const finalScore = this.#habitScorer.score(uvScore, eqScore);

    context.uvScore    = uvScore;
    context.eqScore    = eqScore;
    context.finalScore = finalScore;

    this.logger.debug(
      'Scoring complete',
      {
        stage:      this.stageName,
        user:       habitUpdate.toUserKey(),
        uvs:        uvScore.value,
        eqs:        eqScore.value,
        finalScore: finalScore.value,
        validity:   uvScore.validityLabel,
      }
    );

    return context;
  }
}

module.exports = { ScoringStage };