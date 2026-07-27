// backend/domain/valueObjects/UVScore.js

'use strict';

const { ScoreThresholds } = require('../constants/ScoreThresholds');
const { ValidityLabel }   = require('../constants/Labels');

/**
 * UVScore — Update Validity Score value object.
 *
 * Represents the AI-assigned score for how valid/detailed
 * a habit update is. Range: 0–100 (four pillars × 25), clamped in constructor.
 *
 * RULES:
 *  - Clamps to 0–UVS_MAX (100) — never throws on raw AI output that is
 *    slightly out of range. The AI might return 100.2 — clamp it.
 *  - Immutable: Object.freeze() + private #field. No setter ever.
 *  - Owns its own classification logic via validityLabel getter.
 *  - isSuspect() is used by FinalScore to decide whether to cap.
 *
 * CHANGE FROM TASK 4 PRE-BUILD:
 *  - Was: throws DomainError on out-of-range
 *  - Now: clamps to 0–100 — raw AI values are untrusted floats
 */
class UVScore {
  #value;

  /**
   * @param {number|string} rawValue - Raw AI output. Clamped to 0–UVS_MAX.
   *   Non-numeric input coerces to 0 via `|| 0`.
   */
  constructor(rawValue) {
    this.#value = Math.max(
      0,
      Math.min(
        ScoreThresholds.UVS_MAX,
        Number(rawValue) || 0
      )
    );
    Object.freeze(this);
  }

  /** @returns {number} Clamped 0–100 value */
  get value() { return this.#value; }

  /**
   * Classifies this score into a ValidityLabel.
   * All thresholds from ScoreThresholds — no magic numbers.
   *
   * >= UVS_GOOD_MIN (75)        → GOOD
   * >= UVS_NEEDS_DETAIL_MIN (50) → NEEDS DETAIL
   * < UVS_NEEDS_DETAIL_MIN      → SUSPECT
   *
   * @returns {string} ValidityLabel constant
   */
  get validityLabel() {
    const v = this.#value;
    if (v >= ScoreThresholds.UVS_GOOD_MIN)         return ValidityLabel.GOOD;
    if (v >= ScoreThresholds.UVS_NEEDS_DETAIL_MIN) return ValidityLabel.NEEDS_DETAIL;
    return ValidityLabel.SUSPECT;
  }

  /**
   * True when this score falls below the NEEDS_DETAIL threshold.
   * Used by FinalScore constructor to decide whether to apply SUSPECT cap.
   * @returns {boolean}
   */
  isSuspect() {
    return this.#value < ScoreThresholds.UVS_NEEDS_DETAIL_MIN;
  }

  /** Canonical zero — used by Null Object factory methods */
  static zero() { return new UVScore(0); }

  toString() { return `UVScore(${this.#value})`; }
}

module.exports = { UVScore };