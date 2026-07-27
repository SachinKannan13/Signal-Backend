// backend/infrastructure/RateLimiter.js

'use strict';

/**
 * RateLimiter — Enforces a minimum delay between consecutive API calls.
 *
 * USAGE:
 *  await rateLimiter.wait();   // called before each AI provider call
 *  const result = await provider.evaluate(habitUpdate);
 *
 * RULES:
 *  - Stateless between calls — every wait() is an independent delay.
 *  - delayMs injected from AppConfig.RATE_LIMIT_DELAY_MS — not hardcoded.
 *  - delayFn injected for testing — avoids real waiting in tests.
 *  - wait() always resolves — never rejects.
 *
 * LAYER: Infrastructure — no domain dependencies.
 */
class RateLimiter {
  #delayMs;
  #delayFn;

  /**
   * @param {object}   [options]
   * @param {number}   [options.delayMs=300]  - Milliseconds to wait between calls
   * @param {Function} [options.delayFn]      - Override for setTimeout (testing)
   */
  constructor({
    delayMs = 300,
    delayFn = null,
  } = {}) {
    this.#delayMs = delayMs;
    this.#delayFn = delayFn ?? ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Waits for delayMs milliseconds.
   * Always resolves — never rejects.
   * Call this before each AI provider request.
   *
   * @returns {Promise<void>}
   */
  async wait() {
    await this.#delayFn(this.#delayMs);
  }

  /**
   * Returns the configured delay in milliseconds.
   * Used by PipelineFactory to log the active rate limit.
   *
   * @returns {number}
   */
  getDelayMs() {
    return this.#delayMs;
  }
}

module.exports = { RateLimiter };