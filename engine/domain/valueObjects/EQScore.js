// backend/domain/valueObjects/EQScore.js

'use strict';

const { ScoreThresholds } = require('../constants/ScoreThresholds');
const { QualityLabel }    = require('../constants/Labels');

/**
 * EQScore — Execution Quality Score value object.
 *
 * Built from three binary AI-assessed components:
 *   action  — Did the participant actually DO the habit? (0 or 1)
 *   process — Did they follow the correct process?       (0 or 1)
 *   outcome — Did they achieve a meaningful outcome?     (0 or 1)
 *
 * CAPPING RULES (enforced in constructor — business rules live here):
 *   Base score = action + process + outcome (0–3)
 *   If action  === 0 → cap score at 1
 *     (No action = no credit for process/outcome beyond 1)
 *   If outcome === 0 → cap score at 2
 *     (No outcome = cannot achieve top score of 3)
 *   Both caps apply independently — lowest wins.
 *
 * SCORING EXAMPLES:
 *   action=1, process=1, outcome=1 → 3 (HIGH)
 *   action=1, process=1, outcome=0 → min(2, 2) = 2 (BASIC)
 *   action=0, process=1, outcome=1 → min(2, 1) = 1 (MECHANICAL)
 *   action=1, process=0, outcome=0 → min(1, 2) = 1 (MECHANICAL)
 *   action=0, process=0, outcome=0 → min(0, 1) = 0 (MECHANICAL)
 *
 * CHANGE FROM TASK 4 PRE-BUILD:
 *   - Was: constructor(rawNumber) — single numeric input
 *   - Now: constructor({ action, process, outcome }) — three binary inputs
 *   - Now owns qualityLabel getter
 */
class EQScore {
  #action;
  #process;
  #outcome;
  #value;

  /**
   * @param {object} params
   * @param {number} params.action  - 1 if action was taken, else 0
   * @param {number} params.process - 1 if correct process followed, else 0
   * @param {number} params.outcome - 1 if meaningful outcome achieved, else 0
   */
  constructor({ action, process, outcome }) {
    // Coerce to binary — any truthy value becomes 1
    this.#action  = action  === 1 ? 1 : 0;
    this.#process = process === 1 ? 1 : 0;
    this.#outcome = outcome === 1 ? 1 : 0;

    // Base sum
    let eqs = this.#action + this.#process + this.#outcome;

    // Cap rules — applied independently
    if (this.#action  === 0) eqs = Math.min(eqs, 1);
    if (this.#outcome === 0) eqs = Math.min(eqs, 2);

    this.#value = eqs;
    Object.freeze(this);
  }

  /** @returns {number} Computed EQS value 0–3 */
  get value() { return this.#value; }

  /** @returns {number} Raw action component (0 or 1) */
  get action()  { return this.#action;  }

  /** @returns {number} Raw process component (0 or 1) */
  get process() { return this.#process; }

  /** @returns {number} Raw outcome component (0 or 1) */
  get outcome() { return this.#outcome; }

  /**
   * Classifies this score into a QualityLabel.
   * EQS=3 → HIGH, EQS=2 → BASIC, EQS=0 or 1 → MECHANICAL
   * @returns {string} QualityLabel constant
   */
  get qualityLabel() {
    if (this.#value === ScoreThresholds.EQS_MAX) return QualityLabel.HIGH;
    if (this.#value === 2)                       return QualityLabel.BASIC;
    return QualityLabel.MECHANICAL;
  }

  /**
   * Canonical zero — all three components are 0.
   * Used by Null Object factory methods in EvaluationResult.
   */
  static zero() {
    return new EQScore({ action: 0, process: 0, outcome: 0 });
  }

  toString() {
    return `EQScore(value=${this.#value}, action=${this.#action}, process=${this.#process}, outcome=${this.#outcome})`;
  }
}

module.exports = { EQScore };