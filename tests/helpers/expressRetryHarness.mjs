import fs from 'node:fs/promises';
import vm from 'node:vm';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import * as policy from '../../base44/shared/expressSubmissionRetryPolicy.ts';
import { withSubmissionSessionLease } from '../../base44/shared/submissionCoordinator.ts';
import { inspectExpressSubmissionIntegrity, isExpressRecoveryReceiptLinkedToDraft, requireExpressRecoveryIntegrity, requireExpressRecoveryReceipt } from '../../base44/shared/expressSubmissionIntegrity.js';
import { validateExpressOrganizerLimits } from '../../base44/shared/pageOrganizerContract.js';
import * as organizer from '../../base44/shared/pageOrganizerContract.js';
import { createQuestionnaireVersion } from '../../base44/shared/questionnaireVersions.ts';
import { withEntityLease } from '../../base44/shared/entityLease.ts';
import { payloadFromStoredExpressSubmission } from '../../base44/shared/expressSubmissionIntegrity.js';
import { buildExpressSubmissionPayload, getInitialExpressFormData } from '../../src/lib/expressQuestionnairePayload.js';

// Base44's Deno backend resolves explicit npm package versions. Its Node test
// harness uses the same pinned package through the local npm installation.
registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === 'npm:tldts@7.6.10' ? 'tldts' : specifier, context);
  },
});
const retry = await import('../../base44/shared/expressSubmissionRetry.ts');
const blogMigration = await import('../../base44/shared/expressBlogMigration.ts');

const clone = (value) => value === undefined ? undefined : structuredClone(value);
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const condition = (actual, expected) => {
  if (expected === null) return actual == null;
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) return Object.entries(expected).every(([operator, value]) => {
    if (operator === '$in') return value.includes(actual) || (actual === undefined && value.includes(null));
    if (operator === '$lte') return actual <= value;
    if (operator === '$gte') return actual >= value;
    if (operator === '$gt') return actual > value;
    if (operator === '$ne') return actual !== value;
    if (operator === '$regex') return new RegExp(value).test(String(actual || ''));
    return equal(actual?.[operator], value);
  });
  return actual === expected;
};
const matches = (row, query) => Object.entries(query).every(([key, value]) => key === '$or' ? value.some((item) => matches(row, item)) : key === '$and' ? value.every((item) => matches(row, item)) : condition(row[key], value));

export const retryAnswers = () => ({ ...getInitialExpressFormData(), serviceOfferings: ['Managed IT', 'Cloud Services', 'IT Help Desk'],
  targetIndustries: ['Healthcare'], differentiation: 'Original reviewed answer', geographicAreas: 'Chicago', idealClient: 'Regional companies' });
export const retryPayload = (raw, overrides = {}) => ({ ...buildExpressSubmissionPayload({ formData: raw, businessName: 'Recovery Demo Company', domain: 'recovery-demo-company.com', sessionId: 'retry_session_12345678901234567890', submitAttemptId: 'retry_attempt_12345678901234567890' }), ...overrides });

export async function createExpressRetryHarness({ raw = retryAnswers(), identity = {}, role = 'admin' } = {}) {
  const payload = retryPayload(raw);
  const key = 'retry_access_key_123456789012345678901234567890';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const accessHash = Buffer.from(digest).toString('hex');
  const draft = { id: 'retry-draft', session_id: payload.metadata.questionnaire_session_id, business_name: payload.metadata.business_name,
    domain: payload.metadata.businessDomain, responses_json: JSON.stringify(raw), mapped_payload_json: JSON.stringify(payload),
    metadata_json: JSON.stringify(payload.metadata), status: 'draft', last_confirmed_revision: 1,
    draft_access_key_hash: accessHash, created_date: '2026-11-23T20:00:00.000Z', ...identity };
  const tables = { FormDraft: [draft], FormSubmission: [], FormSubmissionIntake: [], QuestionnaireVersion: [], ExpressSubmissionRetryJob: [] };
  const effects = { writes: [], fetches: [] };
  const faults = { createReceipt: 0, loseAcceptanceWrite: 0, failSupersessionWrite: 0, dropJobField: '', responseStatus: 200, timeout: false, failReceiptLookup: false };
  let counter = 0;
  const entities = Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, {
    filter: async (query = {}, sort = 'created_date', limit = 1000, skip = 0, fields = null) => {
      if (name === 'FormSubmission' && faults.failReceiptLookup) throw Object.assign(new Error('Receipt lookup unavailable'), { status: 500 });
      const descending = sort.startsWith('-'); const field = sort.replace(/^-/, '');
      const selected = rows.filter((row) => matches(row, query)).sort((left, right) => {
        const comparison = left[field] < right[field] ? -1 : left[field] > right[field] ? 1 : String(left.id).localeCompare(String(right.id));
        return descending ? -comparison : comparison;
      }).slice(skip, skip + limit);
      return selected.map((row) => fields ? Object.fromEntries(fields.filter((key) => key in row).map((key) => [key, clone(row[key])])) : clone(row));
    },
    get: async (id) => { const row = rows.find((row) => row.id === id); if (!row) throw Object.assign(new Error('Missing record'), { status: 404 }); return clone(row); },
    create: async (value) => {
      if (name === 'FormSubmission' && faults.createReceipt > 0) { faults.createReceipt -= 1; throw Object.assign(new Error('Server receipt error'), { status: 500 }); }
      const row = { ...clone(value), id: `${name}-${++counter}`, created_date: value.created_date || '2026-11-23T21:33:00.000Z' };
      if (name === 'ExpressSubmissionRetryJob' && faults.dropJobField) delete row[faults.dropJobField];
      rows.push(row); effects.writes.push([name, 'create', clone(value)]); return clone(row);
    },
    update: async (id, values) => {
      const row = rows.find((row) => row.id === id); if (!row) throw new Error('Missing record');
      Object.assign(row, clone(values)); effects.writes.push([name, 'update', clone(values)]); return clone(row);
    },
    updateMany: async (query, update) => {
      const row = rows.find((row) => matches(row, query));
      if (!row) return { updated: 0 };
      if (name === 'ExpressSubmissionRetryJob' && update.$set.status === 'succeeded' && faults.loseAcceptanceWrite > 0) {
        faults.loseAcceptanceWrite -= 1; throw Object.assign(new Error('Lost acceptance write'), { status: 503 });
      }
      if (name === 'ExpressSubmissionRetryJob' && update.$set.superseded_by_job_key && faults.failSupersessionWrite > 0) {
        faults.failSupersessionWrite -= 1; throw Object.assign(new Error('Lost supersession write'), { status: 503 });
      }
      Object.assign(row, clone(update.$set)); effects.writes.push([name, 'updateMany', clone(update.$set)]); return { updated: 1 };
    },
  }]));
  const base44 = { auth: { me: async () => role ? { id: 'admin-id', role } : null }, asServiceRole: { entities } };
  const mockFetch = async (url, options) => {
    if (url !== 'https://mock-webhook.invalid') throw new Error('No real external requests are permitted.');
    effects.fetches.push({ body: options.body, key: options.headers['Idempotency-Key'] });
    if (faults.timeout) throw Object.assign(new Error('Network timeout'), { name: 'AbortError' });
    return new Response('{}', { status: faults.responseStatus });
  };
  const lease = { token: 'controlled-test-lease', assertOwned: async () => {}, update: async (values) => entities.FormDraft.update(draft.id, values) };
  const admit = (options = {}) => retry.prepareExpressRetryJob({ base44, draft: clone(draft), lease, rawResponses: raw, payload, now: '2026-11-23T21:33:00.000Z', ...options });
  const run = (job, now = '2026-11-23T23:00:00.000Z', options = {}) => retry.processExpressRetryJob({ base44, jobId: job.id, now, webhookUrl: 'https://mock-webhook.invalid', fetchImpl: mockFetch, ...options });
  const handler = async (name, overrides = {}) => {
    const source = await fs.readFile(new URL(`../../base44/functions/${name}/entry.ts`, import.meta.url), 'utf8');
    let code = source.replace(/^import[\s\S]*?;\n/gm, '').replace(/export default async function\s*\(/, 'const handler = async function (').replace(/^export /gm, '');
    code = stripTypeScriptTypes(code);
    const context = { ...retry, ...policy, ...organizer, ...blogMigration, waitUntil: () => {},
      readBlogMigrationWebhookSecrets: () => ({ webhookUrl: '', webhookToken: '' }),
      prepareExpressRetryJob: (args) => retry.prepareExpressRetryJob({ now: '2026-11-23T21:33:00.000Z', ...args }), withSubmissionSessionLease, withEntityLease, inspectExpressSubmissionIntegrity, isExpressRecoveryReceiptLinkedToDraft, requireExpressRecoveryIntegrity, requireExpressRecoveryReceipt, validateExpressOrganizerLimits, createQuestionnaireVersion, payloadFromStoredExpressSubmission, safeRecoveryLog() {},
      Response, Request, TextEncoder, URL, crypto, console, AbortSignal, Date, fetch: mockFetch,
      createClientFromRequest: () => base44, secrets: { get: () => 'controlled-recovery-secret' },
      authorizeRecoveryRequest: async () => ({ authorized: role === 'admin', mode: 'admin', error: 'Administrator required' }),
      createIdentityFingerprint: async () => 'unchanged-identity-snapshot',
      Deno: { env: { get: () => 'https://mock-webhook.invalid' }, serve: (value) => { context.loadedHandler = value; } },
      ...overrides };
    vm.runInNewContext(`${code}\nif(typeof handler==='function') globalThis.loadedHandler=handler;`, context);
    return async (body = {}) => {
      const response = await context.loadedHandler(new Request(`https://mock.invalid/${name}`, { method: 'POST', body: JSON.stringify(body) }));
      return { status: response.status, body: await response.json() };
    };
  };
  return { base44, draft, raw, payload, key, lease, tables, effects, faults, mockFetch, admit, run, handler };
}
