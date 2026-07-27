// backend/infrastructure/Logger.js

'use strict';

/**
 * Logger — Contextual logger for structured console output.
 *
 * RULES:
 *  - NOT static. Every class receives its own Logger instance via constructor.
 *  - context identifies which class/module produced the log line.
 *  - Format: [ISO_TIMESTAMP] [LEVEL] [CONTEXT] message | meta
 *  - error() accepts an actual Error object as second param for stack traces.
 *  - Designed to be swapped for Winston/Pino with zero caller changes —
 *    callers only depend on { info, warn, error, debug } shape.
 *
 * LAYER: Infrastructure — no domain dependencies.
 */
class Logger {
  #context;

  /**
   * @param {string} context - Name of the class/module using this logger.
   *   e.g. 'RepetitionAnalyzer', 'AIEvaluationStage', 'PipelineFactory'
   */
  constructor(context = 'App') {
    this.#context = String(context);
  }

  // ── Private formatting ──────────────────────────────────────────────────────

  /**
   * Builds the log line string.
   * Format: [2024-01-15T07:30:00.000Z] [INFO] [RepetitionAnalyzer] message | {"key":"val"}
   *
   * @param {string} level   - LOG LEVEL string
   * @param {string} message - Human-readable message
   * @param {object} meta    - Optional structured metadata
   * @returns {string}
   */
  #format(level, message, meta = {}) {
    const timestamp  = new Date().toISOString();
    const metaString = Object.keys(meta).length
      ? ` | ${JSON.stringify(meta)}`
      : '';

    return `[${timestamp}] [${level}] [${this.#context}] ${message}${metaString}`;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Logs informational messages — normal pipeline flow.
   *
   * @param {string} message
   * @param {object} [meta={}]
   */
  info(message, meta = {}) {
    console.log(this.#format('INFO', message, meta));
  }

  /**
   * Logs warnings — something unexpected but recoverable.
   *
   * @param {string} message
   * @param {object} [meta={}]
   */
  warn(message, meta = {}) {
    console.warn(this.#format('WARN', message, meta));
  }

  /**
   * Logs errors — includes Error object stack if provided.
   *
   * @param {string} message
   * @param {Error|null} [error=null]  - The actual Error instance (optional)
   * @param {object}     [meta={}]
   */
  error(message, error = null, meta = {}) {
    const enrichedMeta = { ...meta };
    if (error instanceof Error) {
      enrichedMeta.errorMessage = error.message;
      enrichedMeta.errorCode    = error.code    ?? null;
      enrichedMeta.errorType    = error.constructor.name;
    }
    console.error(this.#format('ERROR', message, enrichedMeta));

    // Print stack separately so it doesn't pollute the structured line
    if (error instanceof Error && error.stack) {
      console.error(error.stack);
    }
  }

  /**
   * Logs debug-level details — verbose, useful during development.
   * In production, suppress by checking NODE_ENV or log level config.
   *
   * @param {string} message
   * @param {object} [meta={}]
   */
  debug(message, meta = {}) {
    // Only emit debug logs outside of production
    if (process.env.NODE_ENV === 'production') return;
    console.log(this.#format('DEBUG', message, meta));
  }

  /**
   * Returns the context string this logger was created with.
   * Useful for PipelineFactory to verify correct injection.
   *
   * @returns {string}
   */
  getContext() {
    return this.#context;
  }
}

module.exports = { Logger };