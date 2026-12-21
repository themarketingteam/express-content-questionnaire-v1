import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';
import React from 'react';
import * as lucideIcons from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createExpressRetryHarness, retryAnswers } from './helpers/expressRetryHarness.mjs';
import { blogMigrationHomepageWarning, normalizeBlogMigration } from '../src/lib/blogMigration.js';
import { normalizeExpressFormData as persistedResponses } from '../src/lib/expressPersistedState.js';
import { normalizeExpressFormData as submissionResponses } from '../src/lib/expressQuestionnairePayload.js';
import { prepareDraftPdfInput, createPdfPayloadFingerprint } from '../src/lib/adminDraftPdf.js';
import { createQuestionnairePDF } from '../src/components/questionnaire/PDFGenerator.js';

const { deliverExpressBlogMigration, expressBlogMigrationStatus, retryDueExpressBlogMigrations } = await import('../base44/shared/expressBlogMigration.ts');
const endpoint = 'https://crawler.test/v1/webhooks/questionnaire-blog-migration';
const runId = '1d546c10-231a-4982-a1d5-e87bb802d1ac';
const migration = {
  requested: true, blogHomePageUrl: 'archive-company.com/blog', maxBlogs: '800',
  additionalBlogPages: [{ path: '/news', category: 'News' }, { path: 'https://archive-company.com/updates', category: 'updates' }],
};

test('validates URL examples, cap, categories and homepage warning', () => {
  for (const blogHomePageUrl of ['https://example.com/blog', 'example.com/blog', 'http://blog.example.com', 'news.example.com', 'example.com/category/blog-news', 'example.com']) {
    assert.match(normalizeBlogMigration({ ...migration, blogHomePageUrl, additionalBlogPages: [] }).blogHomePageUrl, /^https?:/);
  }
  for (const blogHomePageUrl of ['/blog', 'https://example', 'ftp://example.com', 'https://10.0.0.1', 'example.com:9000']) {
    assert.throws(() => normalizeBlogMigration({ ...migration, blogHomePageUrl }));
  }
  for (const maxBlogs of [0, 801, '', 1.5]) assert.throws(() => normalizeBlogMigration({ ...migration, maxBlogs }));
  assert.equal(normalizeBlogMigration({ ...migration, maxBlogs: 1 }).maxBlogs, 1);
  assert.deepEqual(normalizeBlogMigration(migration).additionalBlogPages, [{ path: '/news', category: 'news' }, { path: '/updates', category: 'updates' }]);
  assert.throws(() => normalizeBlogMigration({ ...migration, additionalBlogPages: [{ path: 'https://other.com/news', category: 'news' }] }));
  assert.match(blogMigrationHomepageWarning('www.example.co.uk'), /home page/);
  assert.equal(blogMigrationHomepageWarning('blog.example.com'), '');
});

test('shows a completion check beside Q13 for default No, explicit No, and valid Yes', async () => {
  const filename = fileURLToPath(new URL('../src/components/questionnaire/BlogMigrationQuestion.jsx', import.meta.url));
  const output = await build({ entryPoints: [filename], bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' });
  const module = { exports: {} };
  const require = createRequire(filename);
  vm.runInNewContext(output.outputFiles[0].text, {
    module, exports: module.exports, console, process, setTimeout, clearTimeout,
    require: (specifier) => specifier === 'lucide-react' ? lucideIcons : require(specifier),
  });
  const BlogMigrationQuestion = module.exports.default;
  const renderQuestion = (value, isOpen) => {
    let error = '';
    try { normalizeBlogMigration(value); }
    catch (failure) { error = failure.message; }
    return renderToStaticMarkup(React.createElement(BlogMigrationQuestion, {
      value, isOpen, questionNumber: 13, error, onChange() {}, onClick() {},
    }));
  };

  for (const value of [undefined, { requested: false }, migration]) {
    for (const isOpen of [true, false]) {
      const html = renderQuestion(value, isOpen);
      assert.match(html, /blog posts\?<\/span><div[^>]*role="status"><span[^>]*>Complete<\/span>/);
      assert.equal((html.match(/lucide-circle-check\b/g) || []).length, 1);
    }
  }

  const incomplete = [
    { ...migration, blogHomePageUrl: '' },
    { ...migration, maxBlogs: '801' },
    { ...migration, additionalBlogPages: [{ path: '', category: 'news' }] },
    { ...migration, additionalBlogPages: [{ path: '/news', category: '' }] },
  ];
  for (const value of incomplete) {
    for (const isOpen of [true, false]) {
      const html = renderQuestion(value, isOpen);
      assert.match(html, /blog posts\?<\/span><div[^>]*role="status"><span[^>]*>Needs attention<\/span>/);
      assert.doesNotMatch(html, /lucide-circle-check\b/);
    }
  }
});

test('round trips incomplete drafts and prints opted-in details without changing historical PDFs', async () => {
  const raw = { ...retryAnswers(), blogMigration: migration };
  const incomplete = { ...migration, blogHomePageUrl: '', maxBlogs: '' };
  for (const normalize of [persistedResponses, submissionResponses]) {
    assert.equal(Object.hasOwn(normalize(retryAnswers()), 'blogMigration'), false);
    assert.deepEqual(normalize({ ...raw, blogMigration: incomplete }).blogMigration, incomplete);
  }
  const date = new Date('2026-11-24T12:00:00Z');
  const legacy = createQuestionnairePDF(retryAnswers(), 'Recovery', 'recovery-company.com', { submittedAt: date });
  assert.equal(legacy.layout.questionRows.length, 12);
  const updated = createQuestionnairePDF(raw, 'Recovery', 'recovery-company.com', { submittedAt: date });
  assert.match(updated.layout.questionRows.at(-1).answer, /archive-company\.com\/blog/);
  assert.match(updated.layout.questionRows.at(-1).answer, /800/);
  const draft = { id: 'saved', business_name: 'Recovery', responses_json: JSON.stringify(raw), last_saved_at: date.toISOString() };
  const prepared = prepareDraftPdfInput({ draft });
  assert.deepEqual(prepared.formData.blogMigration, migration);
  const historical = prepareDraftPdfInput({ draft: { ...draft, responses_json: JSON.stringify(retryAnswers()) } });
  assert.notEqual(await createPdfPayloadFingerprint(prepared), await createPdfPayloadFingerprint(historical));
});

test('the public Express delivery handler starts a configured crawl only after the usual delivery is accepted', async () => {
  for (const blogMigration of [{ requested: false }, migration]) {
    const h = await createExpressRetryHarness({ raw: { ...retryAnswers(), blogMigration } });
    const submit = await h.handler('submitExpressQuestionnaireFallback');
    const transport = { draftId: h.draft.id, draftAccessKey: h.key };
    assert.equal((await submit({ ...transport, questionnaireSessionId: h.draft.session_id,
      rawResponses: h.raw, transformedPayload: h.payload })).status, 200);
    const scheduled = [];
    const requests = [];
    const send = await h.handler('sendExpressToZapier', {
      readBlogMigrationWebhookSecrets: () => ({ webhookUrl: endpoint, webhookToken: 'express-test-secret' }),
      waitUntil: (promise) => scheduled.push(promise),
      deliverExpressBlogMigration: (args) => deliverExpressBlogMigration({ ...args,
        fetchImpl: async (url, options) => {
          assert.equal(h.effects.fetches.length, 1);
          assert.ok(h.tables.ExpressSubmissionRetryJob[0].delivery_accepted_at);
          requests.push({ url: String(url), options });
          return Response.json({ runId }, { status: 201 });
        } }),
    });
    assert.equal((await send({ ...transport, payload: h.payload })).status, 200);
    await Promise.all(scheduled);
    assert.equal(h.effects.fetches.length, 1);
    assert.deepEqual(JSON.parse(h.effects.fetches[0].body), {
      metadata: { ...h.payload.metadata, business_domain: h.payload.metadata.businessDomain },
      userdata: h.payload.userdata,
    });
    assert.equal(requests.length, blogMigration.requested ? 1 : 0);
    if (blogMigration.requested) {
      assert.equal(requests[0].url, endpoint);
      assert.equal(new Headers(requests[0].options.headers).get('authorization'), 'Bearer express-test-secret');
      assert.equal(JSON.parse(requests[0].options.body).websiteTier, 'Express');
      assert.equal(h.tables.ExpressSubmissionRetryJob[0].blog_migration_run_id, runId);
    }
  }
});

test('queues only after Express acceptance and preserves one event through timeout and resend', async () => {
  const h = await createExpressRetryHarness({ raw: { ...retryAnswers(), blogMigration: migration } });
  const job = await h.admit();
  const attempts = [];
  const fetchImpl = async (url, options) => {
    assert.equal(url, endpoint);
    assert.equal(options.headers.authorization, 'Bearer test-token');
    attempts.push(JSON.parse(options.body));
    if (attempts.length === 1) throw new Error('simulated lost response');
    return Response.json({ runId, status: 'queued' }, { status: 200 });
  };
  const options = { base44: h.base44, jobId: job.id, webhookUrl: endpoint, webhookToken: 'test-token', fetchImpl };
  assert.equal(await deliverExpressBlogMigration(options), null);
  assert.equal(attempts.length, 0);
  h.faults.responseStatus = 500;
  const pending = await h.run(job);
  assert.equal(pending.ok, false);
  assert.match((await deliverExpressBlogMigration({ ...options, manual: true })).error, /must be accepted/);
  assert.equal(attempts.length, 0);
  h.faults.responseStatus = 200;
  assert.equal((await h.run(job, '2026-12-01T00:00:00Z')).ok, true);
  assert.equal(Object.hasOwn(JSON.parse(h.effects.fetches.at(-1).body).userdata, 'blogMigration'), false);
  assert.equal((await deliverExpressBlogMigration(options)).status, 'retry_waiting');
  assert.equal((await deliverExpressBlogMigration({ ...options, manual: true })).runId, runId);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts[1].websiteTier, 'Express');
  assert.equal(attempts[1].maxBlogs, 800);
  assert.equal((await expressBlogMigrationStatus(h.base44, h.tables.FormSubmission[0])).runId, runId);
  assert.equal((await deliverExpressBlogMigration({ ...options, manual: true })).runId, runId);
  assert.equal(attempts.length, 2);
});

test('historical absence and default No produce no crawler dispatch', async () => {
  for (const raw of [retryAnswers(), { ...retryAnswers(), blogMigration: { requested: false } }]) {
    const h = await createExpressRetryHarness({ raw });
    const job = await h.admit();
    assert.equal((await h.run(job)).ok, true);
    assert.equal(await expressBlogMigrationStatus(h.base44, h.tables.FormSubmission[0]), null);
    assert.equal(await deliverExpressBlogMigration({ base44: h.base44, jobId: job.id, webhookUrl: endpoint, webhookToken: 'test-token', fetchImpl: () => assert.fail('Unexpected delivery') }), null);
  }
});

test('content-only recovery does not trigger the crawler when it accepts the first content delivery', async () => {
  const h = await createExpressRetryHarness({ raw: { ...retryAnswers(), blogMigration: migration } });
  const job = await h.admit();
  assert.equal(job.blog_migration_automatic, true);
  assert.equal((await h.run(job, '2026-11-23T23:00:00.000Z', { automatic: false })).ok, true);
  assert.equal(h.tables.ExpressSubmissionRetryJob[0].blog_migration_automatic, false);
  const state = await deliverExpressBlogMigration({ base44: h.base44, jobId: job.id, webhookUrl: endpoint, webhookToken: 'test-token',
    fetchImpl: () => assert.fail('Unexpected delivery') });
  assert.equal(state.status, 'pending');
});

test('older held and broken jobs leave room for later crawler work, with temporary failures retried', async () => {
  const h = await createExpressRetryHarness({ raw: { ...retryAnswers(), blogMigration: migration } });
  const original = await h.admit();
  assert.equal((await h.run(original)).ok, true);
  const readyJob = h.tables.ExpressSubmissionRetryJob[0];
  const readyReceipt = h.tables.FormSubmission[0];
  const older = new Date(Date.now() - 120_000).toISOString();
  const now = new Date().toISOString();
  readyJob.blog_migration_next_at = new Date(Date.now() - 60_000).toISOString();

  const addOlderJob = (name, { draft = {}, receipt = {}, job = {}, missingDraft = false } = {}) => {
    const draftId = `draft-${name}`;
    const receiptId = `receipt-${name}`;
    const sessionId = `retry-session-${name}`;
    if (!missingDraft) h.tables.FormDraft.push({ ...h.draft, id: draftId, session_id: sessionId, ...draft });
    h.tables.FormSubmission.push({ ...readyReceipt, id: receiptId, ...receipt });
    const row = { ...readyJob, id: `job-${name}`, source_draft_id: draftId, source_session_id: sessionId,
      submission_id: receiptId, blog_migration_next_at: older, ...job };
    h.tables.ExpressSubmissionRetryJob.push(row);
    return row;
  };
  const pendingContent = addOlderJob('content-pending', { job: { delivery_accepted_at: '' } });
  const heldDraft = addOlderJob('held-draft', { draft: { archived_at: now } });
  const heldReceipt = addOlderJob('held-receipt', { receipt: { active_investigation: true } });
  const invalid = addOlderJob('invalid', { receipt: { raw_responses_json: JSON.stringify({ ...h.raw, blogMigration: { ...migration, maxBlogs: 999 } }) } });
  const missing = addOlderJob('missing', { missingDraft: true });
  const transient = addOlderJob('temporary');

  const receipts = h.base44.asServiceRole.entities.FormSubmission;
  const readReceipt = receipts.get;
  let unavailable = true;
  receipts.get = async (id) => {
    if (unavailable && id === transient.submission_id) throw Object.assign(new Error('Store unavailable'), { status: 503 });
    return readReceipt(id);
  };
  const sent = [];
  const sweep = (time) => retryDueExpressBlogMigrations({
    base44: h.base44, webhookUrl: endpoint, webhookToken: 'test-token', now: time, limit: 5,
    fetchImpl: async (_url, options) => {
      sent.push(JSON.parse(options.body).eventId);
      return Response.json({ runId, status: 'queued' }, { status: 201 });
    },
  });

  assert.equal((await sweep(now)).length, 5);
  assert.deepEqual(sent, []);
  assert.equal(pendingContent.blog_migration_status, 'pending');
  for (const deferred of [heldDraft, heldReceipt, transient]) {
    assert.equal(deferred.blog_migration_status, 'retry_waiting');
    assert.ok(deferred.blog_migration_next_at > now);
    assert.equal(deferred.blog_migration_attempts, undefined);
  }
  for (const failure of [invalid, missing]) {
    assert.equal(failure.blog_migration_status, 'failed');
    assert.equal(failure.blog_migration_next_at, '');
  }
  assert.equal((await sweep(now)).length, 1);
  assert.deepEqual(sent, [`express:${readyReceipt.id}`]);

  unavailable = false;
  assert.equal((await sweep(transient.blog_migration_next_at)).length, 1);
  assert.deepEqual(sent, [`express:${readyReceipt.id}`, `express:${transient.submission_id}`]);
});

test('unchanged linked revisions reuse the original pending event and changed settings create a new one', async () => {
  const h = await createExpressRetryHarness({ raw: { ...retryAnswers(), blogMigration: migration } });
  const originalJob = await h.admit();
  assert.equal((await h.run(originalJob)).ok, true);
  const firstReceipt = h.tables.FormSubmission[0];

  const addRevision = async (number, parent, settings) => {
    const raw = { ...retryAnswers(), blogMigration: settings };
    const draftId = 'revision-draft-' + number;
    const session = 'revision-session-' + number + '-012345678901234567890';
    const payload = structuredClone(h.payload);
    payload.metadata.questionnaire_session_id = session;
    payload.metadata.submit_attempt_id = 'revision-attempt-' + number;
    const draft = { ...structuredClone(h.draft), id: draftId, session_id: session, status: 'draft', final_submission_id: '',
      responses_json: JSON.stringify(raw), mapped_payload_json: JSON.stringify(payload),
      revision_source_submission_id: parent.id };
    h.tables.FormDraft.push(draft);
    const lease = { ...h.lease, update: (values) => h.base44.asServiceRole.entities.FormDraft.update(draftId, values) };
    const job = await h.admit({ draft, lease, rawResponses: raw, payload });
    assert.equal((await h.run(job)).ok, true);
    return { job, receipt: h.tables.FormSubmission.find((receipt) => receipt.questionnaire_session_id === session) };
  };

  const second = await addRevision(2, firstReceipt, { ...migration, additionalBlogPages: [...migration.additionalBlogPages].reverse() });
  const third = await addRevision(3, second.receipt, migration);
  const changed = await addRevision(4, third.receipt, { ...migration, maxBlogs: 200 });
  const sent = [];
  const send = (job) => deliverExpressBlogMigration({
    base44: h.base44, jobId: job.id, webhookUrl: endpoint, webhookToken: 'test-token',
    fetchImpl: async (_url, options) => {
      sent.push(JSON.parse(options.body));
      return Response.json({ runId, status: 'queued' }, { status: 201 });
    },
  });
  await send(third.job);
  await send(second.job);
  await send(originalJob);
  await send(changed.job);
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(sent[1], sent[2]);
  assert.notEqual(sent[2].eventId, sent[3].eventId);
  assert.equal(sent[3].maxBlogs, 200);
});
