// backend/providers/shared/openRouterHttp.js

'use strict';

const { AIProviderError } = require('../../errors');

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';

/**
 * callOpenRouter — Shared HTTP plumbing for all OpenRouter provider calls.
 *
 * REASONING MODELS:
 *  Models like deepseek-v4-flash are hybrid reasoning models. If reasoning is
 *  left on, they can spend the ENTIRE max_tokens budget on internal reasoning
 *  and return content: null with finish_reason: "length".
 *  We therefore send OpenRouter's unified `reasoning: { enabled: false }`
 *  parameter by default. If a provider rejects that parameter (4xx), we retry
 *  once without it so non-reasoning models are never broken.
 *
 * @param {object}   opts
 * @param {string}   opts.apiKey      - Bearer token
 * @param {string}   opts.httpReferer - HTTP-Referer header value
 * @param {string}   opts.appName     - X-Title header value
 * @param {string}   opts.model       - OpenRouter model string
 * @param {Array}    opts.messages    - Chat messages array
 * @param {number}   [opts.maxTokens]       - max_tokens (default 700)
 * @param {number}   [opts.temperature]     - temperature (default 0.1)
 * @param {boolean}  [opts.disableReasoning]- send reasoning:{enabled:false} (default true)
 * @param {object}   [opts.provider]        - OpenRouter provider-routing preferences
 *   (https://openrouter.ai/docs/guides/routing/provider-selection), e.g.
 *   { sort: 'throughput', quantizations: ['fp16','bf16'] }. Passed through verbatim
 *   as the request's top-level `provider` field. Omit for OpenRouter's default
 *   routing (currently price-leaning, which is how this ended up on a slow host —
 *   see DIAGNOSIS.md). Undefined/null → field omitted entirely, same as before.
 * @param {number}   [opts.timeoutMs]       - abort the request after this many ms (default 15000).
 *   Without a bound here, a hung OpenRouter connection has no ceiling on this side — on
 *   signal_backend's synchronous Gen 1 path that can outlast Vercel's own function timeout,
 *   which means aspire_backend gets no response at all instead of the documented safe fallback.
 * @param {Function} opts.fetchFn     - fetch implementation (injectable for tests)
 *
 * @returns {Promise<{ content: string, tokenUsage: number }>}
 * @throws {AIProviderError} on network error, timeout, non-2xx status, or bad JSON
 */
async function callOpenRouter({
  apiKey,
  httpReferer,
  appName,
  model,
  messages,
  maxTokens        = 700,
  temperature      = 0.1,
  disableReasoning = true,
  provider         = null,
  timeoutMs        = 15_000,
  fetchFn,
}) {
  const doRequest = async (withReasoningParam) => {
    const body = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
    };
    if (withReasoningParam) {
      body.reasoning = { enabled: false };
    }
    if (provider) {
      body.provider = provider;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    try {
      response = await fetchFn(API_URL, {
        method:  'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type':  'application/json',
          'HTTP-Referer':  httpReferer,
          'X-Title':       appName,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (networkError) {
      if (networkError.name === 'AbortError') {
        throw new AIProviderError(
          `OpenRouter request timed out after ${timeoutMs}ms`,
          null
        );
      }
      throw new AIProviderError(
        `OpenRouter network error: ${networkError.message}`,
        null
      );
    } finally {
      clearTimeout(timer);
    }
    return response;
  };

  let response = await doRequest(disableReasoning);

  // Some providers may reject the unified reasoning parameter — retry without it.
  if (!response.ok && disableReasoning && response.status >= 400 && response.status < 500) {
    response = await doRequest(false);
  }

  if (!response.ok) {
    throw new AIProviderError(
      `OpenRouter API returned ${response.status}: ${response.statusText}`,
      response.status
    );
  }

  let data;
  try {
    data = await response.json();
  } catch (parseError) {
    throw new AIProviderError(
      `OpenRouter response was not valid JSON: ${parseError.message}`,
      response.status
    );
  }

  const choice  = data?.choices?.[0];
  const content = choice?.message?.content;

  if (!content || typeof content !== 'string') {
    // Most common cause: reasoning model burned the whole token budget on
    // internal reasoning (finish_reason "length", content null).
    const finishReason = choice?.finish_reason ?? 'unknown';
    const hadReasoning = Boolean(choice?.message?.reasoning);

    throw new AIProviderError(
      `OpenRouter response missing content (finish_reason: ${finishReason}` +
      `${hadReasoning ? ', model spent the token budget on reasoning — increase max_tokens or keep reasoning disabled' : ''}). ` +
      `Payload preview: ${JSON.stringify(data).slice(0, 300)}`,
      response.status
    );
  }

  const tokenUsage = data?.usage?.total_tokens ?? 0;
  return { content, tokenUsage };
}

/**
 * extractJson — Parses JSON from an AI response string.
 * Falls back to regex extraction if the response has surrounding prose.
 *
 * The fallback spans from the FIRST "{" to the LAST "}" (greedy), not the
 * first non-greedy match: every prompt in this file asks for one flat JSON
 * object with no nesting, so the payload legitimately owns every brace in
 * the string. A non-greedy `{...}?` match instead stops at the first `}` it
 * finds, which would silently return a truncated object if the model ever
 * prefixes the response with any brace-containing text (a leaked reasoning
 * fragment, a stray example) rather than throwing the clear error below.
 *
 * @param {string} text
 * @returns {object}
 * @throws {AIProviderError} if no valid JSON can be found
 */
function extractJson(text) {
  try {
    return JSON.parse(text.trim());
  } catch {
    // fall through to regex
  }

  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]);
    } catch {
      // fall through
    }
  }

  throw new AIProviderError(
    `Could not extract valid JSON from AI response. Content received: "${text.slice(0, 200)}"`
  );
}

module.exports = { callOpenRouter, extractJson };
