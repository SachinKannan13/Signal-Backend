// backend/interfaces/IScoringStrategy.js

'use strict';

/**
 * IScoringStrategy — Contract for any algorithm that computes a final score.
 *
 * IMPLEMENTORS:
 *  - WeightedScoringStrategy  (current formula: UVS*0.6 + EQS/3*4)
 *  - LinearScoringStrategy    (alternative: equal weighting)
 *
 * CONTRACT:
 *  calculate(uvScore, eqScore) must:
 *  - Accept UVScore and EQScore value objects (not raw numbers)
 *  - Return a number in range 0–10
 *  - Be deterministic — same inputs always produce same output
 *  - Be synchronous (no async, no I/O)
 *  - Never return null or undefined — return 0 for degenerate cases
 *
 * WHY A STRATEGY:
 *  The scoring formula is a business rule that WILL change.
 *  Different programs may need different weighting.
 *  Swapping the formula means injecting a different strategy —
 *  HabitScorer never changes, the strategy changes.
 *
 * USAGE:
 *  class HabitScorer {
 *    constructor(scoringStrategy) {   // receives IScoringStrategy
 *      this.#strategy = scoringStrategy;
 *    }
 *    score(uvScore, eqScore) {
 *      return this.#strategy.calculate(uvScore, eqScore);
 *    }
 *  }
 */
class IScoringStrategy {
  /**
   * Computes a final score from validity and quality scores.
   *
   * @param {UVScore} uvScore  - Update validity score value object (0–10)
   * @param {EQScore} eqScore  - Execution quality score value object (0–3)
   * @returns {number}         - Final score, range 0–10
   */
  calculate(uvScore, eqScore) {
    throw new Error(
      `${this.constructor.name} must implement calculate(uvScore, eqScore)`
    );
  }
}

module.exports = { IScoringStrategy };