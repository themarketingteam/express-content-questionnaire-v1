import assert from 'node:assert/strict';
import test from 'node:test';
import { createExpressRetryHarness, retryAnswers, retryPayload } from './helpers/expressRetryHarness.mjs';
import { nextExpressRetryAt, expressRetryExclusion } from '../base44/shared/expressSubmissionRetryPolicy.ts';

const { deliverExpressRetryJob, recordExpressRetryFailure } = await import('../base44/shared/expressSubmissionRetry.ts');

test('clock-aligned retries skip the next hour boundary, including midnight and Chicago DST changes', () => {
  for (const [failed, due] of [
    ['2026-11-23T15:33:00-06:00', '2026-11-23T23:00:00.000Z'],
    ['2026-11-23T15:00:00-06:00', '2026-11-23T23:00:00.000Z'],
    ['2026-11-23T23:59:59-06:00', '2026-11-24T07:00:00.000Z'],
    ['2026-03-08T01:33:00-06:00', '2026-03-08T09:00:00.000Z'],
    ['2026-11-01T01:33:00-05:00', '2026-11-01T08:00:00.000Z'],
  ]) assert.equal(nextExpressRetryAt(failed), due);
});

test('receipt 500 is retained, waits until due, then recovers exactly once after a missed run', async () => {
  const h = await createExpressRetryHarness();
  const job = await h.admit();
  h.faults.createReceipt = 1;
  const failed = await h.run(job);
  assert.equal(failed.job.status, 'retry_waiting');
  assert.equal(failed.job.next_retry_at, '2026-11-24T01:00:00.000Z');
  assert.equal(h.tables.FormSubmission.length, 0);
  assert.equal(h.effects.fetches.length, 0);
  await h.run(job, '2026-11-24T00:59:59.000Z');
  assert.equal(h.effects.fetches.length, 0);
  const [first, overlap] = await Promise.all([h.run(job, '2026-11-24T02:00:00.000Z'), h.run(job, '2026-11-24T02:00:00.000Z')]);
  assert.equal(first.ok, true); assert.equal(overlap.ok, true);
  assert.equal(h.tables.FormSubmission.length, 1);
  assert.equal(h.effects.fetches.length, 1);
  assert.equal(h.draft.status, 'submitted');
  assert.deepEqual(JSON.parse(h.tables.FormSubmission[0].raw_responses_json), h.raw);
});

test('HTTP 500 delivery retries preserve one receipt and identical wire bytes/key; premature requests do nothing', async () => {
  const h = await createExpressRetryHarness();
  const job = await h.admit();
  h.faults.responseStatus = 500;
  const first = await h.run(job);
  assert.equal(first.job.status, 'retry_waiting');
  const due = first.job.next_retry_at;
  const early = await deliverExpressRetryJob({ base44: h.base44, job, draft: h.draft, lease: h.lease, now: '2026-11-24T00:30:00.000Z', webhookUrl: 'https://mock-webhook.invalid', fetchImpl: h.mockFetch });
  assert.equal(early.scheduled, true);
  assert.equal(early.job.next_retry_at, due);
  assert.equal(h.effects.fetches.length, 1);
  h.faults.responseStatus = 200;
  assert.equal((await h.run(job, due)).ok, true);
  assert.equal(h.effects.fetches.length, 2);
  assert.deepEqual(h.effects.fetches[0], h.effects.fetches[1]);
  assert.equal(h.tables.FormSubmission.length, 1);
  assert.equal((await h.run(job, '2026-12-01T00:00:00.000Z')).alreadyDelivered, true);
  assert.equal(h.effects.fetches.length, 2);
});

test('timeouts, stale interrupted sending, and lost acceptance writes are held rather than redelivered', async () => {
  for (const failure of ['timeout', 'ack']) {
    const h = await createExpressRetryHarness();
    const job = await h.admit();
    if (failure === 'timeout') h.faults.timeout = true;
    else h.faults.loseAcceptanceWrite = 1;
    const result = await h.run(job);
    assert.equal(result.job.status, 'delivery_unknown');
    await h.run(job, '2026-12-01T00:00:00.000Z');
    assert.equal(h.effects.fetches.length, 1);
  }
  const h = await createExpressRetryHarness();
  const job = await h.admit();
  h.faults.responseStatus = 500; await h.run(job);
  Object.assign(h.tables.ExpressSubmissionRetryJob[0], { status: 'processing', stage: 'delivery', delivery_started_at: '2026-11-23T23:00:00Z', idempotency_lock_expires_at: '2026-11-23T23:05:00Z' });
  const result = await deliverExpressRetryJob({ base44: h.base44, job, draft: h.draft, lease: h.lease, now: '2026-11-24T03:00:00Z', webhookUrl: 'https://mock-webhook.invalid', fetchImpl: h.mockFetch });
  assert.equal(result.job.status, 'delivery_unknown');
  assert.equal(h.effects.fetches.length, 1);
});

test('secured early intent recovers its new answers after final-save 500 only while the captured baseline is unchanged', async () => {
  const h = await createExpressRetryHarness({ identity: { business_name: '', domain: '' } });
  const intended = { ...retryAnswers(), differentiation: 'The exact newer answer explicitly submitted.' };
  const payload = retryPayload(intended);
  const register = await h.handler('registerExpressSubmissionIntent');
  const admitted = await register({ draftId: h.draft.id, sessionId: h.draft.session_id, accessKey: h.key, baseRevision: 1, rawResponses: intended, payload });
  assert.equal(admitted.status, 200);
  assert.equal(admitted.body.captured, true);
  const result = await h.run(h.tables.ExpressSubmissionRetryJob[0]);
  assert.equal(result.ok, true);
  assert.equal(h.draft.business_name, payload.metadata.business_name);
  assert.equal(h.draft.domain, payload.metadata.businessDomain);
  assert.deepEqual(JSON.parse(h.draft.responses_json), intended);
  assert.deepEqual(JSON.parse(h.tables.FormSubmission[0].raw_responses_json), intended);

  const other = await createExpressRetryHarness();
  const frozen = await other.admit({ admissionKind: 'explicit_submit_intent', rawResponses: intended, payload });
  other.draft.responses_json = JSON.stringify({ ...other.raw, differentiation: 'Later unconfirmed draft edit B' });
  other.draft.last_confirmed_revision += 1;
  const held = await other.run(frozen);
  assert.equal(held.job.status, 'needs_review');
  assert.equal(other.tables.FormSubmission.length, 0);
  assert.equal(other.effects.fetches.length, 0);
});

test('new valid explicit intent supersedes queued older content even when cancellation ACK fails or later save conflicts', async () => {
  const h = await createExpressRetryHarness();
  const register = await h.handler('registerExpressSubmissionIntent');
  const request = (raw, extras = {}) => ({ draftId: h.draft.id, sessionId: h.draft.session_id, accessKey: h.key,
    baseRevision: 1, rawResponses: raw, payload: retryPayload(raw), ...extras });
  await register(request(h.raw));
  const original = structuredClone(h.tables.ExpressSubmissionRetryJob[0]);
  // Full source pagination, rather than a newest-N shortcut, must find A.
  for (let index = 0; index < 105; index += 1) h.tables.ExpressSubmissionRetryJob.push({ ...original,
    id: `held-${index}`, job_key: `held-${index}`, status: 'needs_review', intent_sequence: 0, superseding_intent_admitted_at: '' });
  const next = { ...h.raw, differentiation: 'B was explicitly submitted after failed A.' };
  h.faults.failSupersessionWrite = 1;
  assert.equal((await register(request(next))).status, 200);
  const successor = h.tables.ExpressSubmissionRetryJob.find((row) => row.source_fingerprint !== original.source_fingerprint);
  assert.equal(successor.intent_sequence, 2);
  assert.equal(h.tables.ExpressSubmissionRetryJob[0].status, 'queued', 'The injected failed cancellation leaves A queued.');
  const repeated = await register(request(next));
  assert.equal(repeated.body.automaticRetry.id, successor.id);
  assert.equal(h.tables.ExpressSubmissionRetryJob.filter((row) => row.intent_sequence === 2).length, 1);
  // B's final save500 leaves the same baseline, but A still cannot win.
  const stopped = await h.run(original);
  assert.equal(stopped.job.status, 'cancelled');
  assert.equal(stopped.job.superseded_by_job_key, successor.job_key);
  assert.equal(stopped.job.raw_responses_json, original.raw_responses_json);
  assert.equal(h.tables.FormSubmission.length, 0);
  assert.equal(h.effects.fetches.length, 0);
  assert.equal((await h.run(successor)).ok, true);
  assert.deepEqual(JSON.parse(h.tables.FormSubmission[0].raw_responses_json), next);

  const held = await createExpressRetryHarness();
  const old = await held.admit({ admissionKind: 'explicit_submit_intent' });
  const validB = await held.admit({ admissionKind: 'explicit_submit_intent', rawResponses: next, payload: retryPayload(next) });
  await recordExpressRetryFailure({ base44: held.base44, job: validB, failure: { code: 'SUBMISSION_REVIEW_REQUIRED', status: 409, message: 'Later save conflict' } });
  assert.equal((await held.run(old)).job.status, 'cancelled', 'A valid admitted B stays a fence after a later conflict.');
  assert.equal(held.effects.fetches.length, 0);
  const replayA = await (await held.handler('registerExpressSubmissionIntent'))({ draftId: held.draft.id, sessionId: held.draft.session_id,
    accessKey: held.key, baseRevision: 1, rawResponses: held.raw, payload: held.payload });
  assert.equal(replayA.body.automaticRetry.status, 'cancelled', 'A cancelled content key is never revived by a stale callback.');
});

test('invalid/stale intentions cannot supersede and accepted, started, reviewed or manually stopped jobs stay unchanged', async () => {
  for (const extras of [{ baseRevision: 0 }, { holdForReview: true }, { invalidIdentity: true }, { invalidPayload: true }]) {
    const h = await createExpressRetryHarness();
    const original = await h.admit({ admissionKind: 'explicit_submit_intent' });
    const next = { ...h.raw, differentiation: 'Unusable B' };
    const payload = retryPayload(next);
    if (extras.invalidIdentity) payload.metadata.business_name = 'Another Company';
    if (extras.invalidPayload) payload.userdata.differentiation = 'Mismatched data';
    const register = await h.handler('registerExpressSubmissionIntent');
    await register({ draftId: h.draft.id, sessionId: h.draft.session_id, accessKey: h.key, baseRevision: 1,
      rawResponses: next, payload, ...extras });
    assert.equal(h.tables.ExpressSubmissionRetryJob[0].status, 'queued');
    assert.equal((await h.run(original)).ok, true);
  }
  for (const state of [{ status: 'succeeded', delivery_accepted_at: '2026-11-23T22:00:00Z' },
    { status: 'processing', stage: 'delivery', delivery_started_at: '2026-11-23T22:00:00Z' },
    { status: 'delivery_unknown' }, { status: 'needs_review' }, { status: 'cancelled' },
    { admission_kind: 'manual_force' }, { force_redelivery_count: 1 }, { automatic_enabled: false }]) {
    const h = await createExpressRetryHarness();
    const old = await h.admit({ admissionKind: 'explicit_submit_intent' });
    Object.assign(h.tables.ExpressSubmissionRetryJob[0], state);
    const before = structuredClone(h.tables.ExpressSubmissionRetryJob[0]);
    const next = { ...h.raw, differentiation: 'New valid explicit answer' };
    await h.admit({ admissionKind: 'explicit_submit_intent', rawResponses: next, payload: retryPayload(next) });
    assert.deepEqual(h.tables.ExpressSubmissionRetryJob[0], before, `Old ${old.id} state is retained.`);
  }
});

test('stale public fallback cannot checkpoint or finalize superseded A, including a failed cancellation write', async () => {
  for (const lostCancellation of [false, true]) {
    const h = await createExpressRetryHarness();
    const old = await h.admit({ admissionKind: 'explicit_submit_intent' });
    if (lostCancellation) h.faults.failSupersessionWrite = 1;
    const next = { ...h.raw, differentiation: 'B is the latest explicit submission' };
    const successor = await h.admit({ admissionKind: 'explicit_submit_intent', rawResponses: next, payload: retryPayload(next) });
    const before = h.draft.responses_json;
    const fallback = await h.handler('submitExpressQuestionnaireFallback');
    const result = await fallback({ draftId: h.draft.id, draftAccessKey: h.key, questionnaireSessionId: h.draft.session_id,
      rawResponses: h.raw, transformedPayload: h.payload });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.code, 'RETRY_INTENT_NOT_CURRENT');
    assert.equal(h.draft.responses_json, before);
    assert.equal(h.draft.final_submission_id, undefined);
    assert.equal(h.tables.QuestionnaireVersion.length, 0);
    assert.equal(h.tables.FormSubmission.length, 0);
    assert.equal(h.effects.fetches.length, 0);
    assert.equal(h.tables.ExpressSubmissionRetryJob.find((job) => job.id === old.id).status, 'cancelled');
    const repair = await h.handler('repairExpressQuestionnaireIntakeSubmission');
    const repaired = await repair({ draftId: h.draft.id, mode: 'repair_and_retry' });
    assert.equal(repaired.status, 409, JSON.stringify(repaired.body));
    assert.equal(repaired.body.code, 'RETRY_INTENT_NOT_CURRENT');
    assert.equal(h.tables.FormSubmission.length, 0, 'The protected repair route also honors the current-intent fence.');
    assert.equal((await h.run(successor)).ok, true);
    assert.deepEqual(JSON.parse(h.tables.FormSubmission[0].raw_responses_json), next);
  }
});

test('worker and retired schedule require admin; default and wrapped dry runs have zero writes or HTTP', async () => {
  const h = await createExpressRetryHarness();
  await h.admit();
  const worker = await h.handler('processExpressSubmissionRetries');
  for (const body of [{}, { dryRun: true }, { args: { dryRun: true } }]) {
    const before = h.effects.writes.length;
    const result = await worker(body);
    assert.equal(result.status, 200); assert.equal(result.body.dryRun, true);
    assert.equal(h.effects.writes.length, before); assert.equal(h.effects.fetches.length, 0);
  }
  const publicHarness = await createExpressRetryHarness({ role: null });
  assert.equal((await (await publicHarness.handler('processExpressSubmissionRetries'))({ dryRun: false })).status, 401);
  assert.equal((await (await publicHarness.handler('autoRepairRetryIntake'))({})).status, 401);
  const member = await createExpressRetryHarness({ role: 'user' });
  assert.equal((await (await member.handler('processExpressSubmissionRetries'))({ dryRun: false })).status, 403);
  assert.equal((await (await h.handler('autoRepairRetryIntake'))({})).body.reason, 'legacy_repair_worker_retired');
});

test('test/held sources, invalid snapshots, source edits, and corrupted frozen wire never reach the webhook', async () => {
  for (const identity of [{ business_name: 'SYNTHETIC DO NOT DELIVER' }, { domain: 'https://client.EXAMPLE./' }, { archived_at: '2026-11-01' }, { retention_hold: true }]) {
    assert.ok(expressRetryExclusion(identity));
    const h = await createExpressRetryHarness({ identity });
    const job = await h.admit(); await h.run(job);
    assert.equal(h.effects.fetches.length, 0);
  }
  const h = await createExpressRetryHarness();
  const job = await h.admit();
  h.tables.ExpressSubmissionRetryJob[0].outbound_payload_json = JSON.stringify({ metadata: {}, userdata: { differentiation: 'Corrupt wire' } });
  assert.equal((await h.run(job)).job.status, 'needs_review');
  assert.equal(h.tables.FormSubmission.length, 0);
  assert.equal(h.effects.fetches.length, 0);
  const dropped = await createExpressRetryHarness();
  dropped.faults.dropJobField = 'raw_responses_json';
  await assert.rejects(dropped.admit(), { code: 'RETRY_WRITE_UNVERIFIED' });
  await assert.rejects(dropped.admit(), { code: 'RETRY_WRITE_UNVERIFIED' }, 'An incomplete existing job cannot be acknowledged on a later request.');
  const heldLater = await createExpressRetryHarness();
  const heldJob = await heldLater.admit();
  heldLater.draft.retention_hold = true;
  assert.equal((await heldLater.run(heldJob)).job.status, 'needs_review');
  assert.equal(heldLater.effects.fetches.length, 0);
  const deleted = await createExpressRetryHarness();
  const orphan = await deleted.admit();
  deleted.tables.FormDraft.length = 0;
  assert.equal((await deleted.run(orphan)).job.status, 'needs_review');
  assert.equal(deleted.tables.FormDraft.length, 0, 'Missing sources are not recreated by the worker.');
  assert.equal(deleted.effects.fetches.length, 0);
});

test('actual fallback captures a failed receipt and the automatic worker later completes the same stored submission', async () => {
  const h = await createExpressRetryHarness();
  const fallback = await h.handler('submitExpressQuestionnaireFallback');
  h.faults.createReceipt = 1;
  const result = await fallback({ draftId: h.draft.id, draftAccessKey: h.key, questionnaireSessionId: h.draft.session_id,
    rawResponses: h.raw, transformedPayload: h.payload });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.submissionCreated, false);
  assert.equal(h.tables.ExpressSubmissionRetryJob.length, 1);
  assert.equal(h.tables.ExpressSubmissionRetryJob[0].status, 'retry_waiting');
  assert.equal(h.effects.fetches.length, 0);
  const due = h.tables.ExpressSubmissionRetryJob[0].next_retry_at;
  assert.equal((await h.run(h.tables.ExpressSubmissionRetryJob[0], due)).ok, true);
  assert.equal(h.tables.FormSubmission.length, 1);
  assert.equal(h.effects.fetches.length, 1);
});

test('public delivery permits only captured first-attempt compatibility and respects credentialed retry due/unknown states', async () => {
  const h = await createExpressRetryHarness();
  const fallback = await h.handler('submitExpressQuestionnaireFallback');
  const body = { draftId: h.draft.id, draftAccessKey: h.key, questionnaireSessionId: h.draft.session_id, rawResponses: h.raw, transformedPayload: h.payload };
  assert.equal((await fallback(body)).status, 200);
  const send = await h.handler('sendExpressToZapier');
  const changed = structuredClone(h.payload); changed.userdata.ideal_client = 'Changed arbitrary content';
  assert.equal((await send(changed)).status, 409);
  assert.equal(h.effects.fetches.length, 0);
  h.faults.responseStatus = 500;
  assert.equal((await send(h.payload)).status, 502, 'The cached old client can initiate only its captured initial delivery.');
  const due = h.tables.ExpressSubmissionRetryJob[0].next_retry_at;
  assert.equal((await send(h.payload)).status, 403);
  assert.equal((await send({ payload: h.payload, draftId: h.draft.id, draftAccessKey: h.key })).status, 409);
  assert.equal(h.tables.ExpressSubmissionRetryJob[0].next_retry_at, due);
  assert.equal(h.effects.fetches.length, 1);
  Object.assign(h.tables.ExpressSubmissionRetryJob[0], { status: 'processing', stage: 'delivery', delivery_started_at: '2020-01-01T00:00:00Z' });
  assert.equal((await send({ payload: h.payload, draftId: h.draft.id, draftAccessKey: h.key })).status, 504);
  assert.equal(h.tables.ExpressSubmissionRetryJob[0].status, 'delivery_unknown');
  assert.equal(h.effects.fetches.length, 1);
});

test('native sweeps progress past held/invalid pages without offset skips; read-only inventory can page fairly', async () => {
  const h = await createExpressRetryHarness();
  for (let index = 0; index < 5; index += 1) {
    const id = `failed-source-${index}`;
    const session = `failed_source_session_${index}_123456789012345`;
    const payload = structuredClone(h.payload);
    payload.metadata.questionnaire_session_id = session;
    payload.metadata.submit_attempt_id = `attempt-${index}-123456789012345`;
    const draft = { ...structuredClone(h.draft), id, session_id: session, status: 'submit_attempted',
      mapped_payload_json: JSON.stringify(payload), metadata_json: JSON.stringify(payload.metadata),
      submit_attempted_at: `2020-01-01T0${index}:00:00.000Z`, last_saved_at: `2020-01-01T0${index}:00:00.000Z`, created_date: `2020-01-01T0${index}:00:00.000Z`,
      ...(index === 1 ? { retention_hold: true } : {}) };
    h.tables.FormDraft.push(draft);
    if (index !== 0) h.tables.QuestionnaireVersion.push({ id: `checkpoint-${index}`, draft_id: id, session_id: session,
      version_type: 'submission_checkpoint', snapshot_json: JSON.stringify(draft), captured_at: draft.submit_attempted_at });
  }
  const worker = await h.handler('processExpressSubmissionRetries');
  const before = h.effects.writes.length;
  const page = await worker({ args: { dryRun: true, limit: 2, cursor: { draft: 2 } } });
  assert.equal(page.body.candidates[0].id, 'failed-source-2');
  assert.equal(h.effects.writes.length, before);
  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await worker({ dryRun: false, limit: 2 })).status, 200);
  assert.equal(h.tables.ExpressSubmissionRetryJob.length, 5);
  assert.equal(h.tables.ExpressSubmissionRetryJob.filter((job) => job.status === 'succeeded').length, 3);
  assert.equal(h.tables.FormSubmission.length, 3);
  assert.equal(h.effects.fetches.length, 3);
});

test('completed registration cannot create another job and stale client baselines remain held', async () => {
  const h = await createExpressRetryHarness();
  const register = await h.handler('registerExpressSubmissionIntent');
  assert.equal((await register({ draftId: h.draft.id, sessionId: h.draft.session_id, accessKey: 'wrong_valid_shape_access_key_12345678901234567890', baseRevision: 1, rawResponses: h.raw, payload: h.payload })).status, 403);
  assert.equal(h.tables.ExpressSubmissionRetryJob.length, 0);
  const changed = { ...h.raw, idealClient: 'A stale attempt' };
  const stale = await register({ draftId: h.draft.id, sessionId: h.draft.session_id, accessKey: h.key, baseRevision: 0, rawResponses: changed, payload: retryPayload(changed) });
  assert.equal(stale.body.automaticRetry.status, 'needs_review');
  const ownAutosave = await createExpressRetryHarness();
  ownAutosave.draft.last_confirmed_revision = 2;
  const exact = await (await ownAutosave.handler('registerExpressSubmissionIntent'))({ draftId: ownAutosave.draft.id,
    sessionId: ownAutosave.draft.session_id, accessKey: ownAutosave.key, baseRevision: 1, rawResponses: ownAutosave.raw, payload: ownAutosave.payload });
  assert.equal(exact.body.automaticRetry.status, 'queued', 'An already-saved exact snapshot is safe despite its pending revision ACK.');
  assert.equal(ownAutosave.tables.ExpressSubmissionRetryJob[0].intent_sequence, 1);
  assert.equal((await ownAutosave.run(ownAutosave.tables.ExpressSubmissionRetryJob[0])).ok, true);
  h.draft.status = 'submitted'; h.draft.final_submission_id = 'known-receipt';
  const count = h.tables.ExpressSubmissionRetryJob.length;
  assert.equal((await register({ draftId: h.draft.id, sessionId: h.draft.session_id, accessKey: h.key, baseRevision: 1, rawResponses: h.raw, payload: h.payload })).status, 409);
  assert.equal(h.tables.ExpressSubmissionRetryJob.length, count);
  const conflict = await createExpressRetryHarness();
  const hold = await conflict.handler('registerExpressSubmissionIntent');
  const held = await hold({ draftId: conflict.draft.id, sessionId: conflict.draft.session_id, accessKey: conflict.key, baseRevision: 1, rawResponses: conflict.raw, payload: conflict.payload, holdForReview: true });
  assert.equal(held.body.automaticRetry.status, 'needs_review', 'A known409 cannot be retried via the unchanged-baseline exception.');
  await conflict.run(conflict.tables.ExpressSubmissionRetryJob[0]);
  assert.equal(conflict.effects.fetches.length, 0);
});

test('protected recovery shows only queue metadata and verifies an explicit stop without changing answers', async () => {
  const h = await createExpressRetryHarness();
  const job = await h.admit();
  const original = h.draft.responses_json;
  const recovery = await h.handler('draftRecoveryData');
  const listed = await recovery({ action: 'listAutomaticRetries', draftId: h.draft.id });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.jobs[0].id, job.id);
  assert.equal(Object.hasOwn(listed.body.jobs[0], 'raw_responses_json'), false);
  assert.equal((await recovery({ action: 'cancelAutomaticRetry', jobId: job.id })).body.success, true);
  assert.equal(h.tables.ExpressSubmissionRetryJob[0].status, 'cancelled');
  await h.run(job, '2026-12-01T00:00:00Z');
  assert.equal(h.effects.fetches.length, 0);
  assert.equal(h.draft.responses_json, original);
});

test('accepted delivery cannot be downgraded by a delayed failure; explicit team redelivery stays separate', async () => {
  const h = await createExpressRetryHarness();
  const job = await h.admit();
  await h.run(job);
  const before = h.effects.writes.length;
  assert.equal((await recordExpressRetryFailure({ base44: h.base44, job, failure: { status: 500, message: 'Late stale failure' } })).status, 'succeeded');
  assert.equal(h.effects.writes.length, before);
  const manual = await h.handler('retryQuestionnaireIntakeSubmission');
  const noForce = await manual({ questionnaireSessionId: h.draft.session_id, payload: h.payload });
  assert.equal(noForce.body.success, true);
  assert.equal(h.effects.fetches.length, 1);
  assert.equal((await manual({ questionnaireSessionId: h.draft.session_id, payload: h.payload, forceRetry: true })).body.success, true);
  assert.equal(h.effects.fetches.length, 2);
  assert.equal(h.tables.FormSubmission.length, 1);
  await h.run(job, '2026-12-01T00:00:00Z');
  assert.equal(h.effects.fetches.length, 2);
});
