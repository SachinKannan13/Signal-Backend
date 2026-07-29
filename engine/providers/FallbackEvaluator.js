// signal_backend/engine/providers/FallbackEvaluator.js

'use strict';

const { IEvaluator } = require('../interfaces/IEvaluator');

/**
 * FallbackEvaluator — Decorator: tries a primary IEvaluator, falls back to
 * a secondary one on ANY failure (thrown error of any kind — network,
 * timeout, non-2xx, bad JSON — AIEvaluationStage's own RetryHandler has
 * already exhausted its retries against the primary by the time this
 * decorator even sees a failure, since it wraps the whole evaluator, not
 * an individual HTTP call).
 *
 * WHY THIS EXISTS (see LATENCY_PLAN.md Stage 2c):
 *  Moving off OpenRouter's aggregator/fallback behavior onto a single direct
 *  fast provider (e.g. Groq) trades routing-variance latency for genuine
 *  single-vendor outage risk. This decorator keeps OpenRouter configured as
 *  a safety net without the pipeline needing to know two providers exist —
 *  it still only ever talks to one IEvaluator.
 *
 * PATTERN: Decorator — satisfies IEvaluator exactly like every other
 * provider; AIEvaluationStage / the pipeline cannot tell a FallbackEvaluator
 * from a plain one. Liskov substitution, same as MockProvider vs
 * OpenRouterProvider.
 *
 * CAVEAT (worth monitoring, not just noting in a comment): a fallback that
 * fires OFTEN silently reintroduces the exact latency this whole change was
 * meant to remove — a fallback call still pays full aggregator-routing cost.
 * Every fallback is logged at WARN specifically so this is visible in
 * aggregate, not just per-incident.
 *
 * LAYER: Providers — composes two IEvaluators, no HTTP of its own.
 */
class FallbackEvaluator extends IEvaluator {
  #primary;
  #fallback;
  #logger;

  /**
   * @param {object} deps
   * @param {IEvaluator} deps.primary  - tried first (e.g. GroqProvider)
   * @param {IEvaluator} deps.fallback - tried only if primary throws (e.g. OpenRouterProvider)
   * @param {object}     deps.logger
   */
  constructor({ primary, fallback, logger }) {
    super();
    this.#primary  = primary;
    this.#fallback = fallback;
    this.#logger   = logger;
  }

  // ── IIdentifiable ───────────────────────────────────────────────────────────

  getName() {
    return `${this.#primary.getName()}→${this.#fallback.getName()}`;
  }

  // ── IEvaluator ──────────────────────────────────────────────────────────────

  /**
   * @param {HabitUpdate} habitUpdate
   * @param {object} [ctx]
   * @returns {Promise<object>} same shape IEvaluator always returns
   * @throws {AIProviderError} only if BOTH primary and fallback fail
   */
  async evaluate(habitUpdate, ctx) {
    try {
      return await this.#primary.evaluate(habitUpdate, ctx);
    } catch (error) {
      this.#logger?.warn(
        'Primary evaluator failed — falling back. If this fires often, the fallback rate is ' +
        'eating the latency win this provider swap was for — check logs for a pattern.',
        { primary: this.#primary.getName(), fallback: this.#fallback.getName(), errorMessage: error.message }
      );
      return this.#fallback.evaluate(habitUpdate, ctx);
    }
  }

  // ── IHealthCheckable ────────────────────────────────────────────────────────

  /**
   * Healthy if EITHER provider is reachable — a healthy fallback still
   * means real requests will succeed (just slower). Never throws, per the
   * IHealthCheckable contract.
   * @returns {Promise<boolean>}
   */
  async isHealthy() {
    const [primaryOk, fallbackOk] = await Promise.all([
      this.#primary.isHealthy().catch(() => false),
      this.#fallback.isHealthy().catch(() => false),
    ]);
    return primaryOk || fallbackOk;
  }
}

module.exports = { FallbackEvaluator };
