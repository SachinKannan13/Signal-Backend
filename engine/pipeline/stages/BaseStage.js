// backend/pipeline/stages/BaseStage.js

'use strict';

const { PipelineError } = require('../../errors');

/**
 * BaseStage — Abstract base class for all pipeline stages.
 *
 * PATTERN: Template Method
 *  process() is the TEMPLATE — it owns the shell:
 *    logging start/end, timing, try/catch, error wrapping.
 *  doProcess() is the HOOK — each subclass overrides ONLY this.
 *    Subclasses write zero error handling or logging boilerplate.
 *
 * RULES:
 *  - Never instantiate BaseStage directly.
 *  - Every subclass overrides doProcess() only — never process().
 *  - Logger injected via constructor — never imported statically.
 *  - Errors from doProcess() are caught here, wrapped in PipelineError,
 *    and re-thrown — EXCEPT in AIEvaluationStage which absorbs failures.
 *  - stageName is set by the subclass constructor — used in all log lines.
 *
 * CONTEXT OBJECT:
 *  Passed between stages — each stage reads from it and writes to it.
 *  Shape accumulates as stages run:
 *  {
 *    history:           Map       ← created by pipeline before stages run
 *    shortCircuit:      boolean   ← set by ValidationStage for empty updates
 *    result:            EvaluationResult | null
 *    repetitionResult:  RepetitionResult | null
 *    rawEvaluation:     { uvs, action, process, outcome, recommendation, tokenUsage } | null
 *    evaluationFailed:  boolean
 *    evaluationError:   string | null
 *    uvScore:           UVScore | null
 *    eqScore:           EQScore | null
 *    finalScore:        FinalScore | null
 *    recommendation:    string | null
 *  }
 *
 * LAYER: Pipeline — orchestrates services, never implements business logic.
 */
class BaseStage {
  #logger;
  #stageName;

  /**
   * @param {string} stageName - Name of the concrete stage (e.g. 'ValidationStage')
   * @param {Logger} logger    - Injected logger instance
   */
  constructor(stageName, logger) {
    this.#stageName = stageName;
    this.#logger    = logger;
  }

  // ── Protected accessors for subclasses ─────────────────────────────────────
  // Subclasses need logger and stageName — exposed via getters, not public fields.

  get logger()    { return this.#logger;    }
  get stageName() { return this.#stageName; }

  // ── Template Method ─────────────────────────────────────────────────────────

  /**
   * Executes the stage with full boilerplate:
   * logging, timing, error catching, PipelineError wrapping.
   *
   * Subclasses NEVER override this method.
   * Subclasses ONLY override doProcess().
   *
   * @param {HabitUpdate} habitUpdate - Domain entity for current row
   * @param {object}      context     - Shared mutable context object
   * @returns {Promise<object>}       - Updated context
   * @throws {PipelineError}          - If doProcess() throws and stage does not absorb
   */
  async process(habitUpdate, context) {
    this.#logger.info(
      `Starting stage: ${this.#stageName}`,
      { stage: this.#stageName }
    );

    const start = Date.now();

    try {
      const result = await this.doProcess(habitUpdate, context);

      const ms = Date.now() - start;
      this.#logger.info(
        `Stage complete: ${this.#stageName}`,
        { stage: this.#stageName, ms }
      );

      return result;

    } catch (error) {
      const ms = Date.now() - start;
      this.#logger.error(
        `Stage failed: ${this.#stageName}`,
        error,
        { stage: this.#stageName, ms }
      );

      // Wrap in PipelineError — preserves stageName for error handler
      throw new PipelineError(
        `Stage "${this.#stageName}" failed: ${error.message}`,
        this.#stageName
      );
    }
  }

  // ── Hook (must be overridden) ───────────────────────────────────────────────

  /**
   * The actual stage logic. Subclasses override this method ONLY.
   *
   * @param {HabitUpdate} habitUpdate
   * @param {object}      context
   * @returns {Promise<object>} Updated context
   */
  async doProcess(habitUpdate, context) {
    throw new Error(
      `${this.constructor.name} must implement doProcess(habitUpdate, context)`
    );
  }
}

module.exports = { BaseStage };