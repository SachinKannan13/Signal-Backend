// backend/domain/entities/HabitUpdate.js

'use strict';

const { ValidationError } = require('../../errors');

/**
 * HabitUpdate — Core domain entity representing one participant's
 * habit update submission for a specific task.
 *
 * RULES:
 *  - All fields are private (#). No setter exists. Fully immutable.
 *  - validate() is called by the constructor — invalid data never
 *    produces a HabitUpdate instance.
 *  - This entity knows NOTHING about HTTP, CSV format, or AI providers.
 *  - HabitUpdate.fromCSVRow() is the only entry point from raw CSV data.
 *
 * LAYER: Domain — talks to nothing above or below it.
 */
class HabitUpdate {
  // ES2022 private fields — true encapsulation, not convention
  #name;
  #userId;
  #empId;
  #programName;
  #taskName;
  #taskDescription;
  #textUpdate;
  #createdAt;
  #reportingManager;
  #site;

  /**
   * @param {object} params
   * @param {string} params.name              - Participant full name
   * @param {string} [params.userId]          - User ID
   * @param {string} [params.empId]           - Employee ID
   * @param {string} params.programName       - Program they are enrolled in
   * @param {string} params.taskName          - Specific habit task name
   * @param {string} params.taskDescription   - What the task requires
   * @param {string} params.textUpdate        - What the participant submitted
   * @param {string} [params.createdAt]       - Submission timestamp (optional)
   * @param {string} [params.reportingManager]- Reporting manager name (optional)
   * @param {string} [params.site]            - Site/location (optional)
   * @throws {ValidationError} if any required field is missing
   */
  constructor({
    name,
    userId            = '',
    empId             = '',
    programName,
    taskName,
    taskDescription,
    textUpdate,
    createdAt         = '',
    reportingManager  = '',
    site              = '',
  }) {
    this.#name             = String(name            ?? '').trim();
    this.#userId           = String(userId          ?? '').trim();
    this.#empId            = String(empId           ?? '').trim();
    this.#programName      = String(programName     ?? '').trim();
    this.#taskName         = String(taskName        ?? '').trim();
    this.#taskDescription  = String(taskDescription ?? '').trim();
    this.#textUpdate       = String(textUpdate      ?? '').trim();
    this.#createdAt        = String(createdAt       ?? '').trim();
    this.#reportingManager = String(reportingManager ?? '').trim();
    this.#site             = String(site            ?? '').trim();

    // Business rule: validate before the instance is usable
    this.#validate();
  }

  // ── Private validation ──────────────────────────────────────────────────────

  /**
   * Validates all required fields. Throws ValidationError with the exact
   * field name so the caller knows precisely what is missing.
   *
   * Note: textUpdate is NOT required here — isEmpty() handles that case.
   * An empty update is valid to construct; it just routes to forEmptyUpdate().
   *
   * @throws {ValidationError}
   */
  #validate() {
    const required = {
      name:        this.#name,
      programName: this.#programName,
      taskName:    this.#taskName,
    };

    for (const [field, value] of Object.entries(required)) {
      if (!value) {
        throw new ValidationError(
          `HabitUpdate is missing required field: "${field}"`,
          field
        );
      }
    }
  }

  // ── Getters (read-only — no setters exist) ─────────────────────────────────

  get name()              { return this.#name;             }
  get userId()            { return this.#userId;           }
  get empId()             { return this.#empId;            }
  get programName()       { return this.#programName;      }
  get taskName()          { return this.#taskName;         }
  get taskDescription()   { return this.#taskDescription;  }
  get textUpdate()        { return this.#textUpdate;       }
  get createdAt()         { return this.#createdAt;        }
  get reportingManager()  { return this.#reportingManager; }
  get site()              { return this.#site;             }

  // ── Domain behaviour ────────────────────────────────────────────────────────

  /**
   * True when the participant submitted nothing (or only whitespace).
   * Pipeline routes empty updates to EvaluationResult.forEmptyUpdate().
   * @returns {boolean}
   */
  isEmpty() {
    return this.#textUpdate === '';
  }

  /**
   * Normalized key for tracking a participant's history across rows.
   * Used by RepetitionAnalyzer to build the history Map.
   * Lowercased + trimmed so "Alice Smith" and "alice smith" are the same key.
   * @returns {string}
   */
  toUserKey() {
    // Prefer empId so employees with identical names aren't merged
    if (this.#empId) return this.#empId;
    return this.#name.toLowerCase();
  }

  /**
   * Composite key identifying a unique task within a program.
   * Used by RepetitionAnalyzer to scope repetition checks correctly —
   * the same update text is only a repeat for the SAME task.
   * @returns {string}
   */
  toTaskKey() {
    return [
      this.#programName.toLowerCase(),
      this.#taskName.toLowerCase(),
      this.#taskDescription.toLowerCase(),
    ].join('|');
  }

  /**
   * Plain object passed to the AI provider prompt builder.
   * Contains only what the model needs — no internal keys.
   * @returns {object}
   */
  toPromptPayload() {
    return {
      name:            this.#name,
      programName:     this.#programName,
      taskName:        this.#taskName,
      taskDescription: this.#taskDescription,
      textUpdate:      this.#textUpdate,
    };
  }

  // ── Static factory ──────────────────────────────────────────────────────────

  /**
   * Creates a HabitUpdate from a raw CSV row object.
   *
   * Handles column name aliases — CSV headers vary between exports
   * (e.g. "Name" vs "Full Name" vs "Participant Name").
   * Picks the first alias that has a non-empty value.
   *
   * @param {object} row - Raw CSV row (key = header, value = cell string)
   * @returns {HabitUpdate}
   * @throws {ValidationError} if required fields are missing after alias resolution
   */
  static fromCSVRow(row) {
    /**
     * Resolves the first non-empty value from a list of possible column aliases.
     * @param {string[]} aliases
     * @returns {string}
     */
    function pick(aliases) {
      for (const alias of aliases) {
        const val = row[alias];
        if (val !== undefined && String(val).trim() !== '') {
          return String(val).trim();
        }
      }
      return '';
    }

    return new HabitUpdate({
      name: pick([
        'name',
        'Name',
        'Full Name',
        'Participant Name',
        'Student Name',
        'Member Name',
      ]),

      userId: pick(['userId', 'user id', 'User ID', 'User Id', 'UserId']),

      empId: pick(['empId', 'emp id', 'Emp ID', 'Employee ID', 'EmpId']),

      programName: pick([
        'programName',
        'Program Name',
        'Programme Name',
        'Program',
        'Programme',
        'Cohort',
        'ProgramName',
      ]),

      taskName: pick([
        'taskName',
        'Task Name',
        'Task',
        'Task Title',
        'Habit Task',
        'Activity Name',
        'TaskName',
      ]),

      taskDescription: pick([
        'taskDescription',
        'Task Description',
        'Description',
        'Task Desc',
        'Task Details',
        'Activity Description',
      ]),

      textUpdate: pick([
        'text',
        'Text Update',
        'Update',
        'Habit Update',
        'Weekly Update',
        'Progress Update',
        'Submission',
        'text update',
      ]),

      createdAt: pick([
        'Date of z ist created at',
        'Created At',
        'Created Date',
        'Date',
        'Timestamp',
        'Submitted At',
        'Submission Date',
      ]),

      reportingManager: pick([
        'Reporting manager',
        'Reporting Manager',
        'Manager',
        'Supervisor',
      ]),

      site: pick(['Site', 'site', 'Location', 'Office']),
    });
  }
}

module.exports = { HabitUpdate };
