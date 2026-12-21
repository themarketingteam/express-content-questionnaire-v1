import { retryDueExpressBlogMigrations } from '../../shared/expressBlogMigration.ts';
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.41';
import { withSubmissionSessionLease } from '../../shared/submissionCoordinator.ts';
import { EXPRESS_RETRY_VERSION, expressRetryExclusion, isExpressRetryDue } from '../../shared/expressSubmissionRetryPolicy.ts';
import { prepareExpressRetryJob, attachExpressRetryReceipt, processExpressRetryJob, expressRetrySummary } from '../../shared/expressSubmissionRetry.ts';

const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Cache-Control': 'no-store' };
const json = (body: any, status = 200) => Response.json(body, { status, headers });
const parse = (value: any) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };
const missingJob = { $or: [{ automatic_retry_job_key: null }, { automatic_retry_job_key: '' }] };

/** Explicit failure inventory; dry-run callers receive identifiers, never answers. */
export async function collectExpressRetryCandidates(base44: any, limit = 50, offsets: any = {}) {
  const queries: any[] = [
    ['draft', 'FormDraft', { status: { $in: ['submit_attempted', 'submitting', 'submit_failed', 'auto_repair_pending', 'auto_repair_failed'] }, ...missingJob }],
    ['intake', 'FormSubmissionIntake', { status: { $in: ['auto_repair_pending', 'retry_pending', 'retry_failed'] }, ...missingJob }],
    ['receipt', 'FormSubmission', { automatic_retry_intent_version: EXPRESS_RETRY_VERSION, automatic_retry_delivery_state: 'pending', $or: [{ automatic_retry_admitted_at: null }, { automatic_retry_admitted_at: '' }] }],
  ];
  const pages = await Promise.all(queries.map(async ([kind, entity, query]) => {
    if (Object.hasOwn(offsets, kind) && offsets[kind] === null) return { kind, records: [], next: null };
    const offset = Math.max(0, Math.floor(Number(offsets[kind] || 0)));
    const records = await base44.asServiceRole.entities[entity].filter(query, 'created_date', limit, offset,
      ['id', 'status', 'session_id', 'questionnaire_session_id', 'business_name', 'domain', 'business_domain', 'source', 'archived', 'archived_at', 'soft_deleted_at', 'deleted_at', 'delivery_suppressed', 'active_investigation', 'legal_hold', 'retention_hold']);
    return { kind, records, next: records.length === limit ? offset + limit : null };
  }));
  return { candidates: pages.flatMap((page) => page.records.map((record: any) => ({ kind: page.kind, record }))),
    nextCursor: Object.fromEntries(pages.map((page) => [page.kind, page.next])), hasMore: pages.some((page) => page.next !== null) };
}

async function quarantineCandidate(base44: any, kind: string, record: any, reason: string) {
  const entity = kind === 'draft' ? 'FormDraft' : kind === 'intake' ? 'FormSubmissionIntake' : 'FormSubmission';
  await base44.asServiceRole.entities[entity].update(record.id, {
    automatic_retry_job_key: `needs_review:${reason}:${record.id}`, automatic_retry_intent_version: EXPRESS_RETRY_VERSION,
    ...(kind === 'receipt' ? { automatic_retry_delivery_state: 'unknown', automatic_retry_admitted_at: new Date().toISOString() } : {}),
  });
  return { id: record.id, status: 'needs_review', reason };
}

async function reconcileCandidate(base44: any, candidate: any) {
  const { kind } = candidate;
  const entity = kind === 'draft' ? 'FormDraft' : kind === 'intake' ? 'FormSubmissionIntake' : 'FormSubmission';
  const record = await base44.asServiceRole.entities[entity].get(candidate.record.id);
  if (kind === 'draft' && !['submit_attempted', 'submitting', 'submit_failed', 'auto_repair_pending', 'auto_repair_failed'].includes(record.status)) return { id: record.id, skipped: true, reason: 'source_no_longer_failed' };
  if (kind === 'intake' && !['auto_repair_pending', 'retry_pending', 'retry_failed'].includes(record.status)) return { id: record.id, skipped: true, reason: 'source_no_longer_failed' };
  if (kind === 'receipt' && record.automatic_retry_delivery_state !== 'pending') return { id: record.id, skipped: true, reason: 'receipt_no_longer_pending' };
  const sessionId = kind === 'draft' ? record.session_id : record.questionnaire_session_id;
  if (!sessionId) return quarantineCandidate(base44, kind, record, 'missing_session');
  const matches = kind === 'draft' ? [record] : await base44.asServiceRole.entities.FormDraft.filter({ session_id: sessionId }, 'created_date', 2);
  if (matches.length !== 1) {
    return quarantineCandidate(base44, kind, record, 'source_draft_ambiguous_or_missing');
  }
  const source = matches[0];
  return withSubmissionSessionLease({ base44, sessionId, authority: { trustedDraftId: source.id }, purpose: `retry-reconcile:${kind}:${record.id}`,
    operation: async (draft: any, lease: any) => {
      let snapshot = record;
      let reviewReason = '';
      if (kind === 'draft') {
        const versions = await base44.asServiceRole.entities.QuestionnaireVersion.filter({ draft_id: draft.id, version_type: 'submission_checkpoint' }, '-captured_at', 1);
        snapshot = parse(versions[0]?.snapshot_json);
        if (!snapshot) { snapshot = record; reviewReason = 'The immutable explicit submission checkpoint is unavailable.'; }
      }
      const raw = parse(kind === 'draft' ? snapshot.responses_json : record.raw_responses_json);
      const payload = parse(kind === 'draft' ? snapshot.mapped_payload_json : record.transformed_payload_json);
      const meta = payload?.metadata || parse(snapshot.metadata_json) || {};
      const explicitAttempt = meta.submit_attempt_id || record.submit_attempt_id;
      const intentTime = kind === 'draft' ? record.submit_attempted_at || snapshot.submit_attempted_at || snapshot.last_saved_at : record.last_retry_at || record.created_at_server || record.created_date;
      if (!explicitAttempt || !Number.isFinite(Date.parse(String(intentTime || '')))) reviewReason = 'The original explicit submission attempt or its server time is unavailable.';
      const job = await prepareExpressRetryJob({ base44, draft, lease, rawResponses: raw, payload,
        intakeId: kind === 'intake' ? record.id : '', admissionKind: kind === 'receipt' ? 'receipt_pending_marker' : 'retained_failed_attempt',
        reviewReason, failure: { code: 'RETAINED_SUBMISSION_ATTEMPT', message: 'A retained explicit submission attempt is awaiting completion.' }, now: Number.isFinite(Date.parse(String(intentTime || ''))) ? intentTime : new Date() });
      let saved = job;
      if (kind === 'receipt') saved = await attachExpressRetryReceipt({ base44, job, receipt: record });
      if (kind === 'draft') await lease.update({ automatic_retry_job_key: job.job_key, automatic_retry_intent_version: EXPRESS_RETRY_VERSION });
      else await base44.asServiceRole.entities[kind === 'intake' ? 'FormSubmissionIntake' : 'FormSubmission'].update(record.id, { automatic_retry_job_key: job.job_key });
      return { id: record.id, job: expressRetrySummary(saved) };
    } });
}

export default async function (req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
  let body: any = {};
  try { body = await req.json(); } catch { return json({ ok: false, error: 'Invalid JSON.' }, 400); }
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me().catch(() => null);
  if (!user) return json({ ok: false, error: 'Administrator authentication is required.' }, 401);
  if (user?.role !== 'admin') return json({ ok: false, error: 'Administrator access is required.' }, 403);
  const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : body;
  if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') return json({ ok: false, error: 'dryRun must be a boolean.' }, 400);
  const now = new Date().toISOString();
  const limit = Math.min(100, Math.max(1, Math.floor(Number(args.limit) || 25)));
  try {
    const dryRun = args.dryRun !== false;
    const inventory = await collectExpressRetryCandidates(base44, limit, dryRun ? args.cursor || {} : {});
    if (!dryRun) {
      // Freeze a bounded identifier inventory before admission changes the
      // filtered set. Poison/transient first-page records cannot hide later
      // candidates, and offsets are never advanced through shrinking rows.
      const scanningStarted = Date.now();
      while (inventory.hasMore && inventory.candidates.length < 3000 && Date.now() - scanningStarted < 30_000) {
        const page = await collectExpressRetryCandidates(base44, limit, inventory.nextCursor);
        inventory.candidates.push(...page.candidates);
        inventory.nextCursor = page.nextCursor;
        inventory.hasMore = page.hasMore;
      }
    }
    const due = await base44.asServiceRole.entities.ExpressSubmissionRetryJob.filter({ automatic_enabled: true, next_retry_at: { $lte: now }, status: { $in: ['queued', 'retry_waiting', 'submitted', 'processing'] } }, 'next_retry_at', limit);
    const eligible = due.filter((job: any) => isExpressRetryDue(job, now));
    if (dryRun) return json({ ok: true, dryRun: true, due: eligible.map(expressRetrySummary),
      candidates: inventory.candidates.map(({ kind, record }: any) => ({ kind, id: record.id, status: record.status, exclusion: expressRetryExclusion(record) || null })), nextCursor: inventory.nextCursor, hasMore: inventory.hasMore, ranAt: now });
    const reconciled = [];
    const started = Date.now();
    for (const candidate of inventory.candidates) {
      if (Date.now() - started > 180_000) break;
      try { reconciled.push(await reconcileCandidate(base44, candidate)); }
      catch (failure: any) {
        const permanent = [400, 403, 404, 409, 422].includes(Number(failure?.status));
        if (permanent) {
          try { reconciled.push(await quarantineCandidate(base44, candidate.kind, candidate.record, String(failure?.code || 'source_review_required'))); }
          catch { reconciled.push({ id: candidate.record.id, status: 'retry_pending', reason: 'review_marker_unavailable' }); }
        } else reconciled.push({ id: candidate.record.id, status: 'retry_pending', reason: String(failure?.code || 'reconciliation_unavailable') });
      }
    }
    const freshDue = await base44.asServiceRole.entities.ExpressSubmissionRetryJob.filter({ automatic_enabled: true, next_retry_at: { $lte: now }, status: { $in: ['queued', 'retry_waiting', 'submitted', 'processing'] } }, 'next_retry_at', limit);
    const results = [];
    for (const job of freshDue) {
      if (Date.now() - started > 210_000) break;
      if (!isExpressRetryDue(job, now)) continue;
      try {
        const result = await processExpressRetryJob({ base44, jobId: job.id, webhookUrl: Deno.env.get('EXPRESS_ZAPIER_WEBHOOK_URL')?.trim(), fetchImpl: fetch, now: () => new Date() });
        results.push({ id: job.id, ok: result.ok, job: expressRetrySummary(result.job) });
      } catch (failure: any) { results.push({ id: job.id, ok: false, reason: String(failure?.code || 'retry_unavailable') }); }
    }
    const blogMigrations = await retryDueExpressBlogMigrations({
      base44, now, limit: Math.min(limit, 10),
      webhookUrl: Deno.env.get('BLOG_MIGRATION_WEBHOOK_URL')?.trim(),
      webhookToken: Deno.env.get('BLOG_MIGRATION_WEBHOOK_TOKEN')?.trim(),
    }).catch(() => null);
    return json({ ok: true, dryRun: false, reconciled, results, blogMigrations, nextCursor: inventory.hasMore ? { draft: 0, intake: 0, receipt: 0 } : null, hasMore: inventory.hasMore, ranAt: now });
  } catch {
    return json({ ok: false, error: 'The automatic retry queue could not be read. No unverified payload was delivered.' }, 503);
  }
}
