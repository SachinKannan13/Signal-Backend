// backend/providers/MockProvider.js

'use strict';

const { IEvaluator }       = require('../interfaces/IEvaluator');
const { IIdentifiable }    = require('../interfaces/IIdentifiable');
const { IHealthCheckable } = require('../interfaces/IHealthCheckable');

/**
 * MockProvider — Test double for OpenRouterProvider.
 *
 * PATTERN: Null Object + Test Double
 *  Returns configurable deterministic responses.
 *  Never makes any HTTP calls.
 *  Used in all unit tests, integration tests, and local dev.
 *
 * IMPLEMENTS:
 *  - IEvaluator       → evaluate(habitUpdate)
 *  - IIdentifiable    → getName()
 *  - IHealthCheckable → isHealthy()
 *
 * LISKOV SUBSTITUTION PRINCIPLE:
 *  MockProvider satisfies every contract OpenRouterProvider satisfies.
 *  The pipeline receives IEvaluator — it never knows which is running.
 *  Swap OpenRouterProvider for MockProvider = zero pipeline changes.
 *
 * USAGE MODES:
 *
 *  Mode 1 — Default response (most tests):
 *    const provider = new MockProvider();
 *    // Returns a valid high-quality response for every call
 *
 *  Mode 2 — Custom fixed response:
 *    const provider = new MockProvider({
 *      defaultResponse: { uvs: 3, action: 0, process: 0, outcome: 0,
 *                         feedback: 'Needs work', tokenUsage: 10 }
 *    });
 *
 *  Mode 3 — Per-call response queue:
 *    const provider = new MockProvider();
 *    provider.queueResponse({ uvs: 9, action: 1, process: 1, outcome: 1,
 *                             feedback: 'Excellent', tokenUsage: 50 });
 *    provider.queueResponse({ uvs: 2, action: 0, process: 0, outcome: 0,
 *                             feedback: 'Needs detail', tokenUsage: 30 });
 *    // First call → high score, second call → low score
 *
 *  Mode 4 — Simulate failure:
 *    const provider = new MockProvider({ shouldFail: true });
 *    // evaluate() throws AIProviderError — tests retry/fallback logic
 *
 * LAYER: Providers — test double, no external dependencies.
 */
class MockProvider extends IEvaluator {

  // ── Default response ────────────────────────────────────────────────────────
  // Represents a solid, well-executed habit update on the V2 0–100 UVS scale.
  // Matches Example A: UVS=90, EQS=3 → FinalScore=9.5

  static #DEFAULT_RESPONSE = Object.freeze({
    uvs:            90,
    relevance:      25,
    specificity:    22,
    authenticity:   23,
    structure:      20,
    action:         1,
    process:        1,
    outcome:        1,
    reflectedPreviousFeedback: 'na',
    feedback:       'Great effort — keep building consistency. Next time, try adding what changed as a result.',
    tokenUsage:     42,
  });

  // ── Constructor ─────────────────────────────────────────────────────────────

  /**
   * @param {object}  [options]
   * @param {object}  [options.defaultResponse] - Override the default response shape
   * @param {boolean} [options.shouldFail]      - If true, evaluate() throws AIProviderError
   * @param {boolean} [options.unhealthy]       - If true, isHealthy() returns false
   */
  constructor({
    defaultResponse = null,
    shouldFail      = false,
    unhealthy       = false,
  } = {}) {
    super();
    this.#defaultResponse = defaultResponse
      ? this.#buildResponse(defaultResponse)
      : { ...MockProvider.#DEFAULT_RESPONSE };
    this.#shouldFail  = shouldFail;
    this.#unhealthy   = unhealthy;
    this.#callLog     = [];
    this.#queue       = [];
  }

  #defaultResponse;
  #shouldFail;
  #unhealthy;
  #callLog;   // Records every evaluate() call for assertion in tests
  #queue;     // Per-call response queue (consumed FIFO)

  // ── IIdentifiable ───────────────────────────────────────────────────────────

  /**
   * @returns {string}
   */
  getName() {
    return 'Mock';
  }

  // ── IEvaluator ──────────────────────────────────────────────────────────────

  /**
   * Returns a configured fake evaluation response.
   * Never makes any HTTP call.
   *
   * RESPONSE PRIORITY:
   *  1. If shouldFail → throw AIProviderError
   *  2. If queue has entries → consume next queued response
   *  3. Otherwise → return defaultResponse
   *
   * Always logs the call to callLog regardless of outcome.
   *
   * @param {HabitUpdate} habitUpdate
   * @returns {Promise<{ uvs, action, process, outcome, feedback, tokenUsage }>}
   * @throws {AIProviderError} if constructed with shouldFail: true
   */
  async evaluate(habitUpdate, previousContext = {}) {
    // Record the call — tests can assert what was passed
    this.#callLog.push({
      habitUpdate,
      previousContext,
      calledAt: new Date().toISOString(),
    });

    // Mode 4: simulate failure
    if (this.#shouldFail) {
      const { AIProviderError } = require('../errors');
      throw new AIProviderError(
        'MockProvider: configured to simulate AI provider failure',
        503
      );
    }

    // Mode 3: consume from queue if entries exist
    if (this.#queue.length > 0) {
      return { ...this.#queue.shift() };
    }

    // Mode 1 / 2: return default response
    return { ...this.#defaultResponse };
  }

  // ── IHealthCheckable ────────────────────────────────────────────────────────

  /**
   * Always returns true unless constructed with unhealthy: true.
   * Never throws.
   *
   * @returns {Promise<boolean>}
   */
  async isHealthy() {
    return !this.#unhealthy;
  }

  // ── Test helpers ────────────────────────────────────────────────────────────
  // These methods exist ONLY for test assertions.
  // Production code must never call them.

  /**
   * Adds a response to the FIFO queue.
   * The next evaluate() call will consume this response.
   *
   * @param {object} response - Must match IEvaluator return shape
   * @returns {MockProvider} this — for chaining
   */
  queueResponse(response) {
    this.#queue.push(this.#buildResponse(response));
    return this;
  }

  /**
   * Returns a copy of the call log for assertions.
   * Each entry: { habitUpdate, calledAt }
   *
   * @returns {Array}
   */
  getCallLog() {
    return [...this.#callLog];
  }

  /**
   * Returns how many times evaluate() was called.
   * @returns {number}
   */
  getCallCount() {
    return this.#callLog.length;
  }

  /**
   * Resets call log and queue — use between tests.
   * @returns {MockProvider} this — for chaining
   */
  reset() {
    this.#callLog = [];
    this.#queue   = [];
    return this;
  }

  // ── Private helpers ─────────────────────────────────────────────────────────

  /**
   * Normalizes a response object to the IEvaluator contract shape.
   * Applies same coercion rules as OpenRouterProvider.#normalizeResponse().
   * Ensures MockProvider and OpenRouterProvider return identical shapes.
   *
   * UVS is 0–100 (V2 four-pillar scale).
   *
   * @param {object} raw
   * @returns {{ uvs, relevance, specificity, authenticity, structure, action, process, outcome, feedback, tokenUsage }}
   */
  #buildResponse(raw) {
    const toBinary = (val) => (Number(val) === 1 ? 1 : 0);
    const toPillar = (val) => Math.max(0, Math.min(25, Number(val) || 0));
    return {
      uvs:            Math.max(0, Math.min(100, Number(raw.uvs) || 0)),
      relevance:      toPillar(raw.relevance),
      specificity:    toPillar(raw.specificity),
      authenticity:   toPillar(raw.authenticity),
      structure:      toPillar(raw.structure),
      action:         toBinary(raw.action),
      process:        toBinary(raw.process),
      outcome:        toBinary(raw.outcome),
      reflectedPreviousFeedback: ['yes','partial','no','na'].includes(String(raw.reflectedPreviousFeedback ?? '').toLowerCase())
        ? String(raw.reflectedPreviousFeedback).toLowerCase() : 'na',
      feedback:       String(raw.feedback || raw.recommendation || '').trim(),
      tokenUsage:     Number(raw.tokenUsage) || 0,
    };
  }
}

module.exports = { MockProvider };