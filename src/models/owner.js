/**
 * Owner overview: read-only aggregates over existing tables for ONE company.
 * No new table: members and last sign-in come from memberships + sessions,
 * AI usage from assistant_messages (LLM answers) and document_extractions
 * (AI document reads). Every query is scoped by company_id.
 */

import { assertCompanyScope } from './tenantScope.js';

export function memberActivity(db, companyId) {
  assertCompanyScope(companyId);
  return db.all(
    `SELECT m.id, m.role, m.created_at, u.id AS user_id, u.name AS user_name, u.email AS user_email,
            (SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_login_at,
            (SELECT MAX(COALESCE(s.last_used_at, s.created_at)) FROM sessions s WHERE s.user_id = u.id) AS last_active_at,
            (SELECT COUNT(*) FROM assistant_messages a WHERE a.company_id = m.company_id AND a.user_id = u.id AND a.role = 'user') AS questions
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.company_id = ?
      ORDER BY m.role = 'owner' DESC, m.created_at, m.id`,
    [companyId],
  ).map((row) => ({
    id: row.id,
    role: row.role,
    joinedAt: row.created_at,
    user: { id: row.user_id, name: row.user_name, email: row.user_email },
    lastLoginAt: row.last_login_at ?? null,
    lastActiveAt: row.last_active_at ?? null,
    assistantQuestions: Number(row.questions ?? 0),
  }));
}

export function documentCounts(db, companyId) {
  assertCompanyScope(companyId);
  const counts = { processing: 0, ready: 0, failed: 0, confirmed: 0, total: 0 };
  for (const row of db.all('SELECT status, COUNT(*) AS n FROM documents WHERE company_id = ? GROUP BY status', [companyId])) {
    counts[row.status] = Number(row.n);
    counts.total += Number(row.n);
  }
  counts.confirmed = Number(db.get('SELECT COUNT(*) AS n FROM documents WHERE company_id = ? AND confirmed_at IS NOT NULL', [companyId]).n);
  return counts;
}

export function transactionCount(db, companyId) {
  assertCompanyScope(companyId);
  return Number(db.get('SELECT COUNT(*) AS n FROM transactions WHERE company_id = ?', [companyId]).n);
}

/**
 * AI calls since `since` (ISO timestamp): one row per call with its kind,
 * provider and day. Assistant answers count only when a model answered
 * (details.method = 'llm'); rule answers are not AI calls.
 */
export function aiCalls(db, companyId, since) {
  assertCompanyScope(companyId);
  const assistant = db.all(
    `SELECT created_at, details FROM assistant_messages
      WHERE company_id = ? AND role = 'assistant' AND created_at >= ? AND details LIKE '%"method":"llm"%'`,
    [companyId, since],
  ).map((row) => {
    let provider = null;
    try { provider = JSON.parse(row.details)?.provider ?? null; } catch { /* malformed details: provider unknown */ }
    return { kind: 'assistant', provider, at: row.created_at };
  });
  const documents = db.all(
    "SELECT created_at, provider FROM document_extractions WHERE company_id = ? AND method = 'ai' AND created_at >= ?",
    [companyId, since],
  ).map((row) => ({ kind: 'document', provider: row.provider ?? null, at: row.created_at }));
  return [...assistant, ...documents];
}
