// backend/services/RedFlagAnalyzer.js

'use strict';

const { RedFlag } = require('../domain/constants/Labels');

/**
 * RedFlagAnalyzer — Detects behavioural anti-patterns per user (PDF §14).
 *
 * PATTERN: Static utility (no state, no constructor dependencies).
 *
 * RULES:
 *  - Operates on an array of EvaluationResult entities for ONE user.
 *  - Requires at least MIN_SUBMISSIONS results before any flag fires
 *    (avoids false positives on new participants with 1-2 rows).
 *  - Returns a string[] of RedFlag constants — empty array = no issues.
 *  - Never throws; malformed results are skipped silently.
 *
 * THREE FLAGS (PDF §14):
 *
 *  FAKE_CONSISTENCY     → Participant writes detailed updates (High UVS ≥75)
 *                         but never demonstrates real execution (Low EQS ≤1).
 *                         Fires when ≥ FAKE_CONSISTENCY_THRESHOLD such submissions.
 *
 *  NO_BEHAVIOUR_CHANGE  → EQS is consistently low (≤1) across most submissions,
 *                         suggesting no genuine habit development over time.
 *                         Fires when ≥ NO_CHANGE_RATIO of submissions have EQS ≤ 1.
 *
 *  MECHANICAL_HABITS    → Participant always describes action/process but never
 *                         any result, finding, or change (outcome=0 every time).
 *                         Fires when outcome=0 across ALL submissions.
 *
 * LAYER: Services — reads EvaluationResult entity properties only.
 */
class RedFlagAnalyzer {

  // ── Thresholds ───────────────────────────────────────────────────────────────

  /** Minimum submissions before any flag fires — avoids penalising new users */
  static MIN_SUBMISSIONS = 3;

  /** Minimum count of High-UVS+Low-EQS rows to fire FAKE_CONSISTENCY */
  static FAKE_CONSISTENCY_THRESHOLD = 3;

  /** Fraction of submissions with EQS ≤ 1 that triggers NO_BEHAVIOUR_CHANGE */
  static NO_CHANGE_RATIO = 0.75;

  /** UVS band boundary — 'High UVS' = at or above GOOD threshold (75) */
  static HIGH_UVS_MIN = 75;

  /** EQS cutoff — 'Low EQS' = at or below 1 (Mechanical execution) */
  static LOW_EQS_MAX = 1;

  // ── Public API ───────────────────────────────────────────────────────────────

  /**
   * Analyses a single user's evaluation results and returns any red flags.
   *
   * @param {EvaluationResult[]} userResults - All results for ONE user, in order
   * @returns {string[]} Array of RedFlag constant strings (may be empty)
   */
  static analyzeUser(userResults) {
    if (!userResults?.length || userResults.length < RedFlagAnalyzer.MIN_SUBMISSIONS) {
      return [];
    }

    const n     = userResults.length;
    const flags = new Set();

    // ── Flag 1: FAKE_CONSISTENCY ──────────────────────────────────────────────
    // High UVS (looks valid) but Low EQS (no real execution quality) repeatedly.
    const fakeConsistencyCount = userResults.filter(r => {
      try {
        return r.uvScore.value >= RedFlagAnalyzer.HIGH_UVS_MIN
            && r.eqScore.value <= RedFlagAnalyzer.LOW_EQS_MAX;
      } catch { return false; }
    }).length;

    if (fakeConsistencyCount >= RedFlagAnalyzer.FAKE_CONSISTENCY_THRESHOLD) {
      flags.add(RedFlag.FAKE_CONSISTENCY);
    }

    // ── Flag 2: NO_BEHAVIOUR_CHANGE ───────────────────────────────────────────
    // EQS ≤ 1 on ≥75% of submissions — pattern of low quality across the board.
    const lowEqsCount = userResults.filter(r => {
      try { return r.eqScore.value <= RedFlagAnalyzer.LOW_EQS_MAX; }
      catch { return false; }
    }).length;

    if (lowEqsCount / n >= RedFlagAnalyzer.NO_CHANGE_RATIO) {
      flags.add(RedFlag.NO_BEHAVIOUR_CHANGE);
    }

    // ── Flag 3: MECHANICAL_HABITS ─────────────────────────────────────────────
    // outcome=0 on every single submission — high activity but never any result.
    const noOutcomeCount = userResults.filter(r => {
      try { return r.eqScore.outcome === 0; }
      catch { return false; }
    }).length;

    if (noOutcomeCount === n) {
      flags.add(RedFlag.MECHANICAL_HABITS);
    }

    return [...flags];
  }
}

module.exports = { RedFlagAnalyzer };
