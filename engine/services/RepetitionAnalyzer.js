// backend/services/RepetitionAnalyzer.js

'use strict';

const { RepetitionResult }  = require('../domain/valueObjects/RepetitionResult');
const { RepetitionFlag }    = require('../domain/constants/Labels');
const { ScoreThresholds }   = require('../domain/constants/ScoreThresholds');

/**
 * RepetitionAnalyzer — Detects repeated or recycled habit update submissions.
 *
 * STRATEGY:
 *  1. Exact text match on same task    → REPEAT (score 1.0)
 *  2. Exact text match across all user submissions → REPEAT (score 1.0)
 *  3. Jaccard similarity on task history  ≥ 0.9   → REPEAT
 *  4. Jaccard similarity on user history  ≥ 0.9   → REPEAT
 *  5. Any similarity                      ≥ 0.75  → POSSIBLE_REPEAT
 *  6. No match                                    → NONE (empty())
 *
 * HISTORY MAP SHAPE:
 *  Map {
 *    userKey: {
 *      tasks:        Map { taskKey: { normalizedTexts: string[], tokenSets: Set[] } },
 *      allTexts:     string[],
 *      allTokenSets: Set[],
 *    }
 *  }
 *
 * RULES:
 *  - TextNormalizer injected — no direct import of static class.
 *  - History Map created externally via createHistory() — analyzer is stateless.
 *  - record() must be called AFTER analyze() — never before.
 *  - Logger injected — never imported directly.
 *
 * LAYER: Services — depends on domain value objects + constants only.
 */
class RepetitionAnalyzer {
  #textNormalizer;
  #logger;

  /**
   * @param {TextNormalizer|typeof TextNormalizer} textNormalizer - Static utility class
   * @param {Logger} logger - Injected logger
   */
  constructor(textNormalizer, logger) {
    this.#textNormalizer = textNormalizer;
    this.#logger         = logger;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Creates a fresh, empty history Map.
   * Each pipeline job gets its own history — never shared between jobs.
   *
   * @returns {Map}
   */
  createHistory() {
    return new Map();
  }

  /**
   * Analyzes a habit update for repetition against accumulated history.
   *
   * @param {HabitUpdate} habitUpdate
   * @param {Map}         history - Created by createHistory(), populated by record()
   * @returns {RepetitionResult}
   */
  analyze(habitUpdate, history) {
    // Rule: empty updates cannot be repeats
    if (habitUpdate.isEmpty()) {
      return RepetitionResult.empty();
    }

    const text           = habitUpdate.textUpdate;
    const normalizedText = this.#textNormalizer.normalize(text);
    const tokens         = this.#textNormalizer.tokenize(text);

    const userKey = this.#textNormalizer.toUserKey(habitUpdate.name);
    const taskKey = this.#textNormalizer.toTaskKey({
      programName:     habitUpdate.programName,
      taskName:        habitUpdate.taskName,
      taskDescription: habitUpdate.taskDescription,
    });

    const userHistory = history.get(userKey);

    // No history for this user yet — nothing to compare against
    if (!userHistory) {
      return RepetitionResult.empty();
    }

    const taskHistory = userHistory.tasks.get(taskKey);

    // ── Step 1: Exact match — same task ──────────────────────────────────────
    if (taskHistory) {
      for (const prevNormalized of taskHistory.normalizedTexts) {
        if (prevNormalized === normalizedText) {
          this.#logger.debug(
            `[RepetitionAnalyzer] Exact task repeat for user="${userKey}" task="${taskKey}"`
          );
          return new RepetitionResult({
            flag:   RepetitionFlag.REPEAT,
            score:  1.0,
            reason: 'Exact repeat detected for this specific task',
          });
        }
      }
    }

    // ── Step 2: Exact match — across all user submissions ────────────────────
    for (const prevNormalized of userHistory.allTexts) {
      if (prevNormalized === normalizedText) {
        this.#logger.debug(
          `[RepetitionAnalyzer] Exact cross-task repeat for user="${userKey}"`
        );
        return new RepetitionResult({
          flag:   RepetitionFlag.REPEAT,
          score:  1.0,
          reason: 'Exact repeat detected across user submissions',
        });
      }
    }

    // ── Steps 3 & 4: Jaccard similarity ──────────────────────────────────────
    let maxSimilarity = 0;

    // Task-scoped similarity
    if (taskHistory) {
      for (const prevTokens of taskHistory.tokenSets) {
        const sim = this.#textNormalizer.jaccardSimilarity(tokens, prevTokens);
        if (sim > maxSimilarity) maxSimilarity = sim;
      }
    }

    // User-wide similarity
    for (const prevTokens of userHistory.allTokenSets) {
      const sim = this.#textNormalizer.jaccardSimilarity(tokens, prevTokens);
      if (sim > maxSimilarity) maxSimilarity = sim;
    }

    // ── Steps 5 & 6: Apply thresholds ────────────────────────────────────────
    if (maxSimilarity >= ScoreThresholds.EXACT_REPEAT_SIMILARITY) {
      return new RepetitionResult({
        flag:   RepetitionFlag.REPEAT,
        score:  maxSimilarity,
        reason: `High similarity detected: ${(maxSimilarity * 100).toFixed(0)}%`,
      });
    }

    if (maxSimilarity >= ScoreThresholds.POSSIBLE_REPEAT_SIMILARITY) {
      return new RepetitionResult({
        flag:   RepetitionFlag.POSSIBLE_REPEAT,
        score:  maxSimilarity,
        reason: `Possible repeat: ${(maxSimilarity * 100).toFixed(0)}% similarity to previous submission`,
      });
    }

    return RepetitionResult.empty();
  }

  /**
   * Records a habit update into the history Map AFTER analysis.
   *
   * Stores normalized text (for exact-match) and token sets (for Jaccard)
   * under both the task-scoped key and the user-wide history.
   *
   * MUST be called after analyze() — recording before analyzing would
   * cause the submission to match itself.
   *
   * @param {HabitUpdate} habitUpdate
   * @param {Map}         history
   * @returns {void}
   */
  record(habitUpdate, history) {
    // Never record empty updates — they cannot be compared
    if (habitUpdate.isEmpty()) return;

    const text           = habitUpdate.textUpdate;
    const normalizedText = this.#textNormalizer.normalize(text);
    const tokens         = this.#textNormalizer.tokenize(text);

    const userKey = this.#textNormalizer.toUserKey(habitUpdate.name);
    const taskKey = this.#textNormalizer.toTaskKey({
      programName:     habitUpdate.programName,
      taskName:        habitUpdate.taskName,
      taskDescription: habitUpdate.taskDescription,
    });

    // Initialize user entry if first submission from this user
    if (!history.has(userKey)) {
      history.set(userKey, {
        tasks:        new Map(),
        allTexts:     [],
        allTokenSets: [],
      });
    }

    const userHistory = history.get(userKey);

    // Initialize task entry if first submission for this task
    if (!userHistory.tasks.has(taskKey)) {
      userHistory.tasks.set(taskKey, {
        normalizedTexts: [],
        tokenSets:       [],
      });
    }

    const taskHistory = userHistory.tasks.get(taskKey);

    // Store under task-scoped history
    taskHistory.normalizedTexts.push(normalizedText);
    taskHistory.tokenSets.push(tokens);

    // Store under user-wide history
    userHistory.allTexts.push(normalizedText);
    userHistory.allTokenSets.push(tokens);
  }
}

module.exports = { RepetitionAnalyzer };