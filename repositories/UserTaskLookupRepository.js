// signal_backend/repositories/UserTaskLookupRepository.js

'use strict';

/**
 * UserTaskLookupRepository — READ-ONLY access to the Aspire production
 * tables (users, customers, tasks) needed to resolve Branches A and B of
 * the signal flow.
 *
 * RULES — non-negotiable (mirrors AspireMySQLRepository's rules):
 *  - Every query uses bound parameters (?). No string interpolation of
 *    user input, ever.
 *  - This repository NEVER writes, and never selects the password column.
 *  - Kept in signal_backend/ (not added to
 *    backend/infrastructure/repositories/AspireMySQLRepository.js) since
 *    that file is read-only reference material for this service.
 *
 * LAYER: Infrastructure/Repositories.
 */
const { domainContextEnabled } = require('../engine/config/featureFlags');

/** Errors that mean "this column/table is not there (yet)" — fall back to the older query. */
const SCHEMA_ERRORS = new Set(['ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR']);

class UserTaskLookupRepository {
  #pool;
  #logger;
  #warned = new Set();

  /** Logs a schema-fallback at warn level ONCE per key, not per request. */
  #warnOnce(key, message, meta) {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    this.#logger.warn(message, meta);
  }

  /**
   * @param {import('../engine/infrastructure/db/MySQLPool').MySQLPool} pool
   * @param {import('../engine/infrastructure/Logger').Logger} logger
   */
  constructor(pool, logger) {
    this.#pool = pool;
    this.#logger = logger;
  }

  isEnabled() {
    return this.#pool.isEnabled();
  }

  /**
   * @param {number} userId
   * @returns {Promise<{ id, name, customerId } | null>}
   */
  async getUserById(userId) {
    const rows = await this.#pool.execute(
      'SELECT id, name, customerId FROM users WHERE id = ? LIMIT 1',
      [userId]
    );
    return rows?.[0] ?? null;
  }

  /**
   * Branch A, collapsed into one round-trip. Same data as getUserById() +
   * getCompanyName() combined via LEFT JOIN — a null/missing customerId or
   * a customer row that doesn't exist both resolve to companyName: null,
   * exactly matching the previous two-query behavior (SignalProcessor falls
   * back to 'Aspire' either way). Kept alongside the original two methods
   * rather than replacing them — getUserById/getCompanyName are still used
   * elsewhere and by existing tests.
   *
   * @param {number} userId
   * @returns {Promise<{ id, name, customerId, companyName: string|null } | null>}
   */
  async getUserWithCompany(userId) {
    // F1-lite (DOMAIN_CONTEXT_ENABLED): also return the participant's designation.
    // users.designation first; if the user row has none, uservariables.designation.
    // Any schema problem falls back to the original query (designation: null).
    if (domainContextEnabled()) {
      try {
        const rows = await this.#pool.execute(
          `SELECT u.id, u.name, u.customerId, u.designation AS designation, c.name AS companyName
             FROM users u
             LEFT JOIN customers c ON c.id = u.customerId
            WHERE u.id = ?
            LIMIT 1`,
          [userId]
        );
        const row = rows?.[0] ?? null;
        if (row && !String(row.designation ?? '').trim()) {
          row.designation = await this.#designationFromUserVariables(userId);
        }
        return row;
      } catch (error) {
        if (!SCHEMA_ERRORS.has(error?.code)) throw error;
        this.#warnOnce('user.designation', 'users.designation not readable — continuing without designation', { code: error.code });
      }
    }
    const rows = await this.#pool.execute(
      `SELECT u.id, u.name, u.customerId, c.name AS companyName
         FROM users u
         LEFT JOIN customers c ON c.id = u.customerId
        WHERE u.id = ?
        LIMIT 1`,
      [userId]
    );
    return rows?.[0] ?? null;
  }

  async #designationFromUserVariables(userId) {
    try {
      const rows = await this.#pool.execute(
        'SELECT designation FROM uservariables WHERE userId = ? LIMIT 1',
        [userId]
      );
      return rows?.[0]?.designation ?? null;
    } catch (error) {
      if (!SCHEMA_ERRORS.has(error?.code)) throw error;
      this.#warnOnce('uservariables.designation', 'uservariables.designation not readable — continuing without it', { code: error.code });
      return null;
    }
  }

  /**
   * @param {number} customerId
   * @returns {Promise<{ companyName } | null>}
   */
  async getCompanyName(customerId) {
    const rows = await this.#pool.execute(
      'SELECT name AS companyName FROM customers WHERE id = ? LIMIT 1',
      [customerId]
    );
    return rows?.[0] ?? null;
  }

  /**
   * Always returns the task's programId (needed to key history by program+task NAME);
   * with DOMAIN_CONTEXT_ENABLED also programName + programDescription (programs table).
   * Falls back to the original 3-column query when the new columns/joins are not readable.
   *
   * @param {number} taskId
   * @returns {Promise<{ id, taskName, taskDescription, programId?, programName?, programDescription? } | null>}
   */
  async getTaskById(taskId) {
    const variants = [];
    if (domainContextEnabled()) {
      variants.push({
        key: 'task.program',
        sql: `SELECT t.id, t.taskName, t.taskDescription, t.programId AS programId,
                     p.programName AS programName, p.programDescription AS programDescription
                FROM tasks t
                LEFT JOIN programs p ON p.id = t.programId
               WHERE t.id = ? LIMIT 1`,
      });
    }
    variants.push({
      key: 'task.programId',
      sql: 'SELECT id, taskName, taskDescription, programId FROM tasks WHERE id = ? LIMIT 1',
    });
    for (const v of variants) {
      try {
        const rows = await this.#pool.execute(v.sql, [taskId]);
        return rows?.[0] ?? null;
      } catch (error) {
        if (!SCHEMA_ERRORS.has(error?.code)) throw error;
        this.#warnOnce(v.key, `${v.key} query not readable (${error.code}) — using the older task query`, { code: error.code });
      }
    }
    const rows = await this.#pool.execute(
      'SELECT id, taskName, taskDescription FROM tasks WHERE id = ? LIMIT 1',
      [taskId]
    );
    return rows?.[0] ?? null;
  }

  /**
   * P4 (regenerate): resolve an upload to everything Gen 2 needs, READ-ONLY.
   * Returns null when the upload or its feedback row does not exist.
   *
   * @param {number} taskUploadId
   * @returns {Promise<{ taskUploadId, text, userId, taskId, programId, feedbackId, signalFeedbackId,
   *   feedbackStatus, feedback, updateCount, uvs, eqs, score, validityLabel, reflectedPrevFeedback } | null>}
   */
  async getUploadForRegeneration(taskUploadId) {
    const rows = await this.#pool.execute(
      `SELECT f.id AS feedbackId, f.signalFeedbackId AS signalFeedbackId, f.status AS feedbackStatus,
              f.feedback AS feedback, f.updateCount AS updateCount, f.uvs AS uvs, f.eqs AS eqs,
              f.score AS score, f.validityLabel AS validityLabel,
              f.reflectedPrevFeedback AS reflectedPrevFeedback,
              f.userId AS userId, f.taskId AS taskId, f.programId AS programId,
              f.taskUploadId AS taskUploadId, tu.text AS text
         FROM taskUpdateFeedbacks f
         LEFT JOIN TaskUploadModels tu ON tu.id = f.taskUploadId
        WHERE f.taskUploadId = ?
        ORDER BY f.id DESC
        LIMIT 1`,
      [taskUploadId]
    );
    return rows?.[0] ?? null;
  }
}

module.exports = { UserTaskLookupRepository };
