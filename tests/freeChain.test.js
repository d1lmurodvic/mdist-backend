/**
 * Free LLM chain (AI_PROVIDER=free_chain): fallback order, response mapping
 * and configuration. No network: `fetch` is a stand-in.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/index.js';
import { createDocumentReader, providerResultSchema } from '../src/ai/documentReader.js';
import { buildProviders, createFreeChainAdapter } from '../src/ai/llm/freeChain.js';
import { toMinorUnits, toProviderResult } from '../src/ai/llm/receiptPrompt.js';

const silent = { info() {}, warn() {} };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const REPLY = {
  readable: true,
  document_type: 'receipt',
  vendor: 'Korzinka',
  date: '2026-11-28',
  currency: 'UZS',
  subtotal: 100000,
  tax: 12000,
  total: 112000,
  line_items: [{ description: 'Qog\'oz A4', quantity: 2, unit_price: 50000, tax_rate_percent: 12 }],
  suggested_category: 'Office supplies',
  confidence: { document_type: 0.95, vendor: 0.97, date: 0.9, currency: 0.99, subtotal: 0.9, tax: 0.9, total: 0.98, line_items: 0.85 },
};

const geminiBody = (reply) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] });
const openAiBody = (reply) => ({ choices: [{ message: { content: JSON.stringify(reply) } }] });
const respond = (status, body) => new Response(JSON.stringify(body ?? {}), { status, headers: { 'Content-Type': 'application/json' } });

const CHAIN = { providers: [
  { name: 'gemini', apiKey: 'test-gemini', model: 'gemini-test' },
  { name: 'groq', apiKey: 'test-groq', model: 'groq-test' },
  { name: 'openrouter', apiKey: 'test-openrouter', model: 'openrouter-test' },
] };

function chainWith(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), calls.length);
  };
  const adapter = createFreeChainAdapter({ providers: buildProviders(CHAIN, { fetchImpl }), log: silent });
  return { adapter, calls };
}

test('gemini answers first: its reply is mapped to a valid provider result', async () => {
  const { adapter, calls } = chainWith(() => respond(200, geminiBody(REPLY)));
  const result = await adapter.readDocument({ bytes: PNG, mimeType: 'image/png' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-test:generateContent$/);
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'test-gemini');
  assert.ok(providerResultSchema.safeParse(result).success);
  assert.deepEqual(result.total, { value: { amount: 112000, currency: 'UZS' }, confidence: 0.98 });
  assert.equal(result.lineItems.value[0].taxRate, 1200);
});

test('429 from gemini and 503 from groq fall through to openrouter', async () => {
  const { adapter, calls } = chainWith((url) => {
    if (url.includes('generativelanguage')) return respond(429);
    if (url.includes('api.groq.com')) return respond(503);
    return respond(200, openAiBody(REPLY));
  });
  const result = await adapter.readDocument({ bytes: PNG, mimeType: 'image/png' });
  assert.deepEqual(calls.map((c) => new URL(c.url).host), ['generativelanguage.googleapis.com', 'api.groq.com', 'openrouter.ai']);
  assert.equal(calls[2].init.headers.Authorization, 'Bearer test-openrouter');
  assert.equal(JSON.parse(calls[2].init.body).model, 'openrouter-test');
  assert.equal(result.vendor.value, 'Korzinka');
});

test('a provider that times out is skipped for the next one', async () => {
  const fetchImpl = async (url, init) => {
    if (String(url).includes('generativelanguage')) {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    }
    return respond(200, openAiBody(REPLY));
  };
  const adapter = createFreeChainAdapter({ providers: buildProviders(CHAIN, { fetchImpl }), timeoutMs: 30, log: silent });
  const result = await adapter.readDocument({ bytes: PNG, mimeType: 'image/png' });
  assert.equal(result.total.value.amount, 112000);
});

test('when every provider fails the reader falls back to manual entry (provider_error)', async () => {
  const fetchImpl = async () => respond(500);
  const config = loadConfig({ NODE_ENV: 'test', AI_PROVIDER: 'free_chain', GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm' });
  const reader = createDocumentReader({
    config,
    adapters: { free_chain: (c) => createFreeChainAdapter({ providers: buildProviders(c.ai.freeChain, { fetchImpl }), log: silent }) },
  });
  assert.equal(reader.capability().available, true);
  await assert.rejects(reader.read({ bytes: PNG, mimeType: 'image/png' }), (error) => error.code === 'provider_error');
});

test('PDF goes to gemini only; image-only providers are not called with it', async () => {
  const { adapter, calls } = chainWith((url) => (url.includes('generativelanguage') ? respond(429) : respond(200, openAiBody(REPLY))));
  await assert.rejects(adapter.readDocument({ bytes: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf' }));
  assert.equal(calls.length, 1);
});

test('mapping: nothing is invented, mismatched totals are sent to review', () => {
  assert.equal(toMinorUnits(12.345, 'USD'), null); // not exact in cents
  assert.equal(toMinorUnits(12.34, 'USD'), 1234);
  assert.equal(toMinorUnits(-5, 'UZS'), null);

  const sparse = toProviderResult({ readable: true, total: 5000, currency: 'XYZ', confidence: { total: 0.9 } });
  assert.deepEqual(sparse.total, { value: null, confidence: null }); // no valid currency -> no amount
  assert.deepEqual(sparse.vendor, { value: null, confidence: null });

  const unscored = toProviderResult({ readable: true, vendor: 'Makro', confidence: {} });
  assert.deepEqual(unscored.vendor, { value: 'Makro', confidence: 0 });

  const off = toProviderResult({ ...REPLY, total: 150000 });
  assert.ok(off.total.confidence <= 0.5 && off.subtotal.confidence <= 0.5 && off.tax.confidence <= 0.5);
  assert.ok(providerResultSchema.safeParse(off).success);

  assert.deepEqual(toProviderResult({ readable: false }), { readable: false });
  assert.equal(toProviderResult('not json'), null);
});

test('mapping: VAT-inclusive receipt gives subtotal = total - tax; line total gives unit price', () => {
  // The model copied the grand total into subtotal on an "Incl. VAT" receipt.
  const inclusive = toProviderResult({
    ...REPLY, prices_include_tax: true, subtotal: 112000, tax: 12000, total: 112000,
    line_items: [{ description: 'Osh', quantity: 2, unit_price: 90000, line_total: 90000 }, { description: 'Choy', quantity: 3, line_total: 24000 }],
  });
  assert.deepEqual(inclusive.subtotal.value, { amount: 100000, currency: 'UZS' });
  assert.equal(inclusive.subtotal.confidence, 0.9); // min(total, tax)
  assert.deepEqual(inclusive.total.value, { amount: 112000, currency: 'UZS' });
  assert.ok(inclusive.total.confidence > 0.5); // adds up now, not sent to review
  assert.deepEqual(inclusive.lineItems.value.map((line) => line.unitPrice.amount), [45000, 8000]);
  assert.ok(providerResultSchema.safeParse(inclusive).success);

  // A correct subtotal is kept as printed; without the flag nothing is derived.
  assert.equal(toProviderResult({ ...REPLY, prices_include_tax: true }).subtotal.confidence, 0.9);
  assert.deepEqual(toProviderResult({ ...REPLY, subtotal: null }).subtotal, { value: null, confidence: null });
  // A line total that does not divide exactly is not turned into a price.
  const odd = toProviderResult({ ...REPLY, line_items: [{ description: 'x', quantity: 3, line_total: 10000 }] });
  assert.equal(odd.lineItems.value[0].unitPrice, null);
});

test('config: free_chain needs key and model together, in AI_PROVIDER_ORDER', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'test', AI_PROVIDER: 'free_chain' }), /no provider in AI_PROVIDER_ORDER/);
  assert.throws(() => loadConfig({ NODE_ENV: 'test', AI_PROVIDER: 'free_chain', GROQ_API_KEY: 'k' }), /GROQ_API_KEY and GROQ_MODEL/);
  assert.throws(() => loadConfig({ NODE_ENV: 'test', AI_PROVIDER: 'free_chain', AI_PROVIDER_ORDER: 'gemini,openai', GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm' }), /unknown provider "openai"/);

  const config = loadConfig({
    NODE_ENV: 'test', AI_PROVIDER: 'free_chain', AI_PROVIDER_ORDER: 'groq, gemini',
    GEMINI_API_KEY: 'g', GEMINI_MODEL: 'gm', GROQ_API_KEY: 'q', GROQ_MODEL: 'qm',
  });
  assert.deepEqual(config.ai.freeChain.providers.map((p) => p.name), ['groq', 'gemini']);
  assert.equal(config.ai.enabled, true);
});
