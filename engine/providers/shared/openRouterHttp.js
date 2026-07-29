// backend/providers/shared/openRouterHttp.js

'use strict';

const { callOpenAICompatible, extractJson } = require('./openAICompatibleHttp');

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';

/**
 * callOpenRouter — thin OpenRouter-specific wrapper around the generalized
 * callOpenAICompatible() (see openAICompatibleHttp.js for the actual HTTP
 * logic, error handling, and reasoning-retry behavior — this file used to
 * contain all of that directly; it was extracted so Groq/other OpenAI-
 * compatible providers can share it — see engine/providers/GroqProvider.js).
 *
 * Every existing caller (OpenRouterProvider, OpenRouterRecommendationProvider)
 * and every existing error-message string is unchanged — this wrapper just
 * supplies OpenRouter's URL and attribution headers (HTTP-Referer/X-Title)
 * and forwards OpenRouter-only fields (`provider` routing preferences).
 *
 * @param {object}   opts - see callOpenAICompatible() in openAICompatibleHttp.js
 *   for the full parameter list (maxTokens, temperature, disableReasoning,
 *   provider, responseFormat, timeoutMs, fetchFn, logger, ...). This wrapper
 *   additionally requires:
 * @param {string}   opts.httpReferer - HTTP-Referer header value (OpenRouter attribution)
 * @param {string}   opts.appName     - X-Title header value (OpenRouter attribution)
 *
 * @returns {Promise<{ content: string, tokenUsage: number }>}
 * @throws {AIProviderError} on network error, timeout, non-2xx status, or bad JSON
 */
async function callOpenRouter({ httpReferer, appName, ...rest }) {
  return callOpenAICompatible({
    ...rest,
    apiUrl: API_URL,
    extraHeaders: {
      'HTTP-Referer': httpReferer,
      'X-Title':      appName,
    },
    providerLabel: 'OpenRouter',
  });
}

module.exports = { callOpenRouter, extractJson };
