// backend/providers/MockRecommendationProvider.js

'use strict';

const { IRecommendationGenerator } = require('../interfaces/IRecommendationGenerator');
const { RecommendationEngine } = require('../services/RecommendationEngine');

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

    const response = this.#queue.length > 0 ? this.#queue.shift() : this.#defaultResponse;
    return {
      tokenUsage: response.tokenUsage,
      assessment: response.assessment ?? MockRecommendationProvider.#asAssessment(response.recommendation, habitUpdate, evalContext),
    };
  }

  /**
   * Shorthand for tests: `{ recommendation: 'text' }` means "one requirement is not met and this is
   * the advice". Unusable text stands for unusable model output (null).
   */
  static #asAssessment(text, habitUpdate, evalContext) {
    if (!RecommendationEngine.isValidText(text)) return null;
    const known = evalContext?.coaching?.requirements ?? [];
    const requirements = known.length
      ? known.map((r) => ({ id: r.id, status: 'not_met', kind: r.kind }))
      : [{ id: 'r1', quote: habitUpdate.toPromptPayload().taskName, kind: 'action', status: 'not_met' }];
    return { requirements, drafts: { required: { requirementId: requirements[0].id, text } } };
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
      assessment:     raw.assessment ?? null,
      tokenUsage:     Number(raw.tokenUsage) || 0,
    };
  }
}

module.exports = { MockRecommendationProvider };
