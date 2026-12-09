// signal_backend/repositories/FeedbackRepository.js

'use strict';

const { textHash } = require('../engine/services/textHash');

/** Errors that mean "that column/table/grant is not there (yet)" — fall back to an older query. */
const SCHEMA_ERRORS = new Set(['ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR']);

/**
 * "t is the same task as the CURRENT task `cur`": same taskName in the same program.
 * Used as `JOIN tasks cur ON ...` plus `cur.id = ?` bound to the current taskId, so the
 * lookup is resolved entirely in SQL and never waits for the task lookup. `<=>` is MySQL's
 * NULL-safe equals, so tasks without a programId still match each other.
 */
const SAME_TASK_JOIN =
  `JOIN tasks cur ON cur.taskName = t.taskName AND cur.programId <=> t.programId`;
const SAME_TASK_WHERE = `cur.id = ?`;

const EXCERPT_CHARS = 200;
function excerpt(text, max = EXCERPT_CHARS) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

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
  #warned = new Set();

  /**
   * @param {import('../engine/infrastructure/db/MySQLPool').MySQLPool} pool
   * @param {import('../engine/infrastructure/Logger').Logger} logger
   */
  constructor(pool, logger) {
    this.#pool = pool;
    this.#logger = logger;
  }

  #warnOnce(key, message, meta) {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    this.#logger.warn(message, meta);
  }

  /**
   * Branch C — resolves both the next updateCount and the previous-feedback
   * context (for the reflection check) in one call, run as two concurrent
   * read-only queries against taskUpdateFeedbacks.
   *
   * REDESIGN (always on):
   *  - only rows with status = 'ok' count (failed / timeout / eval_failed rows are not history);
   *  - history is keyed by program + task NAME (Dot/Span/Life variants of one task have
   *    different task ids but the same name), using the current task's programId and
   *    taskName. When those are unknown, or the join/columns are not readable, it falls
   *    back to the old taskId key (still status-filtered, and as a last resort the
   *    original unfiltered query).
   *
   * @param {number} userId
   * @param {number} taskId
   * @param {{ programId?: number|string|null }} [opts]
   *   programId - optional body programId (only used by the legacy taskId query)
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

    // Variant 1: same user, ok rows only, same task NAME in the same program as the
    // CURRENT task (resolved in SQL from taskId, so this query never has to wait for
    // the task lookup and stays concurrent with branches A/B).
    const variants = [{
      key: 'history.byName',
      from: `FROM taskUpdateFeedbacks f
             JOIN tasks t ON t.id = f.taskId
             ${SAME_TASK_JOIN}
             LEFT JOIN TaskUploadModels tu ON tu.id = f.taskUploadId`,
      where: `f.userId = ? AND f.status = 'ok' AND ${SAME_TASK_WHERE}`,
      params: [userId, taskId],
    }];

    const legacyParams = [userId, taskId];
    let legacyWhere = `f.userId = ? AND f.taskId = ?`;
    if (programId !== null && programId !== undefined) {
      legacyWhere += ` AND f.programId = ?`;
      legacyParams.push(programId);
    }
    const legacyFrom = `FROM taskUpdateFeedbacks f
               LEFT JOIN tasks t ON t.id = f.taskId
               LEFT JOIN TaskUploadModels tu ON tu.id = f.taskUploadId`;
    variants.push({
      key: 'history.byTaskId+status',
      from: legacyFrom,
      where: `${legacyWhere} AND f.status = 'ok'`,
      params: legacyParams,
    });
    variants.push({
      key: 'history.byTaskId',
      from: legacyFrom,
      where: legacyWhere,
      params: legacyParams,
    });

    let countRows;
    let latestRows;
    for (let i = 0; i < variants.length; i += 1) {
      const v = variants[i];
      try {
        // taskUpdateFeedbacks only stores `feedback`; the previous update's
        // text lives in TaskUploadModels.text (via taskUploadId) and the
        // task's name/description live in tasks (via taskId). LEFT JOINs so a
        // feedback row with a missing upload/task still returns (nulls, which
        // the pipeline treats as empty via `?? ''`).
        [countRows, latestRows] = await Promise.all([
          this.#pool.execute(
            `SELECT COUNT(*) AS priorCount ${v.from} WHERE ${v.where}`,
            v.params
          ),
          this.#pool.execute(
            `SELECT t.taskName        AS taskName,
                    t.taskDescription AS taskDescription,
                    tu.text           AS textUpdate,
                    f.feedback        AS feedback
             ${v.from}
             WHERE ${v.where}
             ORDER BY f.updateCount DESC, f.createdAt DESC
             LIMIT 1`,
            v.params
          ),
        ]);
        break;
      } catch (error) {
        const last = i === variants.length - 1;
        if (error?.code === 'ER_NO_SUCH_TABLE' && last) {
          this.#logger.warn(
            'taskUpdateFeedbacks table missing — treating as no prior history for this request',
            { userId, taskId, programId }
          );
          return { updateCount: 1, previous: null };
        }
        if (SCHEMA_ERRORS.has(error?.code) && !last) {
          this.#warnOnce(v.key, `${v.key} query failed (${error.code}) — falling back to the older history query`, { code: error.code });
          continue;
        }
        throw error;
      }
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

  // ── P3: trajectory context (read-only, every method tolerant of missing schema) ──

  /** Shared WHERE for "this user's ok updates of this program+task name". */
  #trajectoryScope(userId, taskId, beforeUpdateCount) {
    let where = `f.userId = ? AND f.status = 'ok' AND ${SAME_TASK_WHERE}`;
    const params = [userId, taskId];
    if (beforeUpdateCount !== null && beforeUpdateCount !== undefined) {
      where += ' AND f.updateCount < ?';
      params.push(beforeUpdateCount);
    }
    return { where, params };
  }

  /**
   * Last 3 successful updates (short excerpts) with their score and whether they
   * acted on the previous feedback. Newest first. [] when unknown / on schema errors.
   *
   * @param {number} userId
   * @param {{ taskId: number|string, beforeUpdateCount?: number|null }} scope
   * @returns {Promise<Array<{ excerpt: string, score: number|null, reflectedPrevFeedback: string|null }>>}
   */
  async getRecentUpdates(userId, { taskId, beforeUpdateCount = null } = {}) {
    if (!this.#pool.isEnabled() || taskId === null || taskId === undefined) return [];
    const { where, params } = this.#trajectoryScope(userId, taskId, beforeUpdateCount);
    try {
      const rows = await this.#pool.execute(
        `SELECT tu.text AS text, f.score AS score, f.reflectedPrevFeedback AS reflectedPrevFeedback
           FROM taskUpdateFeedbacks f
           JOIN tasks t ON t.id = f.taskId
           ${SAME_TASK_JOIN}
           LEFT JOIN TaskUploadModels tu ON tu.id = f.taskUploadId
          WHERE ${where}
          ORDER BY f.updateCount DESC, f.createdAt DESC
          LIMIT 3`,
        params
      );
      return (rows ?? [])
        .map((r) => ({
          excerpt: excerpt(r.text),
          score: r.score === null || r.score === undefined ? null : Number(r.score),
          reflectedPrevFeedback: r.reflectedPrevFeedback ?? null,
        }))
        .filter((r) => r.excerpt);
    } catch (error) {
      if (!SCHEMA_ERRORS.has(error?.code)) throw error;
      this.#warnOnce('trajectory.updates', `recent-updates query not readable (${error.code}) — continuing without it`, { code: error.code });
      return [];
    }
  }

  /**
   * Last 3 delivered (status 'ready') recommendations for this user + program/task name
   * (the task is given by taskId; same-name tasks of the same program count as one).
   * Newest first. [] when unknown / on schema errors.
   *
   * @returns {Promise<string[]>}
   */
  async getRecentRecommendations(userId, { taskId, beforeUpdateCount = null } = {}) {
    if (!this.#pool.isEnabled() || taskId === null || taskId === undefined) return [];
    const { where, params } = this.#trajectoryScope(userId, taskId, beforeUpdateCount);
    try {
      const rows = await this.#pool.execute(
        `SELECT r.recommendation AS recommendation
           FROM taskUpdateRecommendations r
           JOIN taskUpdateFeedbacks f ON f.id = r.taskUpdateFeedbackId
           JOIN tasks t ON t.id = f.taskId
           ${SAME_TASK_JOIN}
          WHERE ${where} AND r.status = 'ready' AND r.recommendation IS NOT NULL
          ORDER BY r.id DESC
          LIMIT 3`,
        params
      );
      return (rows ?? []).map((r) => excerpt(r.recommendation, 300)).filter(Boolean);
    } catch (error) {
      if (!SCHEMA_ERRORS.has(error?.code)) throw error;
      this.#warnOnce('trajectory.recs', `recent-recommendations query not readable (${error.code}) — continuing without it`, { code: error.code });
      return [];
    }
  }

  /**
   * F5: sha256 hashes (CONTRACT section 2) of this user's previous ok updates for the
   * same program + task name (newest 200), for the exact-repeat rule.
   *
   * @returns {Promise<Set<string>>}
   */
  async getPriorTextHashes(userId, { taskId } = {}) {
    const hashes = new Set();
    if (!this.#pool.isEnabled() || taskId === null || taskId === undefined) return hashes;
    const { where, params } = this.#trajectoryScope(userId, taskId, null);
    try {
      const rows = await this.#pool.execute(
        `SELECT tu.text AS text
           FROM taskUpdateFeedbacks f
           JOIN tasks t ON t.id = f.taskId
           ${SAME_TASK_JOIN}
           JOIN TaskUploadModels tu ON tu.id = f.taskUploadId
          WHERE ${where}
          ORDER BY f.updateCount DESC, f.createdAt DESC
          LIMIT 200`,
        params
      );
      for (const r of rows ?? []) {
        if (r.text) hashes.add(textHash(r.text));
      }
    } catch (error) {
      if (!SCHEMA_ERRORS.has(error?.code)) throw error;
      this.#warnOnce('trajectory.hashes', `prior-text query not readable (${error.code}) — exact-repeat check skipped`, { code: error.code });
    }
    return hashes;
  }
}

module.exports = { FeedbackRepository, excerpt };
