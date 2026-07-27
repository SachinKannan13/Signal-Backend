// backend/domain/constants/ScoreThresholds.js

'use strict';

/**
 * ScoreThresholds — Single source of truth for every numeric constant
 * used in scoring, repetition detection, and quality classification.
 *
 * RULES:
 *  - No other file hardcodes a number that belongs to business logic.
 *  - Changing a threshold means editing THIS file only.
 *  - Object.freeze() prevents runtime mutation — these are true constants.
 *
 * WHAT EACH CONSTANT CONTROLS:
 *
 *  UVS_MAX                   → Maximum possible UVScore (clamp ceiling)
 *  EQS_MAX                   → Maximum possible EQScore (clamp ceiling)
 *
 *  UVS_GOOD_MIN              → UVScore >= this → ValidityLabel.GOOD
 *  UVS_NEEDS_DETAIL_MIN      → UVScore >= this → ValidityLabel.NEEDS_DETAIL
 *                              UVScore < this  → ValidityLabel.SUSPECT
 *
 *  SUSPECT_SCORE_CAP         → Final score is capped at this value
 *                              when ValidityLabel is SUSPECT
 *
 *  UVS_WEIGHT                → UVScore contribution in final score formula (0–5)
 *  EQS_WEIGHT                → EQScore contribution in final score formula (0–5)
 *                              Formula: (UVS/UVS_MAX * UVS_WEIGHT) + (EQS/EQS_MAX * EQS_WEIGHT)
 *
 *  EXACT_REPEAT_SIMILARITY   → Similarity >= this → RepetitionFlag.REPEAT
 *  POSSIBLE_REPEAT_SIMILARITY→ Similarity >= this → RepetitionFlag.POSSIBLE_REPEAT
 *
 *  HIGH_QUALITY_SCORE_THRESHOLD → Final score >= this → QualityLabel.HIGH
 */
const ScoreThresholds = Object.freeze({

  // ── Score Ceilings ──────────────────────────────────────────────────────────
  UVS_MAX: 100,   // UVS is now 0–100 (four pillars × 25)
  EQS_MAX: 3,

  // ── Validity Classification Thresholds (PDF V2 bands) ───────────────────────
  //   GOOD         75–100
  //   NEEDS DETAIL 50–74
  //   SUSPECT      < 50
  UVS_GOOD_MIN:            75,
  UVS_NEEDS_DETAIL_MIN:    50,
  SUSPECT_SCORE_CAP:       4.5,

  // ── Final Score Formula Weights (0–10 reporting scale, equal layers) ────────
  //   Final = (uvs/100 * UVS_WEIGHT) + (eqs/3 * EQS_WEIGHT)
  //   Each layer contributes 0–5, total 0–10
  UVS_WEIGHT:              5,
  EQS_WEIGHT:              5,

  // ── Repetition Detection Thresholds ────────────────────────────────────────
  EXACT_REPEAT_SIMILARITY:    0.9,
  POSSIBLE_REPEAT_SIMILARITY: 0.75,

  // ── Quality Classification Threshold ───────────────────────────────────────
  HIGH_QUALITY_SCORE_THRESHOLD: 7,

});

module.exports = { ScoreThresholds };