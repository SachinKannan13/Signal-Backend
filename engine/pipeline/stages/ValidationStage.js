// backend/pipeline/stages/ValidationStage.js

'use strict';

const { BaseStage }        = require('./BaseStage');
const { EvaluationResult } = require('../../domain/entities/EvaluationResult');

/**
 * ValidationStage — First stage: detects empty updates and short-circuits.
 *
 * RESPONSIBILITY:
 *  Check if the habit update is empty before any expensive processing.
 *  Empty update → set shortCircuit flag → AIProcessingPipeline skips remaining stages.
 *  Non-empty update → pass context through unchanged.
 *
 * SHORT-CIRCUIT PATTERN:
 *  context.shortCircuit = true tells the pipeline to stop processing
 *  and use context.result as the final EvaluationResult.
 *  No other stage needs to know why — the flag is the signal.
 *
 * NULL OBJECT:
 *  EvaluationResult.forEmptyUpdate() — never returns null.
 *  The route always receives a valid result object.
 *
 * LAYER: Pipeline/Stages — coordinates domain entities, no business logic.
 */
class ValidationStage extends BaseStage {

  /**
   * @param {Logger} logger - Injected logger
   */
  constructor(logger) {
    super('ValidationStage', logger);
  }

  /**
   * @param {HabitUpdate} habitUpdate
   * @param {object}      context
   * @returns {Promise<object>} context — with shortCircuit set if empty
   */
  async doProcess(habitUpdate, context) {
    if (habitUpdate.isEmpty()) {
      this.logger.info(
        'Empty update detected — short-circuiting pipeline',
        { stage: this.stageName, user: habitUpdate.toUserKey() }
      );

      context.shortCircuit = true;
      context.result       = EvaluationResult.forEmptyUpdate(habitUpdate);

      return context;
    }

    // Non-empty update — pass through, no modification
    this.logger.debug(
      'Update is non-empty — proceeding to RepetitionStage',
      { stage: this.stageName, user: habitUpdate.toUserKey() }
    );

    return context;
  }
}

module.exports = { ValidationStage };