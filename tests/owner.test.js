/**
 * Owner panel: GET /owner/overview is owner-only, company-scoped, and counts
 * members, documents, transactions and AI calls from existing tables.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/testApp.js';
import { ledgerOwner, registerUser, recordTransaction, uzs } from './helpers/fixtures.js';

const llmChain = { async ask() { return { text: 'Foyda 1 mln so\'m.', provider: 'groq', model: 'groq-model' }; } };

test('owner overview: owner sees counts, member gets 403, other company data never appears', async () => {
  const t = await createTestApp({ services: { assistantChain: llmChain } });
  try {
    const a = await ledgerOwner(t.request, { email: 'owner.a@example.com', companyName: 'Alpha', opening: 1000 });
    const b = await ledgerOwner(t.request, { email: 'owner.b@example.com', companyName: 'Beta', opening: 500 });

    await recordTransaction(t.request, a.token, { accountId: a.account.id, type: 'expense', amount: uzs(100), date: '2026-11-10', description: 'Rent' });
    await t.request('POST', '/api/v1/ai/assistant/messages', { token: a.token, body: { message: 'Shu oy foyda qildimmi?' } });
    await t.request('POST', '/api/v1/ai/assistant/messages', { token: b.token, body: { message: 'Did I make a profit?' } });

    // A member of Alpha (no invite API yet: insert the membership directly).
    const member = await registerUser(t.request, { email: 'member.a@example.com', name: 'Alpha Member' });
    t.db.run("INSERT INTO memberships (id, user_id, company_id, role, created_at) VALUES ('mem_test0001', ?, ?, 'member', ?)",
      [member.user.id, a.company.id, new Date().toISOString()]);

    const res = await t.request('GET', '/api/v1/owner/overview', { token: a.token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const data = res.body.data;
    assert.deepEqual(data.members.map((m) => [m.user.email, m.role]), [['owner.a@example.com', 'owner'], ['member.a@example.com', 'member']]);
    assert.ok(data.members[0].lastLoginAt, 'owner has a last sign-in');
    assert.equal(data.members[0].assistantQuestions, 1);
    assert.ok(data.transactions.total >= 1);
    assert.equal(data.documents.total, 0);
    assert.equal(data.ai.today, 1, 'only Alpha\'s one LLM answer');
    assert.equal(data.ai.daily.length, 7);
    assert.deepEqual(data.ai.byProvider, [{ provider: 'groq', count: 1 }]);
    assert.equal(data.ai.assistantCap.used, 1);
    assert.equal(data.ai.assistantCap.remaining, data.ai.assistantCap.limit - 1);
    const raw = JSON.stringify(data);
    assert.ok(!raw.includes('owner.b@example.com') && !raw.includes('Beta'), 'no other company data');

    const forbidden = await t.request('GET', '/api/v1/owner/overview', { token: member.token });
    assert.equal(forbidden.status, 403);

    const anonymous = await t.request('GET', '/api/v1/owner/overview');
    assert.equal(anonymous.status, 401);
  } finally {
    await t.close();
  }
});
