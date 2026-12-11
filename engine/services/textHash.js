// signal_backend/engine/services/textHash.js
//
// textHash = sha256 hex of the NORMALISED update text (aspire contract, services/aiFeedback/ARCHITECTURE.md):
// lowercase, collapse all whitespace runs to one space, trim.
'use strict';

const crypto = require('crypto');

function normaliseForHash(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function textHash(text) {
  return crypto.createHash('sha256').update(normaliseForHash(text), 'utf8').digest('hex');
}

module.exports = { textHash, normaliseForHash };
