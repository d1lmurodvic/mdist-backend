/**
 * Owner panel (GET /owner/overview, owner-only): who uses the company and how
 * much AI it consumes. Read-only; every figure is scoped to the caller's
 * company by the model layer.
 */

import * as owner from '../models/owner.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export function createOwnerService({ db, config, now = () => Date.now() }) {
  function overview(companyId) {
    const nowMs = now();
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const days = Array.from({ length: 7 }, (_, i) => new Date(nowMs - (6 - i) * DAY_MS).toISOString().slice(0, 10));
    const calls = owner.aiCalls(db, companyId, `${days[0]}T00:00:00.000Z`);

    const byDay = new Map(days.map((day) => [day, { date: day, assistant: 0, document: 0, total: 0 }]));
    const byProvider = new Map();
    for (const call of calls) {
      const bucket = byDay.get(call.at.slice(0, 10));
      if (!bucket) continue;
      bucket[call.kind] += 1;
      bucket.total += 1;
      const name = call.provider ?? 'unknown';
      byProvider.set(name, (byProvider.get(name) ?? 0) + 1);
    }
    const todayBucket = byDay.get(today);
    const cap = config.ai?.dailyCallCapPerCompany ?? 50;

    return {
      members: owner.memberActivity(db, companyId),
      documents: owner.documentCounts(db, companyId),
      transactions: { total: owner.transactionCount(db, companyId) },
      ai: {
        today: todayBucket.total,
        last7Days: calls.length,
        daily: [...byDay.values()],
        byProvider: [...byProvider.entries()].map(([provider, count]) => ({ provider, count })).sort((a, b) => b.count - a.count),
        assistantCap: { limit: cap, used: Math.min(todayBucket.assistant, cap), remaining: Math.max(cap - todayBucket.assistant, 0) },
      },
      generatedAt: new Date(nowMs).toISOString(),
    };
  }
  return { overview };
}
