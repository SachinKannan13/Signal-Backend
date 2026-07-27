// backend/services/EQSCalculator.js

'use strict';

const { EQScore } = require('../domain/valueObjects/EQScore');

/**
 * EQSCalculator — Converts raw AI-returned binary components into an EQScore value object.
 *
 * RULES:
 *  - Single responsibility: only EQScore construction from raw components.
 *  - No state. No constructor dependencies.
 *  - Binary coercion (only 1 → 1, everything else → 0) and cap rules
 *    (action=0 caps at 1, outcome=0 caps at 2) handled by EQScore internally.
 *  - This is the boundary between the raw AI response components
 *    and the typed domain value object.
 *
 * LAYER: Services — thin adapter between AI response and domain.
 */
class EQSCalculator {

  /**
   * Constructs an EQScore value object from raw binary AI-returned components.
   *
   * EQScore constructor handles:
   *  - Binary coercion (only exact 1 accepted as 1)
   *  - action=0 cap at 1
   *  - outcome=0 cap at 2
   *  - Object.freeze() for immutability
   *
   * @param {object} params
   * @param {number} params.action  - 1 if action taken, else 0
   * @param {number} params.process - 1 if correct process followed, else 0
   * @param {number} params.outcome - 1 if meaningful outcome achieved, else 0
   * @returns {EQScore}
   */
  calculate({ action, process, outcome }) {
    return new EQScore({ action, process, outcome });
  }
}

module.exports = { EQSCalculator };