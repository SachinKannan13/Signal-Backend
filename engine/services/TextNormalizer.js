// backend/services/TextNormalizer.js

'use strict';

/**
 * TextNormalizer — Static utility for all text normalization operations.
 *
 * RULES:
 *  - All methods are static. Never instantiate this class.
 *  - No state. Same input always produces same output.
 *  - Every text comparison in the system goes through normalize() first.
 *  - RepetitionAnalyzer is the only caller of jaccardSimilarity().
 *  - HabitUpdate.toUserKey() and toTaskKey() delegate to this class
 *    for the actual normalization logic.
 *
 * LAYER: Services — pure functions, zero external dependencies.
 */
class TextNormalizer {

  /**
   * Normalizes a text string for comparison.
   *
   * PIPELINE:
   *  1. Cast to string (never crash on non-string input)
   *  2. Lowercase — "Run" and "run" are identical
   *  3. Strip non-alphanumeric except spaces — removes punctuation/symbols
   *  4. Collapse multiple spaces to single space
   *  5. Trim leading/trailing whitespace
   *
   * EXAMPLES:
   *  "DSA, LAP"     → "dsa lap"
   *  "Morning Run!" → "morning run"
   *  "  Hello   "   → "hello"
   *  ""             → ""
   *  null           → ""
   *
   * @param {*} text - Input to normalize (any type, cast to string)
   * @returns {string} Normalized string
   */
  static normalize(text) {
    return String(text ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, '')   // strip non-alphanumeric except space
      .replace(/\s+/g, ' ')          // collapse multiple spaces
      .trim();
  }

  /**
   * Tokenizes text into a Set of unique normalized words.
   *
   * Normalizes first so tokenization is always based on
   * clean, comparable tokens — never raw input.
   *
   * EXAMPLES:
   *  "Run 5km run"     → Set { 'run', '5km' }  (duplicate 'run' collapsed)
   *  "DSA, LAP"        → Set { 'dsa', 'lap' }
   *  ""                → Set {}                 (empty set)
   *  "   "             → Set {}                 (whitespace only → empty)
   *
   * @param {string} text
   * @returns {Set<string>} Unique normalized tokens
   */
  static tokenize(text) {
    const normalized = TextNormalizer.normalize(text);
    if (!normalized) return new Set();
    return new Set(normalized.split(' ').filter(Boolean));
  }

  /**
   * Computes Jaccard similarity between two token sets.
   *
   * FORMULA:
   *  similarity = |intersection| / |union|
   *
   * EDGE CASES:
   *  - Either set empty → return 0 (no comparison possible)
   *  - Identical sets → return 1
   *  - No overlap → return 0
   *
   * EXAMPLES:
   *  A={run,5km}, B={run,5km}          → 2/2 = 1.0
   *  A={run,5km}, B={run,10km}         → 1/3 = 0.333
   *  A={run},     B={swim}             → 0/2 = 0.0
   *  A={},        B={run}              → 0   (empty guard)
   *
   * @param {Set<string>} setA
   * @param {Set<string>} setB
   * @returns {number} Similarity score 0–1
   */
  static jaccardSimilarity(setA, setB) {
    if (!setA.size || !setB.size) return 0;

    let intersectionCount = 0;
    for (const token of setA) {
      if (setB.has(token)) intersectionCount++;
    }

    // Union = |A| + |B| - |intersection|
    const unionCount = setA.size + setB.size - intersectionCount;

    // unionCount cannot be 0 here because both sets are non-empty
    return intersectionCount / unionCount;
  }

  /**
   * Produces a stable, normalized key for a participant name.
   * Used by RepetitionAnalyzer to key its history Map.
   *
   * Falls back to 'unknown' for empty/whitespace-only names
   * so the Map always has a valid string key.
   *
   * EXAMPLES:
   *  "Alice Smith"  → "alice smith"
   *  "ALICE SMITH"  → "alice smith"
   *  "Alice Smith!" → "alice smith"
   *  ""             → "unknown"
   *  "   "          → "unknown"
   *
   * @param {string} name
   * @returns {string} Normalized name key or 'unknown'
   */
  static toUserKey(name) {
    return TextNormalizer.normalize(name) || 'unknown';
  }

  /**
   * Produces a stable composite key identifying a unique task.
   * Used by RepetitionAnalyzer to scope repetition checks —
   * same update text is only a repeat for the SAME program+task+description.
   *
   * EXAMPLES:
   *  { programName: 'Fitness Pro', taskName: 'Morning Run',
   *    taskDescription: 'Run 5km' }
   *  → "fitness pro|morning run|run 5km"
   *
   * @param {object} params
   * @param {string} params.programName
   * @param {string} params.taskName
   * @param {string} params.taskDescription
   * @returns {string} Pipe-joined normalized composite key
   */
  static toTaskKey({ programName, taskName, taskDescription }) {
    return [
      TextNormalizer.normalize(programName),
      TextNormalizer.normalize(taskName),
      TextNormalizer.normalize(taskDescription),
    ].join('|');
  }
}

module.exports = { TextNormalizer };