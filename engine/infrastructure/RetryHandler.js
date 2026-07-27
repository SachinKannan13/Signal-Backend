// backend/infrastructure/RetryHandler.js

'use strict';

/**
 * RetryHandler — Executes an async function with exponential backoff retries.
 *
 * PATTERN: Template Method (simplified)
 *  execute() defines the retry shell.
 *  The fn parameter is the actual operation — RetryHandler never knows what it does.
 *
 * BACKOFF FORMULA:
 *  attempt 1 fails → wait backoffMs * 1  (default: 1000ms)
 *  attempt 2 fails → wait backoffMs * 2  (default: 2000ms)
 *  attempt 3 fails → wait backoffMs * 3  (default: 3000ms)
 *  After all retries exhausted → throw ORIGINAL error (not wrapped)
 *
 * RULES:
 *  - Logger injected — not imported directly.
 *  - Throws the original error after exhaustion — callers get the real error type.
 *    e.g. AIProviderError propagates correctly to AIEvaluationStage.
 *  - delayFn injected for testing — allows test to override setTimeout
 *    so tests don't actually wait seconds.
 *
 * LAYER: Infrastructure — no domain dependencies.
 */
class RetryHandler {
  #maxRetries;
  #backoffMs;
  #logger;
  #delayFn;

  /**
   * @param {object}   [options]
   * @param {number}   [options.maxRetries=3]  - Max number of retry attempts
   * @param {number}   [options.backoffMs=1000] - Base backoff in milliseconds
   * @param {Logger}   [options.logger]         - Injected logger instance
   * @param {Function} [options.delayFn]        - Override for setTimeout (testing)
   */
  constructor({
    maxRetries = 3,
    backoffMs  = 1000,
    logger     = null,
    delayFn    = null,
  } = {}) {
    this.#maxRetries = maxRetries;
    this.#backoffMs  = backoffMs;
    this.#logger     = logger;
    // Allow injected delay function for testing — avoids real waiting in tests
    this.#delayFn    = delayFn ?? ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Executes fn with retry logic and exponential backoff.
   *
   * FLOW:
   *  1. Try fn()
   *  2. If success → return result immediately
   *  3. If failure and attempts remaining → log, wait, retry
   *  4. If all attempts exhausted → throw ORIGINAL error
   *
   * @param {Function} fn              - Async function to execute
   * @param {string}   [context='unknown'] - Label for log messages
   * @returns {Promise<*>}             - Result of fn() on success
   * @throws {Error}                   - Original error after all retries exhausted
   */
  async execute(fn, context = 'unknown') {
    let lastError = null;

    for (let attempt = 1; attempt <= this.#maxRetries; attempt++) {
      try {
        return await fn();
      } catch (error) {
        lastError = error;

        const isLastAttempt = attempt === this.#maxRetries;

        if (this.#logger) {
          this.#logger.warn(
            `[RetryHandler] Attempt ${attempt}/${this.#maxRetries} failed for "${context}"`,
            {
              attempt,
              maxRetries: this.#maxRetries,
              error:      error.message,
              context,
            }
          );
        }

        if (isLastAttempt) {
          // All retries exhausted — throw original error, not wrapped
          if (this.#logger) {
            this.#logger.error(
              `[RetryHandler] All ${this.#maxRetries} attempts exhausted for "${context}"`,
              error,
              { context }
            );
          }
          break;
        }

        // Exponential backoff: backoffMs * attempt
        const waitMs = this.#backoffMs * attempt;

        if (this.#logger) {
          this.#logger.debug(
            `[RetryHandler] Waiting ${waitMs}ms before attempt ${attempt + 1}`,
            { waitMs, nextAttempt: attempt + 1, context }
          );
        }

        await this.#delayFn(waitMs);
      }
    }

    // Throw the original error — preserves AIProviderError, PipelineError etc.
    throw lastError;
  }
}

module.exports = { RetryHandler };