// backend/domain/valueObjects/RepetitionResult.js

'use strict';

const { RepetitionFlag } = require('../constants/Labels');
const { DomainError }    = require('../../errors');

/**
 * RepetitionResult — Result of similarity analysis value object.
 *
 * Holds three pieces of the RepetitionAnalyzer's output:
 *   flag   — classification (NONE / POSSIBLE_REPEAT / REPEAT)
 *   score  — raw similarity score 0–1
 *   reason — human-readable explanation for logging/output
 *
 * RULES:
 *  - Immutable: Object.freeze() + no setters.
 *  - flag must be a known RepetitionFlag value.
 *  - isRepeat() is true for BOTH POSSIBLE_REPEAT and REPEAT —
 *    any non-NONE flag means some repetition was detected.
 *  - RepetitionResult.empty() is the Null Object for "no repetition".
 *
 * CHANGE FROM TASK 4 PRE-BUILD:
 *  - Was: constructor(flag, similarity) — positional args
 *  - Now: constructor({ flag, score, reason }) — named object
 *  - Was: isRepeat() → flag === REPEAT only
 *  - Now: isRepeat() → flag !== NONE (both POSSIBLE and REPEAT qualify)
 *  - Was: .none() static factory
 *  - Now: .empty() static factory
 */
class RepetitionResult {
  #flag;
  #score;
  #reason;

  /**
   * @param {object} params
   * @param {string} params.flag   - Must be a RepetitionFlag value
   * @param {number} params.score  - Raw similarity score 0–1
   * @param {string} params.reason - Human-readable explanation
   * @throws {DomainError} if flag is not a known RepetitionFlag value
   */
  constructor({ flag, score, reason }) {
    const validFlags = Object.values(RepetitionFlag);
    if (!validFlags.includes(flag)) {
      throw new DomainError(
        `RepetitionResult flag must be one of [${validFlags.join(', ')}], got "${flag}"`
      );
    }

    this.#flag   = flag;
    this.#score  = Number(score)  || 0;
    this.#reason = String(reason) || '';

    Object.freeze(this);
  }

  /** @returns {string} One of RepetitionFlag values */
  get flag() { return this.#flag; }

  /** @returns {number} Raw similarity score 0–1 */
  get score() { return this.#score; }

  /** @returns {string} Human-readable reason */
  get reason() { return this.#reason; }

  /**
   * True when ANY repetition was detected — flag is not NONE.
   * Covers both POSSIBLE_REPEAT and REPEAT cases.
   * Callers do not need to check the flag string directly.
   * @returns {boolean}
   */
  isRepeat() {
    return this.#flag !== RepetitionFlag.NONE;
  }

  /**
   * True only for confirmed exact repeats.
   * @returns {boolean}
   */
  isExactRepeat() {
    return this.#flag === RepetitionFlag.REPEAT;
  }

  /**
   * True only for possible (warning-zone) repeats.
   * @returns {boolean}
   */
  isPossibleRepeat() {
    return this.#flag === RepetitionFlag.POSSIBLE_REPEAT;
  }

  /**
   * Null Object factory — no repetition detected.
   * Used when RepetitionAnalyzer finds no history or no match.
   * @returns {RepetitionResult}
   */
  static empty() {
    return new RepetitionResult({
      flag:   RepetitionFlag.NONE,
      score:  0,
      reason: 'No repetition detected',
    });
  }

  toString() {
    return `RepetitionResult(flag=${this.#flag}, score=${this.#score})`;
  }
}

module.exports = { RepetitionResult };