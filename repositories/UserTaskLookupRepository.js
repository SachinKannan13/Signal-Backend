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
class UserTaskLookupRepository {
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
   * @param {number} taskId
   * @returns {Promise<{ id, taskName, taskDescription } | null>}
   */
  async getTaskById(taskId) {
    const rows = await this.#pool.execute(
      'SELECT id, taskName, taskDescription FROM tasks WHERE id = ? LIMIT 1',
      [taskId]
    );
    return rows?.[0] ?? null;
  }
}

module.exports = { UserTaskLookupRepository };
