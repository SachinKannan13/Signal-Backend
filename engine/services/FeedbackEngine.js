'use strict';

const { FeedbackFallback } = require('../domain/constants/Labels');

/**
 * FeedbackEngine — Validation + fallback policy for the feedback note.
 *
 * V3 RESTRUCTURE:
 *  Feedback is now produced by the combined evaluation call (generation 1),
 *  so this engine no longer owns a provider call. It is the single place
 *  that decides whether a feedback string is usable and which fallback
 *  applies when it is not.
 */
class FeedbackEngine {

  /** Target length the prompt asks for (upper bound of 18-25 words). */
  static MAX_WORDS = 25;

  /** Absolute ceiling — compact() trims anything beyond this. */
  static HARD_CAP_WORDS = 30;

  /** Ceiling when a reflection clause is allowed (previous feedback exists). */
  static HARD_CAP_WORDS_WITH_REFLECTION = 40;

  #logger;

  constructor(logger) {
    this.#logger = logger;
  }

  /**
   * Enforces the short-feedback guarantee (18-25 word target).
   *  - Within the hard cap → returned as-is.
   *  - Over the cap → cut at the last full sentence that fits;
   *    if no sentence fits, hard-truncate at the cap with an ellipsis.
   *
   * @param {string} text
   * @returns {string}
   */
  compact(text, { withReflection = false } = {}) {
    const cap = withReflection
      ? FeedbackEngine.HARD_CAP_WORDS_WITH_REFLECTION
      : FeedbackEngine.HARD_CAP_WORDS;

    const trimmed = String(text ?? '').trim();
    const words = trimmed.split(/\s+/).filter(Boolean);

    if (words.length <= cap) {
      return trimmed;
    }

    this.#logger.warn('Feedback over hard cap — compacting', {
      words: words.length,
      cap,
    });

    const sentences = trimmed.split(/(?<=[.!?])\s+/);
    let out = '';
    let count = 0;
    for (const sentence of sentences) {
      const sentenceWords = sentence.split(/\s+/).filter(Boolean).length;
      if (count + sentenceWords > cap) break;
      out = out ? `${out} ${sentence}` : sentence;
      count += sentenceWords;
    }
    if (out) return out;

    return words.slice(0, cap).join(' ') + '…';
  }

  /**
   * A feedback string is valid when it is a non-empty string that is not
   * a leaked JSON payload.
   * @param {*} text
   * @returns {boolean}
   */
  validateFeedback(text) {
    if (typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return false;
    return true;
  }

  /**
   * @param {Error} [error]
   * @returns {string} fallback feedback text
   */
  getFallback(error) {
    if (error?.code === 'AI_PROVIDER_ERROR') {
      return FeedbackFallback.MODEL_ERROR;
    }
    return FeedbackFallback.EVAL_FAILED;
  }
}

module.exports = { FeedbackEngine };
