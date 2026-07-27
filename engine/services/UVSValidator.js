// backend/services/UVSValidator.js

'use strict';

const { UVScore } = require('../domain/valueObjects/UVScore');

/**
 * UVSValidator — Converts raw AI-returned UVS number into a UVScore value object.
 *
 * RULES:
 *  - Single responsibility: only UVScore construction from raw input.
 *  - No state. No constructor dependencies.
 *  - Clamping (0–10) and classification (GOOD/NEEDS DETAIL/SUSPECT)
 *    are handled by UVScore internally — not duplicated here.
 *  - This is the boundary between the raw AI response number
 *    and the typed domain value object.
 *
 * LAYER: Services — thin adapter between AI response and domain.
 */
class UVSValidator {

  /**
   * Constructs a UVScore value object from a raw AI-returned number.
   *
   * UVScore constructor handles:
   *  - Clamping to 0–10
   *  - NaN/non-numeric coercion to 0
   *  - Object.freeze() for immutability
   *
   * @param {number|string} rawUVS - Raw value from AI provider response
   * @returns {UVScore}
   */
  validate(rawUVS) {
    return new UVScore(rawUVS);
  }
}

module.exports = { UVSValidator };