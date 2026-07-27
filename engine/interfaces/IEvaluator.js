// backend/interfaces/IEvaluator.js

'use strict';

/**
 * IEvaluator — Contract for any AI provider that evaluates a habit update.
 *
 * IMPLEMENTORS:
 *  - OpenRouterProvider  (real AI calls via OpenRouter API)
 *  - MockProvider        (deterministic test doubles)
 *
 * CONTRACT:
 *  evaluate(habitUpdate) must:
 *  - Accept a HabitUpdate domain entity
 *  - Return a plain object with EXACTLY this shape:
 *    {
 *      uvs:            number,   // 0–10, update validity score
 *      action:         number,   // 0 or 1, binary component for EQScore
 *      process:        number,   // 0 or 1, binary component for EQScore
 *      outcome:        number,   // 0 or 1, binary component for EQScore
 *      recommendation: string,   // actionable feedback text
 *      tokenUsage:     number,   // tokens consumed (for monitoring)
 *    }
 *  - Throw AIProviderError on any provider failure
 *  - Never return null — throw instead
 *
 * WHAT THIS INTERFACE DOES NOT INCLUDE:
 *  - Health checks → IHealthCheckable (not all providers support it)
 *  - Provider identity → IIdentifiable (separate concern)
 *  This is Interface Segregation (SOLID-I) in practice.
 *
 * USAGE:
 *  class OpenRouterProvider extends IEvaluator { ... }
 *  // Pipeline receives IEvaluator — never imports a concrete provider
 */
class IEvaluator {
  /**
   * Evaluates a single habit update through the AI provider.
   *
   * @param {HabitUpdate} habitUpdate - Domain entity with update details
   * @returns {Promise<{
   *   uvs:            number,
   *   action:         number,
   *   process:        number,
   *   outcome:        number,
   *   recommendation: string,
   *   tokenUsage:     number,
   * }>}
   * @throws {AIProviderError} on provider failure
   */
  async evaluate(habitUpdate) {
    throw new Error(
      `${this.constructor.name} must implement evaluate(habitUpdate)`
    );
  }
}

module.exports = { IEvaluator };