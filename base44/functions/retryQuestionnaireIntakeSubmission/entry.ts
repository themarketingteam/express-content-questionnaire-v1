import { createClientFromRequest } from 'npm:@base44/sdk@0.8.41';
import { secrets } from 'base44:runtime';
import { authorizeRecoveryRequest } from '../../shared/recoveryAuthorization.ts';
import { withSubmissionSessionLease } from '../../shared/submissionCoordinator.ts';
import { inspectExpressSubmissionIntegrity, isExpressRecoveryReceiptLinkedToDraft, requireExpressRecoveryIntegrity, requireExpressRecoveryReceipt } from '../../shared/expressSubmissionIntegrity.js';
import { prepareExpressRetryJob, linkExpressRetryIntake, attachExpressRetryReceipt, processExpressRetryJobLocked, recordExpressRetryFailure, expressRetrySummary, hasKnownExpressDeliveryFailure } from '../../shared/expressSubmissionRetry.ts';

const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Cache-Control': 'no-store' };
const json = (body: any, status = 200) => Response.json(body, { status, headers });
const parse = (value: any) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };

export default async function (req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return json({ success: false, error: 'Method not allowed.' }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ success: false, error: 'Invalid JSON.' }, 400); }
  const base44 = createClientFromRequest(req);
  const authorization = await authorizeRecoveryRequest({ base44, recoveryGrant: body.recoveryGrant, recoverySecret: secrets.get('DRAFT_RECOVERY_PASSWORD') || '' });
  if (!authorization.authorized) return json({ success: false, error: authorization.error }, 403);
  try {
    const explicitReceipt = typeof body.submissionId === 'string' && body.submissionId
      ? await base44.asServiceRole.entities.FormSubmission.get(body.submissionId).catch(() => null) : null;
    if (body.submissionId && (!explicitReceipt || explicitReceipt.archived_at || explicitReceipt.active_investigation)) {
      return json({ success: false, error: 'A saved submission eligible for redelivery is required.' }, 409);
    }
    let intake: any = null;
    if (!explicitReceipt && body.intakeId) intake = await base44.asServiceRole.entities.FormSubmissionIntake.get(body.intakeId);
    else if (!explicitReceipt && body.questionnaireSessionId) intake = (await base44.asServiceRole.entities.FormSubmissionIntake.filter({ questionnaire_session_id: body.questionnaireSessionId }, '-created_date', 1))[0] || null;
    const payload = parse(explicitReceipt ? explicitReceipt.transformed_payload_json : body.payload || intake?.transformed_payload_json);
    const receiptRaw = parse(explicitReceipt?.raw_responses_json);
    const hasReceiptAnswers = inspectExpressSubmissionIntegrity(receiptRaw, payload).available;
    const receiptUnavailable = () => json({ success: false, error: 'The original submission payload is unavailable. Create an editable copy from a retained answer version.' }, 409);
    let linkedRecoveryDraft: any = null;
    if (explicitReceipt) {
      if (!payload?.metadata || !payload?.userdata) return receiptUnavailable();
      if (hasReceiptAnswers) {
        requireExpressRecoveryReceipt(explicitReceipt, payload, receiptRaw);
      } else {
        if (typeof body.recoveryDraftId !== 'string' || !body.recoveryDraftId) return receiptUnavailable();
        linkedRecoveryDraft = await base44.asServiceRole.entities.FormDraft.get(body.recoveryDraftId).catch(() => null);
        if (!isExpressRecoveryReceiptLinkedToDraft(explicitReceipt, linkedRecoveryDraft)
          || (payload.metadata.questionnaire_session_id && payload.metadata.questionnaire_session_id !== linkedRecoveryDraft.session_id)) return receiptUnavailable();
      }
    }
    let sessionId = linkedRecoveryDraft?.session_id || explicitReceipt?.questionnaire_session_id || intake?.questionnaire_session_id || body.questionnaireSessionId || payload?.metadata?.questionnaire_session_id;
    const attemptId = intake?.submit_attempt_id || payload?.metadata?.submit_attempt_id;
    if (!sessionId && attemptId) {
      const escaped = String(attemptId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const sources = await base44.asServiceRole.entities.FormDraft.filter({ $or: [{ submit_attempt_id: attemptId }, { metadata_json: { $regex: escaped } }] }, '-created_date', 2);
      if (sources.length === 1) sessionId = sources[0].session_id;
    }
    if (!sessionId || !payload?.metadata || !payload?.userdata) return json({ success: false, error: 'The retained submission payload and session are required.' }, 400);
    const initialSnapshot = explicitReceipt && hasReceiptAnswers ? {
      responses_json: explicitReceipt.raw_responses_json,
      mapped_payload_json: explicitReceipt.transformed_payload_json,
      business_name: explicitReceipt.business_name,
      domain: explicitReceipt.business_domain,
      final_submission_id: explicitReceipt.id,
      status: 'submitted',
    } : {};
    const authority = linkedRecoveryDraft ? { trustedDraftId: linkedRecoveryDraft.id } : {};
    return await withSubmissionSessionLease({ base44, sessionId, initialSnapshot, authority, purpose: `protected-express-retry:${sessionId}`,
      operation: async (draft, lease) => {
        const raw = hasReceiptAnswers ? receiptRaw : parse(intake?.raw_responses_json) || parse(draft.responses_json);
        if (linkedRecoveryDraft) {
          if (!isExpressRecoveryReceiptLinkedToDraft(explicitReceipt, draft)
            || !inspectExpressSubmissionIntegrity(raw, payload).available) return receiptUnavailable();
          requireExpressRecoveryReceipt(explicitReceipt, payload, raw);
        }
        requireExpressRecoveryIntegrity(payload, raw, draft.responses_json);
        let receipts = await base44.asServiceRole.entities.FormSubmission.filter({ questionnaire_session_id: sessionId }, '-created_date', 2);
        if (!receipts.length && attemptId) receipts = await base44.asServiceRole.entities.FormSubmission.filter({ submit_attempt_id: attemptId }, '-created_date', 2);
        if (explicitReceipt && (receipts.length !== 1 || receipts[0].id !== explicitReceipt.id)) return json({ success: false, error: 'The retained session does not uniquely identify this submission.' }, 409);
        if (receipts.length > 1) return json({ success: false, code: 'AMBIGUOUS_RETRY_RECEIPT', error: 'Multiple receipts require review.' }, 409);
        const prior = await base44.asServiceRole.entities.ExpressSubmissionRetryJob.filter({ source_draft_id: draft.id }, '-created_date', 50);
        let job = await prepareExpressRetryJob({ base44, draft, lease, rawResponses: raw, payload, intakeId: intake?.id || '',
          admissionKind: body.forceRetry === true ? 'manual_force' : 'manual_retry', trustedManual: true });
        if (intake) job = await linkExpressRetryIntake({ base44, job, intake });
        if (receipts[0]) {
          job = await attachExpressRetryReceipt({ base44, job, receipt: receipts[0] });
          const historicalUnknown = !prior.some((saved: any) => saved.id === job.id)
            && !receipts[0].automatic_retry_intent_version && !job.delivery_accepted_at
            && !hasKnownExpressDeliveryFailure(receipts[0].zapier_error_json);
          if (historicalUnknown && body.forceRetry !== true) {
            job = await recordExpressRetryFailure({ base44, job, failure: { code: 'HISTORICAL_DELIVERY_UNKNOWN', message: 'The historical delivery outcome is unknown. Explicit team redelivery is required.' }, ambiguous: true });
            return json({ success: false, automaticRetry: expressRetrySummary(job), error: 'Historical delivery must be reviewed before redelivery.' }, 409);
          }
        }
        const result = await processExpressRetryJobLocked({ base44, draft, lease, job, automatic: false, force: body.forceRetry === true,
          webhookUrl: Deno.env.get('EXPRESS_ZAPIER_WEBHOOK_URL')?.trim(), fetchImpl: fetch });
        if (intake) await base44.asServiceRole.entities.FormSubmissionIntake.update(intake.id, { linked_submission_id: result.job.submission_id || intake.linked_submission_id || '',
          status: result.ok ? 'retry_success' : 'retry_failed', last_retry_at: new Date().toISOString(), retry_count: Number(intake.retry_count || 0) + 1,
          zapier_sent: result.ok, retry_error_json: result.ok ? '' : JSON.stringify({ message: result.error || 'Delivery is pending or held.' }) });
        return json({ success: result.ok, alreadySubmitted: Boolean(receipts[0]), alreadyDelivered: Boolean(result.alreadyDelivered),
          linkedSubmissionId: result.job.submission_id || null, intakeId: intake?.id || null, zapierSent: result.ok,
          zapierError: result.ok ? null : result.error || 'The retry is held for review.', automaticRetry: expressRetrySummary(result.job),
          resubmitCount: result.job.force_redelivery_count || 0 }, result.ok ? 200 : result.unknown ? 504 : 503);
      } });
  } catch (failure: any) {
    return json({ success: false, code: failure?.code || 'EXPRESS_RETRY_UNAVAILABLE', error: 'The retry could not be confirmed. The saved answers remain available for recovery.' }, failure?.status || 503);
  }
}
