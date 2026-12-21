import { waitUntil } from 'base44:runtime';
import { deliverExpressBlogMigration } from '../../shared/expressBlogMigration.ts';
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.41';
import { withSubmissionSessionLease } from '../../shared/submissionCoordinator.ts';
import { inspectExpressSubmissionIntegrity } from '../../shared/expressSubmissionIntegrity.js';
import { validateExpressOrganizerLimits } from '../../shared/pageOrganizerContract.js';
import { attachExpressRetryReceipt, deliverExpressRetryJob, expressRetrySummary } from '../../shared/expressSubmissionRetry.ts';

const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Cache-Control': 'no-store' };
const json = (body: any, status = 200) => Response.json(body, { status, headers });
const parse = (value: any) => { try { return JSON.parse(value); } catch { return null; } };
const normalized = (value: any) => String(value || '').toLowerCase().trim().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');

export default async function (req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return json({ success: false, error: 'Method not allowed.' }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ success: false, error: 'Invalid JSON payload.' }, 400); }
  const payload = body?.payload || body;
  const meta = payload?.metadata;
  if (!meta || !payload?.userdata || typeof meta.questionnaire_session_id !== 'string' || !meta.questionnaire_session_id || JSON.stringify(payload).length > 2_000_000) return json({ success: false, error: 'A captured submission payload is required.' }, 400);
  const validation = validateExpressOrganizerLimits(payload);
  if (!validation.ok) return json({ success: false, error: validation.errors.join(' ') }, 400);
  const base44 = createClientFromRequest(req);
  try {
    const candidates = await base44.asServiceRole.entities.ExpressSubmissionRetryJob.filter({ source_session_id: meta.questionnaire_session_id }, '-created_date', 25);
    const authorizedTransport = typeof body.draftId === 'string' && typeof body.draftAccessKey === 'string' && /^[A-Za-z0-9_-]{32,160}$/.test(body.draftAccessKey);
    const job = candidates.find((candidate: any) => {
      const stored = parse(candidate.mapped_payload_json);
      return normalized(stored?.metadata?.business_name) === normalized(meta.business_name)
        && normalized(stored?.metadata?.businessDomain || stored?.metadata?.business_domain) === normalized(meta.businessDomain || meta.business_domain)
        && (authorizedTransport || candidate.submission_attempt_id === meta.submit_attempt_id)
        && inspectExpressSubmissionIntegrity(parse(candidate.raw_responses_json), payload).ok;
    });
    if (!job) return json({ success: false, code: 'SUBMISSION_INTENT_REQUIRED', error: 'A matching durably captured submission is required before delivery.' }, 409);
    let authority: any = { trustedDraftId: job.source_draft_id };
    if (authorizedTransport) {
      if (body.draftId !== job.source_draft_id) return json({ success: false, error: 'Draft access was denied.' }, 403);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.draftAccessKey));
      authority = { draftId: body.draftId, accessKeyHash: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('') };
    }
    let migrationJobId = "";
    const response = await withSubmissionSessionLease({ base44, sessionId: job.source_session_id, authority,
      purpose: `express-initial-delivery:${job.id}`, operation: async (draft, lease) => {
        let current = await base44.asServiceRole.entities.ExpressSubmissionRetryJob.get(job.id);
        if (!authorizedTransport && (Number(current.attempt_count || 0) !== 0 || current.delivery_started_at || current.first_failed_at || !['queued', 'submitted'].includes(current.status))) {
          // Cached clients can complete only the very first already-authorized
          // delivery; they cannot accelerate scheduled retries or redeliver.
          if (current.delivery_accepted_at) return json({ success: true, alreadyDelivered: true, automaticRetry: expressRetrySummary(current) });
          return json({ success: false, code: 'DRAFT_ACCESS_REQUIRED', error: 'Reload the saved questionnaire before retrying delivery.' }, 403);
        }
        if (current.status === 'retry_waiting' && Date.parse(current.next_retry_at || '') > Date.now()) return json({ success: false, code: 'AUTOMATIC_RETRY_SCHEDULED', automaticRetry: expressRetrySummary(current), error: 'A retry is already scheduled.' }, 409);
        if (!current.submission_id) {
          const receipts = await base44.asServiceRole.entities.FormSubmission.filter({ questionnaire_session_id: current.source_session_id }, '-created_date', 2);
          if (receipts.length !== 1) return json({ success: false, code: 'VERIFIED_RECEIPT_REQUIRED', error: 'A single verified final receipt is required.' }, 409);
          current = await attachExpressRetryReceipt({ base44, job: current, receipt: receipts[0] });
        }
        const result = await deliverExpressRetryJob({ base44, job: current, draft, lease, webhookUrl: Deno.env.get('EXPRESS_ZAPIER_WEBHOOK_URL')?.trim(), fetchImpl: fetch });
        if (result.ok && result.job?.blog_migration_automatic) migrationJobId = result.job.id;
        return json({ success: result.ok, alreadyDelivered: Boolean(result.alreadyDelivered), automaticRetry: expressRetrySummary(result.job),
          ...(result.ok ? { message: 'Express delivery was durably confirmed.' } : { error: result.error || 'Delivery is held for review.', code: result.unknown ? 'DELIVERY_OUTCOME_UNKNOWN' : 'EXPRESS_DELIVERY_PENDING' }) }, result.ok ? 200 : result.unknown ? 504 : result.held ? 409 : 502);
      } });
    if (migrationJobId) {
      try {
        waitUntil(deliverExpressBlogMigration({
          base44, jobId: migrationJobId,
          webhookUrl: Deno.env.get('BLOG_MIGRATION_WEBHOOK_URL')?.trim(),
          webhookToken: Deno.env.get('BLOG_MIGRATION_WEBHOOK_TOKEN')?.trim(),
        }).catch(() => undefined));
      } catch { /* The hourly reconciliation still owns the durable pending request. */ }
    }
    return response;
  } catch (failure: any) {
    return json({ success: false, code: failure?.code || 'EXPRESS_DELIVERY_UNAVAILABLE', error: 'Express delivery could not be confirmed. The saved submission remains recoverable.' }, failure?.code === 'DRAFT_ACCESS_DENIED' ? 403 : failure?.status || 503);
  }
}
