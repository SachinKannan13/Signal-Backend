// backend/interfaces/IHealthCheckable.js

'use strict';

/**
 * IHealthCheckable — Contract for any component that can report its health.
 *
 * IMPLEMENTORS:
 *  - OpenRouterProvider  (pings the API to confirm reachability)
 *
 * NOT IMPLEMENTED BY:
 *  - MockProvider        (test doubles do not need health checks)
 *  This is exactly why IHealthCheckable is separate from IEvaluator.
 *
 * CONTRACT:
 *  isHealthy() must:
 *  - Return a Promise<boolean>
 *  - NEVER throw — catch all errors internally, return false instead
 *  - Return true  → provider is reachable and responding correctly
 *  - Return false → provider is unreachable, rate-limited, or erroring
 *
 * NEVER THROW RULE:
 *  The /health route calls isHealthy() and expects a boolean.
 *  A throw from isHealthy() would crash the health endpoint itself,
 *  which defeats the purpose of a health check.
 *
 * USAGE:
 *  // health.js route:
 *  const healthy = await provider.isHealthy();  // always boolean
 *  res.json({ status: healthy ? 'ok' : 'degraded' });
 */
class IHealthCheckable {
  /**
   * Checks whether this component is operational.
   *
   * @returns {Promise<boolean>} true = healthy, false = degraded
   *   Never throws — catches all internal errors and returns false.
   */
  async isHealthy() {
    throw new Error(
      `${this.constructor.name} must implement isHealthy()`
    );
  }
}

module.exports = { IHealthCheckable };