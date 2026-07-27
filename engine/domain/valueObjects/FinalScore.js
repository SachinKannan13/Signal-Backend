// backend/domain/valueObjects/FinalScore.js

'use strict';

const { ScoreThresholds } = require('../constants/ScoreThresholds');

/**
 * FinalScore — Computed weighted final score value object.
 *
 * FORMULA (V2 — UVS is 0–100, final score reported on 0–10 scale):
 *   raw = (uvScore.value / UVS_MAX * UVS_WEIGHT) + (eqScore.value / EQS_MAX * EQS_WEIGHT)
 *       = (uvs/100 * 5) + (eqs/3 * 5)
 *   Each layer contributes 0–5; total 0–10. Validity and execution are co-equal.
 *
 * SUSPECT CAP:
 *   If uvScore.isSuspect() (UVS < 50) → raw = Math.min(raw, SUSPECT_SCORE_CAP = 4.5)
 *   This prevents a low-validity update from receiving a high final score
 *   even if the EQS component inflates it.
 *
 * EXAMPLES (V2 scale):
 *   A: UVS=90, EQS=3 → (0.9*5)+(1*5)      = 4.5+5.0 = 9.5  (not suspect)
 *   B: UVS=40, EQS=3 → (0.4*5)+(1*5)      = 2.0+5.0 = 7.0  → capped → 4.5
 *   C: UVS=80, EQS=1 → (0.8*5)+(0.33*5)   = 4.0+1.7 = 5.7  (not suspect)
 *   D: UVS=0,  EQS=0 → 0.0+0.0            = 0.0
 *
 * CHANGE FROM TASK 4 PRE-BUILD:
 *   - Was: constructor(rawNumber) — stored a pre-computed number
 *   - Now: constructor(uvScore, eqScore) — owns the formula itself
 *   - Formula and SUSPECT cap live here, not in HabitScorer
 */
class FinalScore {
  #value;

  /**
   * @param {UVScore} uvScore - Validity score value object
   * @param {EQScore} eqScore - Quality score value object
   */
  constructor(uvScore, eqScore) {
    let raw = ((uvScore.value / ScoreThresholds.UVS_MAX) * ScoreThresholds.UVS_WEIGHT) +
              ((eqScore.value / ScoreThresholds.EQS_MAX) * ScoreThresholds.EQS_WEIGHT);

    // SUSPECT cap: low-validity updates cannot score above 4.5
    if (uvScore.isSuspect()) {
      raw = Math.min(raw, ScoreThresholds.SUSPECT_SCORE_CAP);
    }

    // toFixed(1) → one decimal place, then Number() strips trailing zeros
    this.#value = Number(raw.toFixed(1));
    Object.freeze(this);
  }

  /** @returns {number} Final score rounded to 1 decimal place */
  get value() { return this.#value; }

  /**
   * True when this score meets the high-quality threshold.
   * Used by EvaluationResult.isHighQuality().
   * @returns {boolean}
   */
  isHighQuality() {
    return this.#value >= ScoreThresholds.HIGH_QUALITY_SCORE_THRESHOLD;
  }

  /**
   * Canonical zero — UVScore(0) + EQScore(0) = FinalScore(0).
   * Used by Null Object factory methods in EvaluationResult.
   */
  static zero() {
    // Lazy require to avoid circular dependency at module load time
    const { UVScore } = require('./UVScore');
    const { EQScore } = require('./EQScore');
    return new FinalScore(UVScore.zero(), EQScore.zero());
  }

  toString() { return `FinalScore(${this.#value})`; }
}

module.exports = { FinalScore };