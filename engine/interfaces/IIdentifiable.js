// backend/interfaces/IIdentifiable.js

'use strict';

/**
 * IIdentifiable — Contract for any component that has a string identity.
 *
 * IMPLEMENTORS:
 *  - OpenRouterProvider  → getName() returns 'openrouter'
 *  - MockProvider        → getName() returns 'mock'
 *
 * CONTRACT:
 *  getName() must:
 *  - Return a non-empty string
 *  - Be synchronous (no async)
 *  - Be stable — same instance always returns same name
 *  - Use lowercase-kebab convention: 'openrouter', 'mock', 'gemini-pro'
 *
 * WHY SEPARATE FROM IEvaluator:
 *  A logging system or factory needs to know a provider's name
 *  without calling evaluate(). Interface Segregation means callers
 *  only depend on what they actually need.
 *
 * USAGE:
 *  class OpenRouterProvider extends IEvaluator {  }  ← evaluates
 *  // OpenRouterProvider also implements IIdentifiable separately
 *  // PipelineFactory checks getName() to log which provider is active
 */
class IIdentifiable {
  /**
   * Returns the unique string identifier for this component.
   *
   * @returns {string} Lowercase identifier e.g. 'openrouter', 'mock'
   */
  getName() {
    throw new Error(
      `${this.constructor.name} must implement getName()`
    );
  }
}

module.exports = { IIdentifiable };