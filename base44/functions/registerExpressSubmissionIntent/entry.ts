import { createClientFromRequest } from 'npm:@base44/sdk@0.8.41';
import { withSubmissionSessionLease } from '../../shared/submissionCoordinator.ts';
import { prepareExpressRetryJob, recordExpressRetryFailure, expressRetrySummary, expressRetrySourceFingerprint } from '../../shared/expressSubmissionRetry.ts';

const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Cache-Control': 'no-store' };
const json = (body: any, status = 200) => Response.json(body, { status, headers });

export default async function (req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return json({ success: false, error: 'Method not allowed.' }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ success: false, error: 'Invalid JSON.' }, 400); }
  if (typeof body.draftId !== 'string' || !body.draftId || typeof body.sessionId !== 'string' || !/^[A-Za-z0-9_-]{20,160}$/.test(body.sessionId)
    || typeof body.accessKey !== 'string' || !/^[A-Za-z0-9_-]{32,160}$/.test(body.accessKey)
    || !Number.isSafeInteger(body.baseRevision) || body.baseRevision < 0
    || !body.rawResponses || typeof body.rawResponses !== 'object' || Array.isArray(body.rawResponses)
    || JSON.stringify(body.rawResponses).length > 1_000_000 || JSON.stringify(body.payload || null).length > 2_000_000) return json({ success: false, code: 'INVALID_SUBMISSION_INTENT', error: 'A saved draft identity and bounded answer snapshot are required.' }, 400);
  const base44 = createClientFromRequest(req);
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.accessKey));
    const accessKeyHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const job = await withSubmissionSessionLease({ base44, sessionId: body.sessionId, authority: { draftId: body.draftId, accessKeyHash },
      purpose: `explicit-submit-intent:${body.draftId}`, operation: async (draft, lease) => {
        if (draft.status === 'submitted' || draft.final_submission_id) {
          const fingerprint = await expressRetrySourceFingerprint(draft, body.rawResponses);
          const existing = await base44.asServiceRole.entities.ExpressSubmissionRetryJob.filter({ job_key: `express:${draft.id}:${fingerprint}` }, 'created_date', 1);
          if (existing[0] && fingerprint === await expressRetrySourceFingerprint(draft)) return existing[0];
          throw Object.assign(new Error('Submitted questionnaires are read-only.'), { code: 'DRAFT_COMPLETED', status: 409 });
        }
        const normalize = (value: any) => String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
        const meta = body.payload?.metadata || {};
        const identityConflict = (draft.business_name && meta.business_name && normalize(draft.business_name) !== normalize(meta.business_name))
          || (draft.domain && (meta.businessDomain || meta.business_domain) && normalize(draft.domain) !== normalize(meta.businessDomain || meta.business_domain));
        // An autosave from this same browser may already have stored the exact
        // submitted snapshot while its revision acknowledgment is in flight.
        const exactCurrent = await expressRetrySourceFingerprint(draft) === await expressRetrySourceFingerprint({ ...draft,
          business_name: meta.business_name || draft.business_name, domain: meta.businessDomain || meta.business_domain || draft.domain }, body.rawResponses);
        const current = !identityConflict && (Number(draft.last_confirmed_revision || 0) === body.baseRevision || exactCurrent);
        const maySupersede = current && body.holdForReview !== true;
        const admitted = await prepareExpressRetryJob({ base44, draft, lease, rawResponses: body.rawResponses, payload: body.payload,
          admissionKind: maySupersede ? 'explicit_submit_intent' : 'explicit_submit_intent_conflict',
          reviewReason: maySupersede ? '' : 'The final save reported a conflict or the saved questionnaire changed.' });
        return current && body.holdForReview !== true ? admitted : recordExpressRetryFailure({ base44, job: admitted,
          failure: { code: 'SUBMISSION_REVIEW_REQUIRED', status: 409, message: 'The final save reported a conflict or the saved questionnaire changed. Review is required.' } });
      } });
    return json({ success: true, captured: true, automaticRetry: expressRetrySummary(job) });
  } catch (failure: any) {
    const status = failure?.code === 'DRAFT_ACCESS_DENIED' ? 403 : failure?.status || 503;
    return json({ success: false, code: failure?.code || 'SUBMISSION_INTENT_UNCONFIRMED', error: failure?.code === 'INVALID_BLOG_MIGRATION' ? failure.message : 'The submission recovery intent could not be confirmed. Your browser answers are retained.' }, status);
  }
}
