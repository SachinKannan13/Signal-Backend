// signal_backend/engine/services/failureReason.js
//
// Turns a raw error message into a SHORT, stable, non-sensitive failureReason code
// for the response `details` / callback payload (VARCHAR(255) on the Aspire side).
// The full message stays in signal's own logs.
'use strict';

function classifyFailure(message) {
  const m = String(message ?? '');
  if (!m) return 'unknown';
  if (/timed out/i.test(m)) return 'timeout';
  const http = m.match(/API returned (\d{3})/i);
  if (http) return `http_${http[1]}`;
  if (/network error/i.test(m)) return 'network_error';
  if (/extract valid JSON|not valid JSON/i.test(m)) return 'bad_json';
  if (/missing content/i.test(m)) return 'empty_response';
  if (/Skipped — evaluation failed/i.test(m)) return 'evaluation_failed';
  if (/^invalid_output$/i.test(m)) return 'invalid_output';
  return 'ai_call_failed';
}

module.exports = { classifyFailure };
