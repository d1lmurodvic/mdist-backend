/**
 * Document reader adapter: free LLM chain (AI_PROVIDER=free_chain).
 *
 *   gemini            — Google Generative Language REST, image/PDF inline,
 *                        JSON reply (responseMimeType: application/json)
 *   openai_compatible — Groq and OpenRouter: same /chat/completions call,
 *                        only base URL, key and model differ
 *
 * Providers are tried in AI_PROVIDER_ORDER. A provider that fails — 429,
 * 5xx, timeout, network error, or a reply that is not usable JSON — is
 * skipped and the next one is tried. Only when every provider has failed
 * does the read fail, and then the document falls back to manual entry.
 *
 * Logged per call: provider, model, HTTP status, latency. Never the key,
 * never document text.
 */

import { logger } from '../../lib/logger.js';
import { parseModelJson, RECEIPT_PROMPT, toProviderResult } from './receiptPrompt.js';

export const FREE_CHAIN = 'free_chain';

export const PROVIDER_ENDPOINTS = Object.freeze({
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
});

/** One provider call may take this long before the chain moves on. */
export const PROVIDER_TIMEOUT_MS = 25_000;

/** Image types every provider accepts; PDF only Gemini reads inline. */
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const GEMINI_TYPES = new Set([...IMAGE_TYPES, 'application/pdf', 'image/heic']);

class ProviderError extends Error {
  constructor(reason, status = null) {
    super(reason);
    this.reason = reason;
    this.status = status;
  }
}

async function postJson(fetchImpl, url, { headers, body, signal }) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    throw new ProviderError(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network_error');
  }
  if (!response.ok) {
    const reason = response.status === 429 ? 'rate_limited' : response.status >= 500 ? 'server_error' : 'rejected';
    throw new ProviderError(reason, response.status);
  }
  try {
    return { status: response.status, json: await response.json() };
  } catch {
    throw new ProviderError('invalid_json', response.status);
  }
}

export function createGeminiProvider({ apiKey, model, fetchImpl = fetch, baseUrl = PROVIDER_ENDPOINTS.gemini }) {
  return {
    name: 'gemini',
    model,
    accepts: (mimeType) => GEMINI_TYPES.has(mimeType),
    async complete({ bytes, mimeType, signal }) {
      const { status, json } = await postJson(fetchImpl, `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`, {
        headers: { 'x-goog-api-key': apiKey },
        signal,
        body: {
          contents: [{
            role: 'user',
            parts: [
              { text: RECEIPT_PROMPT },
              { inline_data: { mime_type: mimeType, data: Buffer.from(bytes).toString('base64') } },
            ],
          }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        },
      });
      const text = json?.candidates?.[0]?.content?.parts?.map((part) => part?.text ?? '').join('') ?? '';
      return { status, text };
    },
    /** Plain text answer to a system + user prompt (the assistant). */
    async completeText({ system, user, signal }) {
      const { status, json } = await postJson(fetchImpl, `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`, {
        headers: { 'x-goog-api-key': apiKey },
        signal,
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 400 },
        },
      });
      const text = json?.candidates?.[0]?.content?.parts?.map((part) => part?.text ?? '').join('') ?? '';
      return { status, text };
    },
  };
}

export function createOpenAiCompatibleProvider({ name, apiKey, model, baseUrl, fetchImpl = fetch, extraHeaders = {} }) {
  return {
    name,
    model,
    accepts: (mimeType) => IMAGE_TYPES.has(mimeType),
    async complete({ bytes, mimeType, signal }) {
      const dataUrl = `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
      const { status, json } = await postJson(fetchImpl, `${baseUrl}/chat/completions`, {
        headers: { Authorization: `Bearer ${apiKey}`, ...extraHeaders },
        signal,
        body: {
          model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: RECEIPT_PROMPT },
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Read this document and return the JSON object.' },
                { type: 'image_url', image_url: { url: dataUrl } },
              ],
            },
          ],
        },
      });
      const content = json?.choices?.[0]?.message?.content;
      const text = Array.isArray(content) ? content.map((part) => part?.text ?? '').join('') : content ?? '';
      return { status, text };
    },
    /** Plain text answer to a system + user prompt (the assistant). */
    async completeText({ system, user, signal }) {
      const { status, json } = await postJson(fetchImpl, `${baseUrl}/chat/completions`, {
        headers: { Authorization: `Bearer ${apiKey}`, ...extraHeaders },
        signal,
        body: {
          model,
          temperature: 0.2,
          max_tokens: 400,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        },
      });
      const content = json?.choices?.[0]?.message?.content;
      const text = Array.isArray(content) ? content.map((part) => part?.text ?? '').join('') : content ?? '';
      return { status, text };
    },
  };
}

/** Build the configured providers, in order, from config.ai.freeChain. */
export function buildProviders(chain, { fetchImpl = fetch } = {}) {
  return chain.providers.map((p) => {
    if (p.name === 'gemini') return createGeminiProvider({ apiKey: p.apiKey, model: p.model, fetchImpl });
    return createOpenAiCompatibleProvider({
      name: p.name,
      apiKey: p.apiKey,
      model: p.model,
      baseUrl: PROVIDER_ENDPOINTS[p.name],
      fetchImpl,
      extraHeaders: p.name === 'openrouter' ? { 'X-Title': 'Accora IFRSmart' } : {},
    });
  });
}

export function createFreeChainAdapter({ providers, timeoutMs = PROVIDER_TIMEOUT_MS, log = logger }) {
  if (!Array.isArray(providers) || providers.length === 0) throw new Error('free_chain needs at least one provider');
  return {
    description: `Free LLM chain: ${providers.map((p) => `${p.name} (${p.model})`).join(' → ')}`,

    async readDocument({ bytes, mimeType, signal }) {
      const attempts = [];
      for (const provider of providers) {
        if (signal?.aborted) break;
        if (!provider.accepts(mimeType)) {
          attempts.push({ provider: provider.name, reason: 'unsupported_type' });
          continue;
        }
        const started = Date.now();
        const callSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        try {
          const { status, text } = await provider.complete({ bytes, mimeType, signal: callSignal });
          const result = toProviderResult(parseModelJson(text));
          if (!result) throw new ProviderError('unusable_reply', status);
          log.info('document reader call succeeded', { provider: provider.name, model: provider.model, status, latencyMs: Date.now() - started });
          return result;
        } catch (error) {
          const reason = error instanceof ProviderError ? error.reason : 'unexpected_error';
          const status = error instanceof ProviderError ? error.status : null;
          attempts.push({ provider: provider.name, reason, status });
          log.warn('document reader call failed, trying next provider', { provider: provider.name, model: provider.model, reason, status, latencyMs: Date.now() - started });
        }
      }
      const error = new Error(`all providers failed: ${attempts.map((a) => `${a.provider}=${a.reason}`).join(', ')}`);
      error.attempts = attempts;
      throw error;
    },
  };
}

/** Reasoning models may wrap their thinking in <think> tags: keep only the answer. */
function cleanAnswer(text) {
  return String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

/**
 * Text chain for the assistant: the same providers, in order, asked for a
 * plain-text answer. Resolves { text, provider, model } from the first
 * provider that answers; throws when every provider fails. Logs provider,
 * model, status and latency only, never the prompt, context or keys.
 */
export function createTextChain({ providers, timeoutMs = PROVIDER_TIMEOUT_MS, log = logger }) {
  if (!Array.isArray(providers) || providers.length === 0) throw new Error('free_chain needs at least one provider');
  return {
    providers: providers.map((p) => ({ name: p.name, model: p.model })),
    async ask({ system, user }) {
      const failures = [];
      for (const provider of providers) {
        const started = Date.now();
        try {
          const { status, text } = await provider.completeText({ system, user, signal: AbortSignal.timeout(timeoutMs) });
          const answer = cleanAnswer(text);
          if (!answer) throw new ProviderError('empty_reply', status);
          log.info('assistant call succeeded', { provider: provider.name, model: provider.model, status, latencyMs: Date.now() - started });
          return { text: answer, provider: provider.name, model: provider.model };
        } catch (error) {
          const reason = error instanceof ProviderError ? error.reason : 'unexpected_error';
          failures.push(`${provider.name}=${reason}`);
          log.warn('assistant call failed, trying next provider', { provider: provider.name, model: provider.model, reason, status: error?.status ?? null, latencyMs: Date.now() - started });
        }
      }
      throw new Error(`all providers failed: ${failures.join(', ')}`);
    },
  };
}
