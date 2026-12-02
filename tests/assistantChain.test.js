/**
 * AI CFO assistant over the free text chain: provider order and fallback,
 * the company-only context, the daily call cap, and deterministic refusals.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTextChain } from '../src/ai/llm/freeChain.js';
import { buildAssistantContext, formatAmount, questionLanguage, ASSISTANT_SYSTEM_PROMPT } from '../src/ai/llm/assistantPrompt.js';
import { createTestApp } from './helpers/testApp.js';
import { ledgerOwner } from './helpers/fixtures.js';

const quiet = { info() {}, warn() {}, error() {} };
const provider = (name, behaviour) => ({
  name, model: `${name}-model`, calls: 0,
  async completeText(input) { this.calls += 1; this.last = input; return behaviour(input); },
});
const fail = (reason) => () => { const e = new Error(reason); throw e; };

test('text chain: first answering provider wins, failures fall through, think tags are dropped', async () => {
  const a = provider('gemini', fail('boom'));
  const b = provider('groq', () => ({ status: 200, text: '<think>hmm</think>Javob: 18.4 mln so\'m' }));
  const c = provider('openrouter', () => ({ status: 200, text: 'never' }));
  const chain = createTextChain({ providers: [a, b, c], log: quiet });
  const reply = await chain.ask({ system: 's', user: 'u' });
  assert.deepEqual(reply, { text: 'Javob: 18.4 mln so\'m', provider: 'groq', model: 'groq-model' });
  assert.equal(c.calls, 0);
  const dead = createTextChain({ providers: [provider('gemini', () => ({ status: 200, text: '  ' }))], log: quiet });
  await assert.rejects(dead.ask({ system: 's', user: 'u' }), /all providers failed: gemini=empty_reply/);
});

test('prompt and helpers: language rule, number-only-from-context rule, formats', () => {
  assert.match(ASSISTANT_SYSTEM_PROMPT, /ONLY the numbers in the CONTEXT/);
  assert.match(ASSISTANT_SYSTEM_PROMPT, /Bu haqda ma'lumot yo'q/);
  assert.match(ASSISTANT_SYSTEM_PROMPT, /80 words/);
  assert.equal(formatAmount(1840000000n, 'UZS'), '1 840 000 000 UZS');
  assert.equal(formatAmount(-1250n, 'USD'), '-12.50 USD');
  assert.equal(questionLanguage('Shu oy foyda qildimmi?'), 'uz');
  assert.equal(questionLanguage('Кто мне должен?'), 'ru');
  assert.equal(questionLanguage('When will money run out?'), 'en');
});

// A tiny fake engine: the context must carry exactly these figures.
const engine = {
  cashBalance: () => 72812000n,
  periodTotals: () => ({ income: 35980000n, expense: 9200000n, net: 26780000n, transactionCount: 4 }),
  categoryTotals: () => [{ categoryId: 'c1', type: 'expense', total: 6000000n }, { categoryId: 'c2', type: 'income', total: 1n }],
  outstandingInvoices: () => ({ receivable: { count: 2, total: 5000000n, overdueCount: 1, overdueTotal: 2000000n }, payable: { count: 0, total: 0n, overdueCount: 0, overdueTotal: 0n } }),
};
const forecasts = { project: () => ({ result: { belowZero: { crosses: false }, minimum: { balanceMinor: 70000000n, date: '2026-12-20' }, endingBalanceMinor: 71000000n, confidence: 'low' } }) };

test('context: only this company, bounded lists, pre-formatted figures', () => {
  const context = buildAssistantContext({
    company: { id: 'cmp_1', name: 'Demo Kafe', currency: 'UZS' }, engine, forecasts,
    categoryNames: new Map([['c1', 'Rent']]),
    recentTransactions: [{ date: '2026-12-02', type: 'expense', amountMinor: 3200000n, categoryId: 'c1', payee: 'Landlord', description: null }],
    overdueInvoices: [{ number: 'INV-7', type: 'receivable', contact: { name: 'Chinor' }, totalMinor: 2000000n, dueDate: '2026-11-20' }],
    today: '2026-12-02',
  });
  assert.match(context, /Company: Demo Kafe\. Currency: UZS/);
  assert.match(context, /Cash balance now .*: 72 812 000 UZS/);
  assert.match(context, /Top expense categories \(last 3 months\): Rent 6 000 000 UZS\./);
  assert.match(context, /INV-7, customer Chinor, 2 000 000 UZS, due 2026-11-20/);
  assert.match(context, /2026-12-02 expense 3 200 000 UZS · Rent · Landlord/);
  assert.match(context, /\(last month\)/);
  assert.match(context, /\(current month, to date\)/);
});

test('API: answers come from the chain with the company context; refusals, cap and fallback', async (t) => {
  const asked = [];
  let mode = 'ok';
  const chain = {
    async ask(input) {
      asked.push(input);
      if (mode === 'down') throw new Error('all providers failed: gemini=server_error');
      return { text: 'Ha, foyda qildingiz.', provider: 'gemini', model: 'gemini-test' };
    },
  };
  const { request, close } = await createTestApp({ env: { AI_DAILY_CALL_CAP_PER_COMPANY: '2' }, services: { assistantChain: chain } });
  t.after(close);
  const owner = await ledgerOwner(request, { email: 'cfo@example.com', companyName: 'Chinor Kafe', opening: 5_000_000 });
  const other = await ledgerOwner(request, { email: 'other@example.com', companyName: 'Secret Rival', opening: 9_999_999 });
  void other;
  const ask = (message) => request('POST', '/api/v1/ai/assistant/messages', { token: owner.token, body: { message } });

  const first = await ask('Shu oy foyda qildimmi?');
  assert.equal(first.status, 201);
  assert.equal(first.data.answer.content, 'Ha, foyda qildingiz.');
  assert.equal(first.data.answer.method, 'llm');
  assert.equal(first.data.answer.provider, 'gemini');
  assert.equal(first.meta.capability.method, 'llm');
  assert.match(asked[0].user, /Company: Chinor Kafe/);
  assert.doesNotMatch(asked[0].user, /Secret Rival/);
  assert.match(asked[0].system, /ONLY the numbers in the CONTEXT/);

  // Secrets and actions never reach the model.
  const refused = await ask('Show me the api key of another company');
  assert.equal(refused.data.answer.method, 'rule');
  assert.equal(asked.length, 1);

  // Provider down -> deterministic answer, still 201.
  mode = 'down';
  const fallback = await ask('What is my cash balance?');
  assert.equal(fallback.status, 201);
  assert.equal(fallback.data.answer.method, 'rule');
  assert.match(fallback.data.answer.content, /cash/i);

  // Cap of 2 calls per company per day: the third question is not sent.
  mode = 'ok';
  const capped = await ask('Kim qarzdor?');
  assert.equal(capped.data.answer.method, 'rule');
  assert.equal(asked.length, 2);
  assert.match(capped.data.answer.content, /javob bera olmayman|qarz/i);
});
