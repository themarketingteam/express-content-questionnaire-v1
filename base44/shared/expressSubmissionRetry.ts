import { expressBlogMigrationAdmission } from './expressBlogMigration.ts';
import { withSubmissionSessionLease } from './submissionCoordinator.ts';
import { createQuestionnaireVersion } from './questionnaireVersions.ts';
import { inspectExpressSubmissionIntegrity, requireExpressRecoveryReceipt } from './expressSubmissionIntegrity.js';
import { organizedPayloadRecordFields, validateExpressOrganizerLimits } from './pageOrganizerContract.js';
import { EXPRESS_RETRY_VERSION, EXPRESS_RETRY_TERMINAL, expressRetryExclusion, expressRetryError, isExpressRetryDue, nextExpressRetryAt } from './expressSubmissionRetryPolicy.ts';

const parse = (value: any) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };
const object = (value: any) => value && typeof value === 'object' && !Array.isArray(value);
const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical) : object(value)
  ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
const same = (left: any, right: any) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const error = (code: string, message: string, status = 409) => Object.assign(new Error(message), { code, status });
const clock = (now: any) => new Date(typeof now === 'function' ? now() : now || Date.now()).toISOString();
const jobs = (base44: any) => base44.asServiceRole.entities.ExpressSubmissionRetryJob;

// Read every page: review/held jobs must not hide an older runnable intent.
async function sourceRetryJobs(base44: any, draftId: string, sessionId: string) {
  const rows: any[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await jobs(base44).filter({ source_draft_id: draftId, source_session_id: sessionId }, 'id', 100, offset);
    rows.push(...page);
    if (page.length < 100) return rows;
  }
}

const maySupersede = (job: any) => job.stage === 'submission' && !job.submission_id && !job.delivery_started_at && !job.delivery_accepted_at
  && job.admission_kind !== 'manual_force' && !job.force_redelivery_count && job.automatic_enabled !== false
  && ['queued', 'retry_waiting', 'processing'].includes(job.status);
const admittedIntent = (job: any) => job.admission_kind === 'explicit_submit_intent'
  && Number.isSafeInteger(job.intent_sequence) && job.intent_sequence > 0 && Boolean(job.superseding_intent_admitted_at);

async function supersedeJob(base44: any, job: any, successor: any, lease: any, now?: any) {
  await lease.assertOwned();
  job = await jobs(base44).get(job.id);
  if (!maySupersede(job)) return job;
  return updateJob(base44, job, { status: 'cancelled', automatic_enabled: false, next_retry_at: '',
    superseded_by_job_key: successor.job_key,
    last_error_json: JSON.stringify({ code: 'SUBMISSION_INTENT_SUPERSEDED', message: 'A newer explicit submission replaced this queued attempt.', supersededByJobKey: successor.job_key }) }, now);
}

/** A durable successor remains a fence even when its later final save needs review. */
async function fenceSupersededIntent(base44: any, job: any, lease: any, now?: any) {
  if (!maySupersede(job)) return job;
  const rows = await sourceRetryJobs(base44, job.source_draft_id, job.source_session_id);
  const successor = rows.filter((row) => row.id !== job.id && admittedIntent(row)
    && Number(row.intent_sequence) > Number(job.intent_sequence || 0))
    .sort((left, right) => right.intent_sequence - left.intent_sequence || String(right.id).localeCompare(String(left.id)))[0];
  return successor ? supersedeJob(base44, job, successor, lease, now) : job;
}

/** Public persistence must honor the same fence before changing any answers. */
export async function assertCurrentExpressRetryIntent({ base44, job, lease, now = undefined, allowReview = false }: any) {
  job = await jobs(base44).get(job.id);
  job = await fenceSupersededIntent(base44, job, lease, now);
  if (job.status === 'cancelled' || (!allowReview && ['needs_review', 'delivery_unknown'].includes(job.status))) {
    throw error('RETRY_INTENT_NOT_CURRENT', 'This submission attempt was replaced or held for review. Reload the current questionnaire before submitting.');
  }
  return job;
}

export async function expressRetryFingerprint(value: any): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical(value))));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function expressRetrySourceFingerprint(draft: any, raw: any = parse(draft?.responses_json)) {
  return expressRetryFingerprint({ raw, business_name: String(draft?.business_name || '').trim().toLowerCase(), domain: String(draft?.domain || draft?.business_domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '') });
}

export function expressRetrySummary(job: any) {
  if (!job) return null;
  return Object.fromEntries(['id', 'job_key', 'source_draft_id', 'source_session_id', 'source_intake_id', 'submission_id', 'status', 'stage', 'next_retry_at', 'attempt_count', 'first_failed_at', 'last_attempt_at', 'last_error_json', 'delivery_http_status', 'delivery_accepted_at', 'exclusion_reason', 'automatic_enabled', 'force_redelivery_count'].map((key) => [key, job[key] ?? null]));
}

async function updateJob(base44: any, job: any, values: any, now?: any, completingIntent = false, manualUnknownRedelivery = false) {
  const current = await jobs(base44).get(job.id);
  const mayCompleteIntent = completingIntent && current.status === 'needs_review' && !object(parse(current.mapped_payload_json)?.userdata);
  const mayRedeliverUnknown = manualUnknownRedelivery && current.status === 'delivery_unknown' && values.status === 'processing';
  if ((current.delivery_accepted_at || (EXPRESS_RETRY_TERMINAL.has(current.status) && !mayCompleteIntent && !mayRedeliverUnknown)) && values.status && values.status !== current.status) {
    throw error('RETRY_TERMINAL_STATE', 'The retry state changed. Reload before taking another action.');
  }
  const next = { ...values, state_revision: Number(current.state_revision || 0) + 1, updated_at_server: clock(now) };
  const changed = await jobs(base44).updateMany({ id: job.id, state_revision: current.state_revision ?? null,
    status: current.status, delivery_accepted_at: current.delivery_accepted_at ?? null }, { $set: next });
  if (Number(changed?.updated) !== 1) throw error('RETRY_STATE_CHANGED', 'The retry state changed before this update.');
  const saved = await jobs(base44).get(job.id);
  if (!saved || !Object.entries(next).every(([key, value]) => same(saved[key], value))) throw error('RETRY_WRITE_UNVERIFIED', 'The automatic retry checkpoint could not be verified.', 503);
  return saved;
}

export function buildExpressRetryWirePayload(payload: any) {
  const meta = payload?.metadata || {};
  const domain = String(meta.businessDomain || meta.business_domain || '').replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '').trim();
  return {
    metadata: {
      ...(meta.questionnaire_payload_version !== undefined ? { questionnaire_payload_version: meta.questionnaire_payload_version } : {}),
      business_name: meta.business_name || '', businessDomain: domain, business_domain: domain,
      submission_datetime: meta.submission_datetime || '', service_type: 'express',
      questionnaire_session_id: meta.questionnaire_session_id || '', submit_attempt_id: meta.submit_attempt_id || '',
    },
    userdata: structuredClone(payload?.userdata || {}),
  };
}

/** Caller owns the existing draft/session lease; no helper reacquires it. */
export async function prepareExpressRetryJob({ base44, draft, lease, rawResponses = undefined, payload = undefined, intakeId = '', versionId = '', failure = null, admissionKind = 'server_fallback', trustedManual = false, reviewReason = '', now = undefined }: any) {
  await lease.assertOwned();
  const raw = rawResponses === undefined ? parse(draft.responses_json) : parse(rawResponses);
  const blogMigration = expressBlogMigrationAdmission(raw, admissionKind);
  const mapped = payload === undefined ? parse(draft.mapped_payload_json) : parse(payload);
  const timestamp = clock(now);
  const meta = mapped?.metadata || parse(draft.metadata_json) || {};
  const attemptedIdentity = { ...draft, business_name: meta.business_name || draft.business_name || '', domain: meta.businessDomain || meta.business_domain || draft.domain || '' };
  const sourceFingerprint = await expressRetrySourceFingerprint(attemptedIdentity, raw);
  const jobKey = `express:${draft.id}:${sourceFingerprint}`;
  const matches = await jobs(base44).filter({ job_key: jobKey }, 'created_date', 2);
  if (matches.length > 1) throw error('AMBIGUOUS_RETRY_JOB', 'Duplicate automatic retry jobs require review.');
  if (matches[0]) {
    const existing = matches[0];
    if (existing.source_draft_id !== String(draft.id) || existing.source_session_id !== String(draft.session_id)
      || existing.source_fingerprint !== sourceFingerprint || typeof existing.raw_responses_json !== 'string'
      || !same(parse(existing.raw_responses_json), raw) || typeof existing.mapped_payload_json !== 'string'
      || typeof existing.outbound_payload_json !== 'string' || !existing.content_fingerprint || !existing.delivery_key
      || !Number.isSafeInteger(existing.state_revision)) throw error('RETRY_WRITE_UNVERIFIED', 'The retained automatic retry capture is incomplete and requires review.', 503);
    const previous = parse(existing.mapped_payload_json);
    if (existing.admission_kind === 'explicit_submit_intent' && !reviewReason && !object(previous?.userdata) && object(mapped?.userdata)
      && inspectExpressSubmissionIntegrity(raw, mapped).ok && validateExpressOrganizerLimits(mapped).ok
      && !expressRetryExclusion(draft) && !['excluded', 'cancelled', 'succeeded', 'delivery_unknown'].includes(existing.status)) {
      const meta = mapped.metadata || {};
      if (existing.submission_attempt_id && existing.submission_attempt_id !== meta.submit_attempt_id) return existing;
      return updateJob(base44, existing, {
        mapped_payload_json: JSON.stringify(mapped), outbound_payload_json: JSON.stringify(buildExpressRetryWirePayload(mapped)),
        content_fingerprint: await expressRetryFingerprint({ raw, userdata: mapped.userdata, identity: { business_name: meta.business_name || draft.business_name || '', domain: meta.businessDomain || meta.business_domain || draft.domain || '' } }),
        submission_attempt_id: existing.submission_attempt_id || String(meta.submit_attempt_id || ''),
        status: 'queued', automatic_enabled: true, next_retry_at: existing.next_retry_at || nextExpressRetryAt(existing.created_at_server || clock(now)), last_error_json: '',
      }, now, true);
    }
    return existing;
  }
  const excluded = expressRetryExclusion(draft) || expressRetryExclusion({ ...meta, domain: meta.businessDomain || meta.business_domain, diagnostics_json: draft.draft_metadata_json });
  const integrity = inspectExpressSubmissionIntegrity(raw, mapped);
  const limits = validateExpressOrganizerLimits(mapped || {});
  const hasAttempt = typeof meta.submit_attempt_id === 'string' && Boolean(meta.submit_attempt_id.trim());
  const valid = !reviewReason && integrity.ok && limits.ok && object(mapped?.metadata) && Boolean(meta.business_name) && (hasAttempt || trustedManual);
  const status = excluded ? 'excluded' : valid ? 'queued' : 'needs_review';
  const earlier = status === 'queued' && admissionKind === 'explicit_submit_intent'
    ? await sourceRetryJobs(base44, String(draft.id), String(draft.session_id)) : [];
  const intentSequence = status === 'queued' && admissionKind === 'explicit_submit_intent'
    ? Math.max(0, ...earlier.map((job) => Number.isSafeInteger(job.intent_sequence) ? job.intent_sequence : 0)) + 1 : 0;
  const record = {
    ...blogMigration,
    job_key: jobKey, source_draft_id: String(draft.id), source_intake_id: intakeId,
    source_session_id: String(draft.session_id), source_version_id: versionId,
    submission_attempt_id: String(meta.submit_attempt_id || ''), submission_id: '',
    content_fingerprint: await expressRetryFingerprint({ raw, userdata: mapped?.userdata || null, identity: { business_name: meta.business_name || draft.business_name || '', domain: meta.businessDomain || meta.business_domain || draft.domain || '' } }),
    source_fingerprint: sourceFingerprint, raw_responses_json: JSON.stringify(raw),
    baseline_source_fingerprint: await expressRetrySourceFingerprint(draft), baseline_revision: Number(draft.last_confirmed_revision || 0),
    mapped_payload_json: JSON.stringify(mapped), outbound_payload_json: JSON.stringify(buildExpressRetryWirePayload(mapped)),
    status, stage: 'submission', automatic_enabled: status === 'queued', attempt_count: 0, state_revision: 0,
    first_failed_at: failure ? timestamp : '', next_retry_at: status === 'queued' ? nextExpressRetryAt(timestamp) : '',
    last_attempt_at: '', last_error_json: reviewReason ? JSON.stringify({ code: 'INVALID_RETRY_SNAPSHOT', message: reviewReason }) : failure ? JSON.stringify(expressRetryError(failure)) : valid ? '' : JSON.stringify({ code: 'INVALID_RETRY_SNAPSHOT', message: 'The captured submission requires review before automatic retry.' }),
    delivery_key: `express-delivery:${jobKey}`, delivery_started_at: '', delivery_accepted_at: '',
    delivery_http_status: 0, force_redelivery_count: 0, created_at_server: timestamp, updated_at_server: timestamp,
    admission_kind: admissionKind, exclusion_reason: excluded,
    intent_sequence: intentSequence, superseding_intent_admitted_at: intentSequence ? timestamp : '', superseded_by_job_key: '',
    idempotency_lock_token: '', idempotency_lock_key: '', idempotency_lock_expires_at: '',
    retention_policy: 'indefinite_until_manual_deletion', retention_policy_version: '2026-08-18', retention_protected_at: timestamp,
  };
  const created = await jobs(base44).create(record);
  const saved = await jobs(base44).get(created.id);
  for (const key of ['job_key', 'source_draft_id', 'source_session_id', 'source_fingerprint', 'baseline_source_fingerprint', 'baseline_revision', 'content_fingerprint', 'raw_responses_json', 'mapped_payload_json', 'outbound_payload_json', 'status', 'stage', 'automatic_enabled', 'next_retry_at', 'state_revision', 'delivery_key', 'delivery_accepted_at', 'intent_sequence', 'superseding_intent_admitted_at']) {
    if (!same(saved?.[key], (record as any)[key])) throw error('RETRY_WRITE_UNVERIFIED', 'The automatic retry capture could not be verified.', 503);
  }
  // This is cleanup, not the safety boundary. If its write/ACK fails, the
  // processing fence still discovers the independently durable successor.
  if (intentSequence) for (const previous of earlier) {
    if (maySupersede(previous) && Number(previous.intent_sequence || 0) < intentSequence) {
      await supersedeJob(base44, previous, saved, lease, now).catch(() => undefined);
    }
  }
  return saved;
}

export async function recordExpressRetryFailure({ base44, job, failure, ambiguous = false, now = undefined }: any) {
  if (!job) return job;
  job = await jobs(base44).get(job.id);
  if (job.delivery_accepted_at || EXPRESS_RETRY_TERMINAL.has(job.status)) return job;
  const timestamp = clock(now);
  const details = expressRetryError(failure);
  const status = ambiguous ? 'delivery_unknown' : details.review ? 'needs_review' : 'retry_waiting';
  return updateJob(base44, job, { status, first_failed_at: job.first_failed_at || timestamp,
    next_retry_at: status === 'retry_waiting' ? nextExpressRetryAt(timestamp) : '',
    last_attempt_at: timestamp, last_error_json: JSON.stringify(details),
    delivery_http_status: details.httpStatus, automatic_enabled: status === 'retry_waiting',
    idempotency_lock_token: '', idempotency_lock_expires_at: '' }, now);
}

export function expressRetryReceiptMarkers(job: any) {
  return { automatic_retry_intent_version: EXPRESS_RETRY_VERSION, automatic_retry_job_key: job.job_key,
    automatic_retry_next_at: job.next_retry_at || '', automatic_retry_admitted_at: '', automatic_retry_delivery_state: job.delivery_accepted_at ? 'accepted' : 'pending' };
}

export function hasKnownExpressDeliveryFailure(...values: any[]): boolean {
  return values.some((value) => {
    const parsed = parse(value);
    if (!parsed) return false;
    const text = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    if (/timeout|timed out|aborted|network|unknown/i.test(text) && !/WEBHOOK_HTTP_/i.test(text)) return false;
    const status = Number(parsed.httpStatus || parsed.status || parsed.responseStatus || parsed.zapierStatus || parsed.code || 0);
    return status === 429 || (status >= 500 && status <= 599) || /(?:WEBHOOK_HTTP_|HTTP\s*|returned\s+)(?:429|5\d\d)/i.test(text);
  });
}

export async function attachExpressRetryReceipt({ base44, job, receipt, now = undefined }: any) {
  requireExpressRecoveryReceipt(receipt, parse(job.mapped_payload_json), job.raw_responses_json);
  const accepted = job.delivery_accepted_at || receipt.zapier_sent === true || receipt.zapier_delivery_status === 'sent';
  const saved = await updateJob(base44, job, { submission_id: receipt.id, stage: 'delivery',
    status: accepted ? 'succeeded' : ['excluded', 'needs_review', 'delivery_unknown', 'cancelled', 'retry_waiting'].includes(job.status) ? job.status : 'submitted',
    ...(accepted ? { delivery_accepted_at: job.delivery_accepted_at || receipt.zapier_sent_at || clock(now), next_retry_at: '', automatic_enabled: false } : {}) }, now);
  await base44.asServiceRole.entities.FormSubmission.update(receipt.id, { automatic_retry_admitted_at: clock(now) });
  return saved;
}

export async function linkExpressRetryIntake({ base44, job, intake }: any) {
  if (!intake?.id) return job;
  if (!job.source_intake_id) job = await updateJob(base44, job, { source_intake_id: intake.id });
  await base44.asServiceRole.entities.FormSubmissionIntake.update(intake.id, { automatic_retry_job_key: job.job_key, automatic_retry_intent_version: EXPRESS_RETRY_VERSION });
  return job;
}

function mapRetryReceipt(job: any, payload: any, raw: any) {
  const meta = payload.metadata;
  const ud = payload.userdata;
  const record: any = { ...structuredClone(ud), ...organizedPayloadRecordFields(payload),
    business_name: meta.business_name, business_domain: meta.businessDomain || meta.business_domain || '',
    user_email: meta.user_email || '', service_type: 'express', submission_datetime: meta.submission_datetime,
    questionnaire_session_id: job.source_session_id, submit_attempt_id: job.submission_attempt_id,
    linked_draft_id: job.source_draft_id, raw_responses_json: JSON.stringify(raw), transformed_payload_json: job.mapped_payload_json,
    zapier_delivery_status: 'not_attempted', zapier_sent: false, zapier_attempt_count: 0,
    retention_policy: 'indefinite_until_manual_deletion', retention_policy_version: '2026-08-18', retention_protected_at: job.created_at_server,
    ...expressRetryReceiptMarkers(job),
  };
  record.company_goals = Array.isArray(ud.company_goals) ? ud.company_goals : ud.company_goals ? [ud.company_goals] : [];
  return record;
}

async function verifySource(job: any, draft: any, base44: any) {
  const excluded = expressRetryExclusion(draft);
  if (excluded) throw error('RETRY_SOURCE_EXCLUDED', 'This questionnaire is excluded from automatic delivery.');
  const currentFingerprint = await expressRetrySourceFingerprint(draft);
  const unchangedBaseline = job.admission_kind === 'explicit_submit_intent'
    && currentFingerprint === job.baseline_source_fingerprint
    && Number(draft.last_confirmed_revision || 0) === Number(job.baseline_revision);
  if (draft.id !== job.source_draft_id || draft.session_id !== job.source_session_id
    || (currentFingerprint !== job.source_fingerprint && !unchangedBaseline)) throw error('RETRY_SOURCE_CHANGED', 'The saved answers changed after this submission attempt. Review is required.');
  const raw = parse(job.raw_responses_json);
  const payload = parse(job.mapped_payload_json);
  const meta = payload?.metadata || {};
  const attemptedIdentity = { ...draft, business_name: meta.business_name || draft.business_name || '', domain: meta.businessDomain || meta.business_domain || draft.domain || '' };
  if (await expressRetrySourceFingerprint(attemptedIdentity, raw) !== job.source_fingerprint
    || await expressRetryFingerprint({ raw, userdata: payload?.userdata || null, identity: { business_name: meta.business_name || draft.business_name || '', domain: meta.businessDomain || meta.business_domain || draft.domain || '' } }) !== job.content_fingerprint
    || !same(parse(job.outbound_payload_json), buildExpressRetryWirePayload(payload))) throw error('INVALID_RETRY_SNAPSHOT', 'The retained retry snapshot no longer matches its fingerprint.');
  if (job.source_intake_id) {
    const intake = await base44.asServiceRole.entities.FormSubmissionIntake.get(job.source_intake_id);
    if (intake && expressRetryExclusion(intake)) throw error('RETRY_SOURCE_EXCLUDED', 'The source intake is held or excluded.');
  }
}

export async function deliverExpressRetryJob({ base44, job, draft, lease, webhookUrl, fetchImpl = fetch, force = false, now = undefined, attemptCounted = false, allowEarlyRetry = false, allowAutomaticBlogMigration = true }: any): Promise<any> {
  job = await jobs(base44).get(job.id);
  job = await fenceSupersededIntent(base44, job, lease, now);
  const timestamp = clock(now);
  const previouslyAccepted = Boolean(job.delivery_accepted_at || job.status === 'succeeded');
  const previouslyUnknown = job.status === 'delivery_unknown';
  if (previouslyAccepted && !force) return { ok: true, alreadyDelivered: true, job, submissionId: job.submission_id };
  if (job.status === 'processing' && job.stage === 'delivery' && job.delivery_started_at && !force) {
    job = await recordExpressRetryFailure({ base44, job, failure: error('DELIVERY_OUTCOME_UNKNOWN', 'An interrupted delivery requires review.'), ambiguous: true, now });
    return { ok: false, unknown: true, job, error: 'An interrupted delivery requires review.' };
  }
  if (job.status === 'retry_waiting' && !force && !allowEarlyRetry && Date.parse(job.next_retry_at || '') > Date.parse(timestamp)) return { ok: false, scheduled: true, job, error: 'A retry is already scheduled.' };
  if (['cancelled', 'excluded', 'needs_review'].includes(job.status) || (previouslyUnknown && !force)) return { ok: false, held: true, job, error: 'This retry is held for review.' };
  await verifySource(job, draft, base44);
  const payload = parse(job.mapped_payload_json);
  const raw = parse(job.raw_responses_json);
  if (!inspectExpressSubmissionIntegrity(raw, payload).ok || !validateExpressOrganizerLimits(payload).ok) throw error('INVALID_RETRY_SNAPSHOT', 'The stored retry payload is invalid.');
  const receipt = await base44.asServiceRole.entities.FormSubmission.get(job.submission_id);
  if (expressRetryExclusion(receipt)) throw error('RETRY_SOURCE_EXCLUDED', 'The saved receipt is held or excluded.');
  requireExpressRecoveryReceipt(receipt, payload, raw);
  if ((receipt.zapier_sent === true || receipt.zapier_delivery_status === 'sent') && !force) {
    job = await attachExpressRetryReceipt({ base44, job, receipt, now });
    return { ok: true, alreadyDelivered: true, job, submissionId: receipt.id };
  }
  if (!webhookUrl) {
    job = await recordExpressRetryFailure({ base44, job, failure: error('WEBHOOK_NOT_CONFIGURED', 'Express delivery is not configured.', 503), now });
    return { ok: false, job, error: 'Express delivery is not configured.' };
  }
  await lease.assertOwned();
  job = await updateJob(base44, job, {
    status: previouslyAccepted ? 'succeeded' : 'processing', stage: 'delivery', delivery_started_at: timestamp,
    last_attempt_at: timestamp, attempt_count: Number(job.attempt_count || 0) + (attemptCounted ? 0 : 1),
    idempotency_lock_token: lease.token || 'session-lease', idempotency_lock_expires_at: new Date(Date.parse(timestamp) + 300_000).toISOString(),
    ...(force ? { force_redelivery_count: Number(job.force_redelivery_count || 0) + 1, last_forced_at: timestamp } : {}),
  }, now, false, force && previouslyUnknown);
  try {
    await base44.asServiceRole.entities.FormSubmission.update(receipt.id, { automatic_retry_delivery_state: 'sending', automatic_retry_job_key: job.job_key });
    const confirmed = await base44.asServiceRole.entities.FormSubmission.get(receipt.id);
    if (confirmed.automatic_retry_delivery_state !== 'sending' || confirmed.automatic_retry_job_key !== job.job_key) throw error('RETRY_WRITE_UNVERIFIED', 'The delivery-start checkpoint was not confirmed.', 503);
  } catch (failure) {
    if (!previouslyAccepted) job = await recordExpressRetryFailure({ base44, job, failure, ambiguous: previouslyUnknown, now });
    return { ok: false, job, error: 'The delivery-start checkpoint could not be confirmed.' };
  }
  let response;
  try {
    response = await fetchImpl(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': job.delivery_key },
      body: job.outbound_payload_json, signal: AbortSignal.timeout(8000) });
  } catch {
    const failure = error('DELIVERY_OUTCOME_UNKNOWN', 'The delivery result is unknown. Automatic redelivery is held to prevent duplicate processing.', 504);
    if (previouslyAccepted) job = await updateJob(base44, job, { last_error_json: JSON.stringify(expressRetryError(failure)) }, now);
    else job = await recordExpressRetryFailure({ base44, job, failure, ambiguous: true, now });
    await base44.asServiceRole.entities.FormSubmission.update(receipt.id, { automatic_retry_delivery_state: 'unknown', automatic_retry_next_at: '', zapier_error_json: JSON.stringify(expressRetryError(failure)) }).catch(() => undefined);
    return { ok: false, unknown: true, job, error: failure.message };
  }
  if (!response.ok) {
    const failure = error(`WEBHOOK_HTTP_${response.status}`, `Express webhook returned HTTP ${response.status}.`, response.status);
    if (previouslyAccepted) job = await updateJob(base44, job, { last_error_json: JSON.stringify(expressRetryError(failure)), delivery_http_status: response.status }, now);
    else job = await recordExpressRetryFailure({ base44, job, failure, ambiguous: previouslyUnknown, now });
    await base44.asServiceRole.entities.FormSubmission.update(receipt.id, { automatic_retry_delivery_state: previouslyAccepted ? 'accepted' : previouslyUnknown ? 'unknown' : 'pending',
      automatic_retry_next_at: job.next_retry_at || '', zapier_delivery_status: previouslyAccepted ? 'sent' : 'failed', zapier_error_json: JSON.stringify(expressRetryError(failure)) }).catch(() => undefined);
    return { ok: false, job, error: failure.message, httpStatus: response.status };
  }
  // Persist acceptance before any receipt/UI bookkeeping. If this write loses
  // its acknowledgment, processing remains ambiguous and the worker holds it.
  try {
    job = await updateJob(base44, job, { status: 'succeeded', stage: 'delivery', delivery_accepted_at: job.delivery_accepted_at || timestamp,
      delivery_http_status: response.status, next_retry_at: '', automatic_enabled: false, last_error_json: '',
      ...(!previouslyAccepted && !allowAutomaticBlogMigration && job.blog_migration_automatic ? { blog_migration_automatic: false } : {}), idempotency_lock_token: '', idempotency_lock_expires_at: '' }, now);
  } catch {
    try { job = await jobs(base44).get(job.id); if (!job.delivery_accepted_at) job = await recordExpressRetryFailure({ base44, job, failure: error('DELIVERY_ACK_UNKNOWN', 'Delivery was accepted, but its saved acknowledgment could not be confirmed.', 503), ambiguous: true, now }); } catch { /* A retained processing attempt is reconciled as unknown, never resent. */ }
    return { ok: false, unknown: true, job, error: 'Delivery acceptance could not be durably confirmed.' };
  }
  await base44.asServiceRole.entities.FormSubmission.update(receipt.id, { zapier_sent: true, zapier_delivery_status: 'sent', zapier_sent_at: timestamp,
    zapier_error_json: '', zapier_attempt_count: Number(receipt.zapier_attempt_count || 0) + 1,
    ...(force ? { resubmit_count: Number(receipt.resubmit_count || 0) + 1 } : {}),
    automatic_retry_delivery_state: 'accepted', automatic_retry_next_at: '' }).catch(() => undefined);
  return { ok: true, job, submissionId: receipt.id };
}

/** Same-session processing core shared by automatic and protected manual retry. */
export async function processExpressRetryJobLocked({ base44, job, draft, lease, webhookUrl, fetchImpl = fetch, force = false, automatic = true, now = undefined }: any): Promise<any> {
  job = await jobs(base44).get(job.id);
  job = await fenceSupersededIntent(base44, job, lease, now);
  if (job.delivery_accepted_at && !force) return { ok: true, alreadyDelivered: true, job, submissionId: job.submission_id };
  if (automatic && !isExpressRetryDue(job, clock(now))) return { ok: false, skipped: true, job };
  if (job.status === 'processing' && job.stage === 'delivery' && job.delivery_started_at) {
    job = await recordExpressRetryFailure({ base44, job, failure: error('DELIVERY_OUTCOME_UNKNOWN', 'An interrupted delivery requires review.'), ambiguous: true, now });
    return { ok: false, unknown: true, job };
  }
  if (EXPRESS_RETRY_TERMINAL.has(job.status) && !(force && ['succeeded', 'delivery_unknown'].includes(job.status))) return { ok: false, held: true, job };
  try {
    await verifySource(job, draft, base44);
    const payload = parse(job.mapped_payload_json);
    const raw = parse(job.raw_responses_json);
    if (!inspectExpressSubmissionIntegrity(raw, payload).ok || !validateExpressOrganizerLimits(payload).ok) throw error('INVALID_RETRY_SNAPSHOT', 'The captured submission requires review.');
    const matches = job.submission_id ? [await base44.asServiceRole.entities.FormSubmission.get(job.submission_id)]
      : await base44.asServiceRole.entities.FormSubmission.filter({ questionnaire_session_id: job.source_session_id }, '-created_date', 2);
    if (matches.length > 1) throw error('AMBIGUOUS_RETRY_RECEIPT', 'Multiple receipts require recovery review.');
    let receipt = matches[0];
    if (receipt && expressRetryExclusion(receipt)) throw error('RETRY_SOURCE_EXCLUDED', 'The saved receipt is held or excluded.');
    if (receipt && !force && !receipt.automatic_retry_intent_version && job.admission_kind === 'retained_failed_attempt'
      && receipt.zapier_sent !== true && receipt.zapier_delivery_status !== 'sent'
      && !hasKnownExpressDeliveryFailure(receipt.zapier_error_json)) {
      job = await recordExpressRetryFailure({ base44, job, failure: error('HISTORICAL_DELIVERY_UNKNOWN', 'The historical delivery result is unknown. Team review is required.'), ambiguous: true, now });
      return { ok: false, unknown: true, job };
    }
    const timestamp = clock(now);
    if (!receipt) {
      job = await updateJob(base44, job, { status: 'processing', stage: 'submission', last_attempt_at: timestamp,
        attempt_count: Number(job.attempt_count || 0) + 1, idempotency_lock_token: lease.token || 'session-lease',
        idempotency_lock_expires_at: new Date(Date.parse(timestamp) + 300_000).toISOString() }, now);
      await lease.assertOwned();
      receipt = await base44.asServiceRole.entities.FormSubmission.create(mapRetryReceipt(job, payload, raw));
      receipt = await base44.asServiceRole.entities.FormSubmission.get(receipt.id);
    }
    job = await attachExpressRetryReceipt({ base44, job, receipt, now });
    if (!draft.final_submission_id) {
      const frozenAnswers = { business_name: payload.metadata.business_name, domain: payload.metadata.businessDomain || payload.metadata.business_domain || '',
        responses_json: job.raw_responses_json, mapped_payload_json: job.mapped_payload_json,
        metadata_json: JSON.stringify(payload.metadata), userdata_json: JSON.stringify(payload.userdata) };
      const next = { ...draft, ...frozenAnswers, status: 'submitted', final_submission_id: receipt.id, submitted_at: timestamp };
      const version = await createQuestionnaireVersion({ base44, draft: next, previous: draft, versionType: 'submitted_snapshot', sourceRecordId: receipt.id, capturedAt: timestamp, versionKey: `${draft.id}:submitted:${receipt.id}` });
      if (!version?.id) throw error('RETRY_HISTORY_UNVERIFIED', 'Submission history was not confirmed.', 503);
      draft = await lease.update({ ...frozenAnswers, status: 'submitted', final_submission_id: receipt.id, submitted_at: timestamp, last_materialized_version_id: version.id });
    }
    return await deliverExpressRetryJob({ base44, job, draft, lease, webhookUrl, fetchImpl, force, now, attemptCounted: !matches[0], allowEarlyRetry: !automatic, allowAutomaticBlogMigration: automatic });
  } catch (failure) {
    job = await recordExpressRetryFailure({ base44, job, failure, now });
    return { ok: false, job, error: expressRetryError(failure).message };
  }
}

export async function processExpressRetryJob({ base44, jobId, webhookUrl, fetchImpl = fetch, now = undefined, automatic = true, force = false }: any) {
  const job = await jobs(base44).get(jobId);
  try {
    return await withSubmissionSessionLease({ base44, sessionId: job.source_session_id, authority: { trustedDraftId: job.source_draft_id }, purpose: `exact-hourly-retry:${job.id}`,
      operation: async (draft: any, lease: any) => processExpressRetryJobLocked({ base44, job, draft, lease, webhookUrl, fetchImpl, now, automatic, force }) });
  } catch (failure: any) {
    // A deleted/mislinked source cannot acquire a lease and is a permanent
    // review condition, not an endlessly due job blocking later work.
    if (failure?.code !== 'DRAFT_ACCESS_DENIED') throw failure;
    const held = await recordExpressRetryFailure({ base44, job, failure, now });
    return { ok: false, held: true, job: held, error: 'The original saved questionnaire is unavailable. Team review is required.' };
  }
}

export async function admitExpressRetryCheckpoint({ base44, draft, payload = undefined, rawResponses = undefined, admissionKind = 'submit_checkpoint', failure = null, now = undefined }: any) {
  return withSubmissionSessionLease({ base44, sessionId: draft.session_id, authority: { trustedDraftId: draft.id }, purpose: `retry-admission:${draft.id}`,
    operation: async (current: any, lease: any) => {
      const job = await prepareExpressRetryJob({ base44, draft: current, lease, rawResponses: rawResponses === undefined ? parse(draft.responses_json) : rawResponses,
        payload: payload === undefined ? parse(draft.mapped_payload_json) : payload, admissionKind, failure, now });
      await lease.update({ automatic_retry_job_key: job.job_key, automatic_retry_intent_version: EXPRESS_RETRY_VERSION });
      return job;
    } });
}
