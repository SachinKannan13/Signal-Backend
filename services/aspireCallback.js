// signal_backend/services/aspireCallback.js
//
// Delivers the Gen 2 recommendation to aspire_backend — the ONLY delivery
// path (no pull/GET endpoint exists as a fallback, since signal_backend has
// nowhere to persist the result for aspire to later pull from). Retries a
// couple of times with a short backoff on non-2xx, then logs LOUDLY (not
// just a per-request log line) so a systemic problem (wrong URL, expired
// key, aspire endpoint down) is visible rather than silently dropping
// recommendations.
'use strict';

const { RecommendationEngine } = require('../engine/services/RecommendationEngine');

const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 500;

/**
 * Last line of defence (aspire contract, services/aiFeedback/ARCHITECTURE.md): a 'ready' payload whose text is empty or one
 * of the fallback strings is turned into a 'failed' payload with no text.
 */
function sanitizePayload(payload) {
  if (payload?.status === 'ready' && !RecommendationEngine.isValidText(payload.recommendation)) {
    const { recommendation, ...rest } = payload; // eslint-disable-line no-unused-vars
    return { ...rest, status: 'failed', failureReason: rest.failureReason ?? 'invalid_output' };
  }
  if ((payload?.status === 'failed' || payload?.status === 'none') && 'recommendation' in payload) {
    const { recommendation, ...rest } = payload; // eslint-disable-line no-unused-vars
    return rest;
  }
  return payload;
}

/**
 * @param {{ feedbackId: string, recommendation?: string, status: 'ready'|'failed'|'none',
 *           taskUploadId?: number|string, recFocus?: string, recAttempts?: number,
 *           recLatencyMs?: number, failureReason?: string }} payload
 * @param {{
 *   callbackUrl: string,
 *   apiKey: string,
 *   logger: object,
 *   fetchFn?: Function,
 *   retryAttempts?: number,
 *   backoffMs?: number,
 *   delayFn?: Function,
 * }} deps
 * @returns {Promise<boolean>} true if the callback landed (2xx), false if all retries were exhausted
 */
async function deliverRecommendationCallback(rawPayload, {
  callbackUrl,
  apiKey,
  logger,
  fetchFn = fetch,
  retryAttempts = DEFAULT_RETRY_ATTEMPTS,
  backoffMs = DEFAULT_BACKOFF_MS,
  delayFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const payload = sanitizePayload(rawPayload);

  if (!callbackUrl || !apiKey) {
    logger.error(
      'ASPIRE CALLBACK MISCONFIGURED — ASPIRE_CALLBACK_URL or SIGNAL_TO_ASPIRE_KEY is not set. ' +
      'Every recommendation will be lost until this is fixed.',
      new Error('missing callback config'),
      { feedbackId: payload.feedbackId }
    );
    return false;
  }

  let lastError = null;
  let lastStatus = null;

  for (let attempt = 1; attempt <= retryAttempts; attempt += 1) {
    try {
      const response = await fetchFn(callbackUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(payload),
      });

      if (response.ok) {
        let responseBody;
        try {
          responseBody = await response.clone().text();
        } catch {
          responseBody = null;
        }
        logger.info('Aspire callback delivered', {
          feedbackId: payload.feedbackId,
          attempt,
          status: response.status,
          responseBody: responseBody ? responseBody.slice(0, 500) : null,
        });
        return true;
      }

      lastStatus = response.status;
      logger.warn('Aspire callback returned non-2xx — will retry', {
        feedbackId: payload.feedbackId, attempt, status: response.status,
      });
    } catch (error) {
      lastError = error;
      logger.warn('Aspire callback network error — will retry', {
        feedbackId: payload.feedbackId, attempt, error: error.message,
      });
    }

    if (attempt < retryAttempts) {
      await delayFn(backoffMs * attempt);
    }
  }

  // Exhausted all retries — this recommendation is permanently lost (no pull
  // fallback exists). Log loudly, not just per-request, so a systemic
  // problem gets noticed quickly.
  logger.error(
    `ASPIRE CALLBACK DELIVERY FAILED after ${retryAttempts} attempts — recommendation permanently lost for ` +
    `feedbackId=${payload.feedbackId}. Last status: ${lastStatus ?? 'n/a'}. ` +
    'If this is happening repeatedly, check ASPIRE_CALLBACK_URL / SIGNAL_TO_ASPIRE_KEY and aspire endpoint health.',
    lastError ?? new Error(`non-2xx status ${lastStatus}`),
    { feedbackId: payload.feedbackId, lastStatus }
  );
  return false;
}

module.exports = { deliverRecommendationCallback, sanitizePayload };
