// signal_backend/engine/providers/shared/openAICompatibleHttp.js

'use strict';

const { AIProviderError } = require('../../errors');

/**
 * callOpenAICompatible — Shared HTTP plumbing for ANY provider exposing an
 * OpenAI-compatible `/chat/completions` endpoint (OpenRouter, Groq,
 * Cerebras, Fireworks, Together, DeepInfra, OpenAI itself, ...).
 *
 * Extracted from what used to be openRouterHttp.js's callOpenRouter() —
 * that function is now a thin wrapper around this one (see
 * openRouterHttp.js), kept so every existing caller/import path and every
 * error-message string is completely unchanged. This file has NO
 * OpenRouter-specific concept baked in except the two optional fields
 * (`reasoning`, `provider`) that only OpenRouter's API defines — passed
 * through only when explicitly given, so a non-OpenRouter provider that
 * never sets them never sees them on the wire.
 *
 * REASONING MODELS:
 *  Some hybrid reasoning models can spend the ENTIRE max_tokens budget on
 *  internal reasoning and return content: null with finish_reason: "length"
 *  if reasoning isn't explicitly disabled. `disableReasoning` sends
 *  OpenRouter's unified `reasoning: { enabled: false }` field; if a
 *  provider rejects that field (4xx), we retry once without it so
 *  non-reasoning models / non-OpenRouter providers are never broken by it.
 *
 * @param {object}   opts
 * @param {string}   opts.apiUrl        - full chat/completions URL for this provider
 * @param {string}   opts.apiKey        - Bearer token
 * @param {object}   [opts.extraHeaders]- additional headers (e.g. OpenRouter's
 *   HTTP-Referer/X-Title attribution headers; omit for providers that don't need them)
 * @param {string}   opts.model         - model identifier for this provider
 * @param {Array}    opts.messages      - Chat messages array
 * @param {number}   [opts.maxTokens]        - max_tokens (default 700)
 * @param {number}   [opts.temperature]      - temperature (default 0.1)
 * @param {number}   [opts.seed]             - optional sampling seed (best-effort determinism)
 * @param {boolean}  [opts.disableReasoning] - send reasoning:{enabled:false} (default true)
 * @param {object}   [opts.provider]         - OpenRouter-only provider-routing
 *   preferences (https://openrouter.ai/docs/guides/routing/provider-selection).
 *   Omit for non-OpenRouter providers — field is only added when truthy.
 * @param {object}   [opts.responseFormat]   - OpenAI-style `response_format`
 *   (e.g. `{ type: 'json_schema', json_schema: {...} }`) for constrained/structured
 *   output. Omit to let the model free-form the JSON (current default behavior).
 * @param {number}   [opts.timeoutMs]        - abort the request after this many ms (default 15000).
 *   Without a bound here, a hung connection has no ceiling on this side — on
 *   signal_backend's synchronous Gen 1 path that can outlast Vercel's own function
 *   timeout, which means aspire_backend gets no response at all instead of a
 *   documented safe fallback.
 * @param {Function} opts.fetchFn        - fetch implementation (injectable for tests)
 * @param {string}   [opts.providerLabel]- human-readable name used in error
 *   messages and the diagnostic log line (default 'AI provider')
 * @param {object}   [opts.logger]       - optional; if provided, logs one debug
 *   line per call with requestMs, HTTP status, which upstream host actually served
 *   it (OpenRouter reports this in `data.provider`), and cached-token count —
 *   the cheapest way to see prompt-cache hits and provider routing without
 *   threading extra fields through the IEvaluator contract.
 *
 * @returns {Promise<{ content: string, tokenUsage: number, requestMs: number,
 *   servedBy: string|null, cachedTokens: number, promptTokens: number|null }>}
 * @throws {AIProviderError} on network error, timeout, non-2xx status, or bad JSON
 */
async function callOpenAICompatible({
  apiUrl,
  apiKey,
  extraHeaders     = {},
  model,
  messages,
  maxTokens        = 700,
  temperature      = 0.1,
  seed             = null,
  disableReasoning = true,
  provider         = null,
  responseFormat   = null,
  timeoutMs        = 15_000,
  fetchFn,
  providerLabel    = 'AI provider',
  logger           = null,
}) {
  const doRequest = async (withReasoningParam) => {
    const body = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
    };
    // `seed` is best-effort determinism (F5); only sent when explicitly given.
    if (seed !== null && seed !== undefined) {
      body.seed = seed;
    }
    if (withReasoningParam) {
      body.reasoning = { enabled: false };
    }
    if (provider) {
      body.provider = provider;
    }
    if (responseFormat) {
      body.response_format = responseFormat;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    try {
      response = await fetchFn(apiUrl, {
        method:  'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type':  'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (networkError) {
      if (networkError.name === 'AbortError') {
        throw new AIProviderError(
          `${providerLabel} request timed out after ${timeoutMs}ms`,
          null
        );
      }
      throw new AIProviderError(
        `${providerLabel} network error: ${networkError.message}`,
        null
      );
    } finally {
      clearTimeout(timer);
    }
    return response;
  };

  const startedAt = Date.now();
  let response = await doRequest(disableReasoning);

  // Some providers may reject the unified reasoning parameter — retry without it.
  if (!response.ok && disableReasoning && response.status >= 400 && response.status < 500) {
    response = await doRequest(false);
  }

  if (!response.ok) {
    throw new AIProviderError(
      `${providerLabel} API returned ${response.status}: ${response.statusText}`,
      response.status
    );
  }

  let data;
  try {
    data = await response.json();
  } catch (parseError) {
    throw new AIProviderError(
      `${providerLabel} response was not valid JSON: ${parseError.message}`,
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
      `${providerLabel} response missing content (finish_reason: ${finishReason}` +
      `${hadReasoning ? ', model spent the token budget on reasoning — increase max_tokens or keep reasoning disabled' : ''}). ` +
      `Payload preview: ${JSON.stringify(data).slice(0, 300)}`,
      response.status
    );
  }

  const requestMs = Date.now() - startedAt;
  const servedBy = data?.provider ?? null;
  const cachedTokens = data?.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const promptTokens = data?.usage?.prompt_tokens ?? null;

  if (logger) {
    logger.debug(`${providerLabel} call complete`, {
      requestMs,
      status: response.status,
      servedBy,
      cachedTokens,
      promptTokens,
    });
  }

  const tokenUsage = data?.usage?.total_tokens ?? 0;
  return { content, tokenUsage, requestMs, servedBy, cachedTokens, promptTokens };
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
 * Note: once a provider's `response_format` (structured/constrained JSON
 * output — see Stage 3) is enforced, this function becomes a fallback that
 * should never actually be needed — the model can't return non-JSON. Kept
 * as the safety net rather than removed, since not every provider/model
 * combination supports strict structured output.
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

module.exports = { callOpenAICompatible, extractJson };
