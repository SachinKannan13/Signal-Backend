// signal_backend/repositories/FeedbackRepository.js

'use strict';

/**
 * FeedbackRepository — READ-ONLY query against aspire's `taskUpdateFeedbacks`
 * table.
 *
 * signal_backend never writes to a database and never creates a table (see
 * repositories/UserTaskLookupRepository.js's header for the same rule
 * applied to users/customers/tasks). `taskUpdateFeedbacks` is owned and
 * migrated by aspire_backend — one row per update, written by aspire right
 * after our Gen 1 response comes back.
 *
 * This repository derives, per the change-request spec:
 *  - `updateCount` = (SELECT COUNT(*) FROM taskUpdateFeedbacks WHERE userId = ? AND taskId = ?) + 1
 *  - "previous feedback" for the reflection check = the most recent row for
 *    that (userId, taskId) by createdAt/updateCount.
 *
 * No timing/race issue: by the time signal_backend needs a user's update
 * history, that history is always from a *previous* update (today's current
 * update hasn't been read yet), and aspire always persists a row before the
 * next day's call comes in — so a plain read-only SELECT at request time is
 * sufficient, no caching or sync needed.
 *
 * `programId` is accepted as an optional extra filter (aspire assigns the
 * same task under different programIds for different users) — see
 * routes/signal.js. We're not required to key on it yet; it's accept-and-use
 * if present, ignored if absent (see change-request item 5 — open question).
 *
 * LAYER: Infrastructure/Repositories.
 */
class FeedbackRepository {
  #pool;
  #logger;

  /**
   * @param {import('../engine/infrastructure/db/MySQLPool').MySQLPool} pool
   * @param {import('../engine/infrastructure/Logger').Logger} logger
   */
  constructor(pool, logger) {
    this.#pool = pool;
    this.#logger = logger;
  }

  /**
   * Branch C — resolves both the next updateCount and the previous-feedback
   * context (for the reflection check) in one call, run as two concurrent
   * read-only queries against taskUpdateFeedbacks.
   *
   * @param {number} userId
   * @param {number} taskId
   * @param {{ programId?: number|string|null }} [opts]
   * @returns {Promise<{
   *   updateCount: number,
   *   previous: { taskName: string, taskDescription: string, textUpdate: string, feedback: string } | null
   * }>}
   */
  async getHistoryForUserTask(userId, taskId, { programId = null } = {}) {
    if (!this.#pool.isEnabled()) {
      this.#logger.warn('MySQL disabled — treating as no prior history', { userId, taskId });
      return { updateCount: 1, previous: null };
    }

    // Conditions are prefixed with the `f` alias so the same WHERE clause
    // works for both the plain COUNT and the joined latest-row query below.
    const conditions = ['f.userId = ?', 'f.taskId = ?'];
    const params = [userId, taskId];
    if (programId !== null && programId !== undefined) {
      conditions.push('f.programId = ?');
      params.push(programId);
    }
    const whereClause = conditions.join(' AND ');

    let countRows;
    let latestRows;
    try {
      [countRows, latestRows] = await Promise.all([
        this.#pool.execute(
          `SELECT COUNT(*) AS priorCount FROM taskUpdateFeedbacks f WHERE ${whereClause}`,
          params
        ),
        // taskUpdateFeedbacks only stores `feedback`; the previous update's
        // text lives in TaskUploadModels.text (via taskUploadId) and the
        // task's name/description live in tasks (via taskId). LEFT JOINs so a
        // feedback row with a missing upload/task still returns (nulls, which
        // the pipeline treats as empty via `?? ''`).
        this.#pool.execute(
          `SELECT t.taskName        AS taskName,
                  t.taskDescription AS taskDescription,
                  tu.text           AS textUpdate,
                  f.feedback        AS feedback
           FROM taskUpdateFeedbacks f
           LEFT JOIN tasks t ON t.id = f.taskId
           LEFT JOIN TaskUploadModels tu ON tu.id = f.taskUploadId
           WHERE ${whereClause}
           ORDER BY f.updateCount DESC, f.createdAt DESC
           LIMIT 1`,
          params
        ),
      ]);
    } catch (error) {
      if (error?.code === 'ER_NO_SUCH_TABLE') {
        this.#logger.warn(
          'taskUpdateFeedbacks table missing — treating as no prior history for this request',
          { userId, taskId, programId }
        );
        return { updateCount: 1, previous: null };
      }
      throw error;
    }

    const priorCount = Number(countRows?.[0]?.priorCount ?? 0);
    const latest = latestRows?.[0] ?? null;

    return {
      updateCount: priorCount + 1,
      previous: latest
        ? {
            taskName: latest.taskName,
            taskDescription: latest.taskDescription,
            textUpdate: latest.textUpdate,
            feedback: latest.feedback,
          }
        : null,
    };
  }
}

module.exports = { FeedbackRepository };
