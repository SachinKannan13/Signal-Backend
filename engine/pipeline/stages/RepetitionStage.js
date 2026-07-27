// backend/pipeline/stages/RepetitionStage.js

'use strict';

const { BaseStage } = require('./BaseStage');

/**
 * RepetitionStage — Second stage: detects repeated or recycled submissions.
 *
 * RESPONSIBILITY:
 *  1. analyze() — compare current update against history → RepetitionResult
 *  2. record()  — store current update in history for future rows
 *
 * ORDER MATTERS:
 *  analyze() MUST run before record().
 *  Recording before analyzing would cause the current update to match itself.
 *
 * CONTEXT CONTRACT:
 *  Reads:  context.history (Map, created by pipeline before stages run)
 *  Writes: context.repetitionResult (RepetitionResult value object)
 *
 * LAYER: Pipeline/Stages — delegates entirely to RepetitionAnalyzer service.
 */
class RepetitionStage extends BaseStage {
  #repetitionAnalyzer;

  /**
   * @param {RepetitionAnalyzer} repetitionAnalyzer - Injected service
   * @param {Logger}             logger             - Injected logger
   */
  constructor(repetitionAnalyzer, logger) {
    super('RepetitionStage', logger);
    this.#repetitionAnalyzer = repetitionAnalyzer;
  }

  /**
   * @param {HabitUpdate} habitUpdate
   * @param {object}      context
   * @returns {Promise<object>} context with repetitionResult set
   */
  async doProcess(habitUpdate, context) {
    // Step 1: Analyze — check against history BEFORE recording
    const repetitionResult = this.#repetitionAnalyzer.analyze(
      habitUpdate,
      context.history
    );

    // Step 2: Record — store for subsequent rows AFTER analyzing
    this.#repetitionAnalyzer.record(habitUpdate, context.history);

    context.repetitionResult = repetitionResult;

    this.logger.debug(
      `Repetition check complete`,
      {
        stage:      this.stageName,
        flag:       repetitionResult.flag,
        score:      repetitionResult.score,
        user:       habitUpdate.toUserKey(),
      }
    );

    return context;
  }
}

module.exports = { RepetitionStage };