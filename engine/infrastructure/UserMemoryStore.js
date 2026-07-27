// backend/infrastructure/UserMemoryStore.js

'use strict';

const fs   = require('fs');
const path = require('path');
const { HabitUpdate } = require('../domain/entities/HabitUpdate');

/**
 * UserMemoryStore — AI Agent Memory System (file-backed, cross-batch).
 *
 * WHY THIS EXISTS (Memory method fit — see planning instructions):
 *  Each CSV upload used to be fully stateless: repetition detection reset per
 *  batch, and the recommendation engine had no idea what advice a participant
 *  was already given. Participants submit DAILY, so continuity across uploads
 *  is a real product need, not a trendy add-on:
 *   1. Repetition detection now works ACROSS uploads — copy-paste behaviour
 *      spanning two CSV files is caught.
 *   2. The recommendation call receives the participant's PREVIOUS
 *      recommendation, so it never repeats yesterday's advice verbatim.
 *
 * WHAT IS REMEMBERED: per user+task — last N update texts, last recommendation.
 * WHAT IS NEVER REMEMBERED: scores, feedback notes, empty updates, PII beyond
 *  what the CSV already contains.
 * LIFETIME: JSON file on disk (data/user_memory.json). Delete the file to reset.
 * STALENESS: updates are capped at maxUpdatesPerTask (FIFO) per user+task.
 *
 * The store is deliberately simple — no DB, no embeddings. If memory needs
 * grow (semantic recall, TTLs), swap this class behind the same API.
 *
 * LAYER: Infrastructure — file I/O only, injected wherever needed.
 */
class UserMemoryStore {
  #filePath;
  #maxUpdatesPerTask;
  #enabled;
  #logger;
  #data;
  #writeChain;

  /**
   * @param {object}  opts
   * @param {string}  opts.filePath          - Absolute path of the JSON memory file
   * @param {number} [opts.maxUpdatesPerTask]- Cap of stored updates per user+task
   * @param {boolean}[opts.enabled]          - Master switch (config.MEMORY_ENABLED)
   * @param {Logger}  opts.logger            - Injected logger
   */
  constructor({ filePath, maxUpdatesPerTask = 10, enabled = true, logger }) {
    this.#filePath          = filePath;
    this.#maxUpdatesPerTask = maxUpdatesPerTask;
    this.#enabled           = enabled;
    this.#logger            = logger;
    this.#data              = { version: 1, users: {} };
    this.#writeChain        = Promise.resolve();
  }

  get enabled() { return this.#enabled; }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  /**
   * Loads memory from disk. Called once at startup.
   * Missing or corrupt file → starts empty (never throws).
   */
  load() {
    if (!this.#enabled) return;
    try {
      if (fs.existsSync(this.#filePath)) {
        const raw = fs.readFileSync(this.#filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.users) {
          this.#data = parsed;
        }
      }
      this.#logger.info('User memory loaded', {
        file:  this.#filePath,
        users: Object.keys(this.#data.users).length,
      });
    } catch (error) {
      this.#logger.warn('User memory file unreadable — starting with empty memory', {
        file: this.#filePath, error: error.message,
      });
      this.#data = { version: 1, users: {} };
    }
  }

  /**
   * Persists memory to disk. Writes are chained so concurrent batches
   * never interleave, and written atomically (tmp file + rename).
   * @returns {Promise<void>}
   */
  flush() {
    if (!this.#enabled) return Promise.resolve();

    const snapshot = JSON.stringify(this.#data, null, 2);
    this.#writeChain = this.#writeChain.then(async () => {
      const tmp = `${this.#filePath}.tmp`;
      await fs.promises.mkdir(path.dirname(this.#filePath), { recursive: true });
      await fs.promises.writeFile(tmp, snapshot, 'utf8');
      await fs.promises.rename(tmp, this.#filePath);
    }).catch((error) => {
      this.#logger.error('User memory flush failed', error, { file: this.#filePath });
    });

    return this.#writeChain;
  }

  // ── Read side ───────────────────────────────────────────────────────────────

  /**
   * Returns memory context for one user+task, consumed by the
   * recommendation generation stage.
   *
   * @param {HabitUpdate} habitUpdate
   * @returns {{ lastRecommendation: string, updateCount: number } | null}
   */
  getPriorContext(habitUpdate) {
    if (!this.#enabled) return null;
    const task = this.#data.users[habitUpdate.toUserKey()]
      ?.tasks?.[habitUpdate.toTaskKey()];
    if (!task) return null;
    return {
      lastRecommendation: task.lastRecommendation || '',
      updateCount:        (task.updates || []).length,
    };
  }

  /**
   * Seeds a repetition history Map with all remembered updates, so
   * RepetitionAnalyzer catches repeats across CSV uploads — not only
   * within the current batch.
   *
   * @param {RepetitionAnalyzer} repetitionAnalyzer
   * @param {Map}                history - fresh Map from createHistory()
   */
  seedHistory(repetitionAnalyzer, history) {
    if (!this.#enabled) return;

    let seeded = 0;
    for (const user of Object.values(this.#data.users)) {
      for (const task of Object.values(user.tasks || {})) {
        for (const entry of task.updates || []) {
          try {
            const habitUpdate = new HabitUpdate({
              name:            user.name,
              empId:           user.empId,
              programName:     task.programName,
              taskName:        task.taskName,
              taskDescription: task.taskDescription,
              textUpdate:      entry.text,
            });
            repetitionAnalyzer.record(habitUpdate, history);
            seeded++;
          } catch {
            // Malformed memory entry — skip, never break the batch
          }
        }
      }
    }

    if (seeded > 0) {
      this.#logger.info('Repetition history seeded from user memory', { entries: seeded });
    }
  }

  // ── Write side ──────────────────────────────────────────────────────────────

  /**
   * Records one processed row into memory (in-RAM — call flush() to persist).
   * Empty updates are never recorded; fallback recommendations are not
   * stored as "advice given".
   *
   * @param {HabitUpdate} habitUpdate
   * @param {object}      outcome
   * @param {string}     [outcome.recommendation] - real advice given (optional)
   */
  record(habitUpdate, { recommendation = '' } = {}) {
    if (!this.#enabled || habitUpdate.isEmpty()) return;

    const userKey = habitUpdate.toUserKey();
    const taskKey = habitUpdate.toTaskKey();

    const user = this.#data.users[userKey] ??= {
      name:  habitUpdate.name,
      empId: habitUpdate.empId,
      tasks: {},
    };

    const task = user.tasks[taskKey] ??= {
      programName:        habitUpdate.programName,
      taskName:           habitUpdate.taskName,
      taskDescription:    habitUpdate.taskDescription,
      updates:            [],
      lastRecommendation: '',
    };

    task.updates.push({
      text: habitUpdate.textUpdate,
      date: habitUpdate.createdAt || new Date().toISOString(),
    });
    if (task.updates.length > this.#maxUpdatesPerTask) {
      task.updates = task.updates.slice(-this.#maxUpdatesPerTask);
    }

    if (recommendation) {
      task.lastRecommendation = recommendation;
    }
  }
}

module.exports = { UserMemoryStore };
