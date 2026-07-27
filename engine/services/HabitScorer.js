// backend/services/HabitScorer.js

'use strict';

const { ScoreThresholds } = require('../domain/constants/ScoreThresholds');
const { QualityLabel }    = require('../domain/constants/Labels');
const { TextNormalizer }  = require('./TextNormalizer');
const { RedFlagAnalyzer } = require('./RedFlagAnalyzer');

/**
 * HabitScorer — Orchestrates score computation and batch analytics.
 *
 * RESPONSIBILITIES:
 *  1. score()               → delegate single-item scoring to injected strategy
 *  2. computeBatchSummary() → aggregate statistics across all results
 *  3. computeUserAverages() → group final scores by participant
 *  4. attachUserAverages()  → mutate output DTOs to include per-user avg
 *
 * PATTERN: Strategy
 *  scoringStrategy is injected — HabitScorer never knows if it's
 *  WeightedScoringStrategy or LinearScoringStrategy.
 *  Changing the formula = one line change in PipelineFactory.
 *
 * RULES:
 *  - No hardcoded numbers — all thresholds from ScoreThresholds.
 *  - scoringStrategy and logger both injected via constructor.
 *  - computeBatchSummary() handles empty array without crash.
 *  - attachUserAverages() operates on mutable DTO-shaped plain objects.
 *
 * LAYER: Services — depends on interfaces + domain constants only.
 */
class HabitScorer {
  #scoringStrategy;
  #logger;

  /**
   * @param {IScoringStrategy} scoringStrategy - Injected scoring strategy
   * @param {Logger}           logger          - Injected logger
   */
  constructor(scoringStrategy, logger) {
    this.#scoringStrategy = scoringStrategy;
    this.#logger          = logger;
  }

  // ── Scoring ─────────────────────────────────────────────────────────────────

  /**
   * Computes a FinalScore from UVScore and EQScore via the injected strategy.
   * Delegates entirely — no formula knowledge lives here.
   *
   * @param {UVScore} uvScore
   * @param {EQScore} eqScore
   * @returns {FinalScore}
   */
  score(uvScore, eqScore) {
    return this.#scoringStrategy.calculate(uvScore, eqScore);
  }

  // ── Batch Analytics ─────────────────────────────────────────────────────────

  /**
   * Computes aggregate statistics across all EvaluationResult entities in a batch.
   *
   * Uses toSummaryContribution() on each result — HabitScorer never reaches
   * into private entity fields directly.
   *
   * HIGH QUALITY = qualityLabel === QualityLabel.HIGH (EQS=3), per PDF §15.
   * This is intentionally NOT finalScore >= threshold (that was G1 gap).
   *
   * HANDLES: empty array → returns zero-value summary, no crash.
   *
   * @param {EvaluationResult[]} results
   * @returns {{
   *   total:               number,
   *   highQualityCount:    number,
   *   highQualityPercent:  number,
   *   averageScore:        number,
   *   suspectCount:        number,
   *   suspectPercent:      number,
   * }}
   */
  computeBatchSummary(results) {
    if (!results || results.length === 0) {
      return {
        total:              0,
        highQualityCount:   0,
        highQualityPercent: 0,
        averageScore:       0,
        suspectCount:       0,
        suspectPercent:     0,
      };
    }

    let totalScore      = 0;
    let highQualityCount = 0;
    let suspectCount    = 0;

    for (const result of results) {
      const { score, isSuspect } = result.toSummaryContribution();

      totalScore += score;

      if (result.qualityLabel === QualityLabel.HIGH) {
        highQualityCount++;
      }

      if (isSuspect) {
        suspectCount++;
      }
    }

    const total        = results.length;
    const averageScore = Number((totalScore / total).toFixed(2));

    return {
      total,
      highQualityCount,
      highQualityPercent: Number(((highQualityCount / total) * 100).toFixed(1)),
      averageScore,
      suspectCount,
      suspectPercent:    Number(((suspectCount / total) * 100).toFixed(1)),
    };
  }

  /**
   * Groups final scores by participant and computes per-user averages.
   *
   * Uses habitUpdate.toUserKey() — never accesses entity name directly.
   * Returns a Map so lookup is O(1) when attaching averages.
   *
   * @param {EvaluationResult[]} results
   * @returns {Map<string, number>} userKey → average final score (2dp)
   */
  computeUserAverages(results) {
    if (!results || results.length === 0) return new Map();

    // Group scores by userKey
    const groups = new Map(); // userKey → number[]

    for (const result of results) {
      const userKey = result.habitUpdate.toUserKey();
      const score   = result.finalScore.value;

      if (!groups.has(userKey)) {
        groups.set(userKey, []);
      }
      groups.get(userKey).push(score);
    }

    // Compute average per user
    const averages = new Map();
    for (const [userKey, scores] of groups) {
      const avg = scores.reduce((sum, s) => sum + s, 0) / scores.length;
      averages.set(userKey, Number(avg.toFixed(2)));
    }

    return averages;
  }

  /**
   * Runs the §14 red-flag layer across all results, grouped by user.
   *
   * Delegates pattern detection to RedFlagAnalyzer — HabitScorer only
   * handles grouping (same logic as computeUserAverages).
   *
   * @param {EvaluationResult[]} results
   * @returns {Map<string, string[]>} userKey → array of RedFlag constants
   *   Only users WITH flags are included; users with no flags are omitted.
   */
  computeUserRedFlags(results) {
    if (!results?.length) return new Map();

    // Group results by user — reuses the same key as computeUserAverages
    const groups = new Map();
    for (const result of results) {
      const userKey = result.habitUpdate.toUserKey();
      if (!groups.has(userKey)) groups.set(userKey, []);
      groups.get(userKey).push(result);
    }

    // Analyse each user independently
    const redFlagMap = new Map();
    for (const [userKey, userResults] of groups) {
      const flags = RedFlagAnalyzer.analyzeUser(userResults);
      if (flags.length > 0) {
        redFlagMap.set(userKey, flags);
      }
    }

    return redFlagMap;
  }

  /**
   * Attaches per-user average scores to an array of mutable output objects.
   *
   * Operates on plain objects (EvaluationResultDTO shape) with:
   *  - A name identifier field (tries 'Name' then 'name')
   *  - A mutable 'AvgScore' field to set
   *
   * Uses computeUserAverages() internally — never duplicates grouping logic.
   * Mutates the objects in place (DTOs are intentionally mutable).
   *
   * @param {EvaluationResult[]} entityResults  - Source entities for computing averages
   * @param {object[]}           outputObjects  - Mutable DTOs to receive AvgScore
   * @returns {void}
   */
  attachUserAverages(entityResults, outputObjects) {
    if (!entityResults?.length || !outputObjects?.length) return;

    const averages = this.computeUserAverages(entityResults);

    for (const obj of outputObjects) {
      // Support both DTO casing conventions
      const rawName = obj.Name ?? obj.name ?? '';
      const userKey = TextNormalizer.toUserKey(rawName);

      const avg = averages.get(userKey) ?? 0;
      obj.AvgScore = avg;
    }
  }
}

module.exports = { HabitScorer };
