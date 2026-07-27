// backend/providers/MockRecommendationProvider.js

'use strict';

const { IRecommendationGenerator } = require('../interfaces/IRecommendationGenerator');

/**
 * MockRecommendationProvider — Test double for OpenRouterRecommendationProvider.
 *
 * PATTERN: Test Double (mirrors MockProvider's modes exactly)
 *  Mode 1 — default response
 *  Mode 2 — custom fixed response  ({ defaultResponse })
 *  Mode 3 — per-call FIFO queue    (queueResponse())
 *  Mode 4 — simulated failure      ({ shouldFail: true })
 *
 * LAYER: Providers — test double, no external dependencies.
 */
class MockRecommendationProvider extends IRecommendationGenerator {

  static #DEFAULT_RESPONSE = Object.freeze({
    recommendation: 'Tomorrow, add what changed after you finished the task.',
    tokenUsage:     12,
  });

  #defaultResponse;
  #shouldFail;
  #unhealthy;
  #callLog;
  #queue;

  constructor({ defaultResponse = null, shouldFail = false, unhealthy = false } = {}) {
    super();
    this.#defaultResponse = defaultResponse
      ? this.#buildResponse(defaultResponse)
      : { ...MockRecommendationProvider.#DEFAULT_RESPONSE };
    this.#shouldFail = shouldFail;
    this.#unhealthy  = unhealthy;
    this.#callLog    = [];
    this.#queue      = [];
  }

  getName() {
    return 'MockRecommendation';
  }

  async generateRecommendation(habitUpdate, evalContext) {
    this.#callLog.push({ habitUpdate, evalContext, calledAt: new Date().toISOString() });

    if (this.#shouldFail) {
      const { AIProviderError } = require('../errors');
      throw new AIProviderError(
        'MockRecommendationProvider: configured to simulate provider failure',
        503
      );
    }

    if (this.#queue.length > 0) {
      return { ...this.#queue.shift() };
    }

    return { ...this.#defaultResponse };
  }

  async isHealthy() {
    return !this.#unhealthy;
  }

  // ── Test helpers ────────────────────────────────────────────────────────────

  queueResponse(response) {
    this.#queue.push(this.#buildResponse(response));
    return this;
  }

  getCallLog()   { return [...this.#callLog]; }
  getCallCount() { return this.#callLog.length; }

  reset() {
    this.#callLog = [];
    this.#queue   = [];
    return this;
  }

  #buildResponse(raw) {
    return {
      recommendation: String(raw.recommendation || '').trim(),
      tokenUsage:     Number(raw.tokenUsage) || 0,
    };
  }
}

module.exports = { MockRecommendationProvider };
