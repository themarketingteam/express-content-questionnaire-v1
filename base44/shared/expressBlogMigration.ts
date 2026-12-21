import { expressRetryExclusion } from './expressSubmissionRetryPolicy.ts';
import { normalizeBlogMigration } from './blogMigrationValidation.ts';
import { requireExpressRecoveryReceipt } from './expressSubmissionIntegrity.js';
import { withSubmissionSessionLease } from './submissionCoordinator.ts';

const parse = (value: any) => {
  try { return typeof value === 'string' ? JSON.parse(value) : value; }
  catch { return null; }
};
const error = (message: string, status: number) => Object.assign(new Error(message), { status });
const jobs = (base44: any) => base44.asServiceRole.entities.ExpressSubmissionRetryJob;
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const acceptedRunId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const webhookPath = '/v1/webhooks/questionnaire-blog-migration';
const activeStatus = new Set(['pending', 'retry_waiting']);
const automaticallyAdmitted = new Set(['explicit_submit_intent', 'explicit_saved_checkpoint', 'server_fallback']);

export function expressBlogMigrationAdmission(raw: any, admissionKind: string) {
  let migration;
  try { migration = normalizeBlogMigration(raw?.blogMigration); }
  catch (failure) {
    throw Object.assign(error(failure instanceof Error ? failure.message : 'Check the blog migration answers.', 422), { code: 'INVALID_BLOG_MIGRATION' });
  }
  if (!migration.requested) return {};
  return {
    blog_migration_status: 'pending',
    blog_migration_automatic: automaticallyAdmitted.has(admissionKind),
    blog_migration_next_at: new Date().toISOString(),
  };
}

function savedMigration(snapshot: unknown) {
  return normalizeBlogMigration(parse(snapshot)?.blogMigration);
}

function crawlSettings(migration: ReturnType<typeof normalizeBlogMigration>) {
  if (!migration.requested) return null;
  return {
    blogHomePageUrl: migration.blogHomePageUrl,
    maxBlogs: migration.maxBlogs,
    additionalBlogPages: migration.additionalBlogPages,
  };
}

function semanticSettings(settings: NonNullable<ReturnType<typeof crawlSettings>>) {
  const rows = settings.additionalBlogPages || [];
  return [
    settings.blogHomePageUrl,
    settings.maxBlogs,
    [...new Set(rows.map(({ path, category }) => JSON.stringify([path, category])))].sort(),
  ];
}

function sameSettings(left: ReturnType<typeof crawlSettings>, right: ReturnType<typeof crawlSettings>) {
  return left && right && JSON.stringify(semanticSettings(left)) === JSON.stringify(semanticSettings(right));
}

async function getRecord(entity: any, id: string) {
  try { return await entity.get(id); }
  catch (failure: any) {
    if (Number(failure?.status ?? failure?.response?.status) === 404) return null;
    throw failure;
  }
}

async function sourceSubmissionId(base44: any, draft: Record<string, unknown>) {
  if (draft.revision_source_submission_id) return String(draft.revision_source_submission_id);
  const source = String(draft.recovery_copy_source_version_id || '');
  if (source.startsWith('submission:')) return source.slice('submission:'.length);
  if (!source || !draft.recovery_copy_source_draft_id) return '';
  const version = await getRecord(base44.asServiceRole.entities.QuestionnaireVersion, source);
  if (!version || version.draft_id !== draft.recovery_copy_source_draft_id) return '';
  return String(parse(version.snapshot_json)?.final_submission_id || '');
}

async function frozenRequest(base44: any, job: any, receipt: any, draft: Record<string, unknown>, settings: NonNullable<ReturnType<typeof crawlSettings>>) {
  const seen = new Set<string>();
  let source = { job, receipt, draft };
  for (;;) {
    const alreadyFrozen = parse(source.job.blog_migration_request_json);
    if (alreadyFrozen?.eventId) return alreadyFrozen;
    seen.add(source.receipt.id);
    const parentId = await sourceSubmissionId(base44, source.draft);
    if (!parentId || seen.has(parentId)) break;
    const parent = await getRecord(base44.asServiceRole.entities.FormSubmission, parentId);
    if (!parent?.automatic_retry_job_key || !parent.raw_responses_json || expressRetryExclusion(parent)) break;
    const parentJob = await findJob(base44, parent);
    if (!parentJob?.delivery_accepted_at || !sameSettings(settings, crawlSettings(savedMigration(parent.raw_responses_json)))) break;
    const parentDraft = await getRecord(base44.asServiceRole.entities.FormDraft, parentJob.source_draft_id);
    if (!parentDraft || parentDraft.session_id !== parentJob.source_session_id) break;
    source = { job: parentJob, receipt: parent, draft: parentDraft };
  }
  const sourceSettings = crawlSettings(savedMigration(source.receipt.raw_responses_json)) || settings;
  return {
    eventId: `express:${source.receipt.id}`,
    businessName: source.receipt.business_name,
    websiteTier: 'Express',
    ...sourceSettings,
  };
}

export function expressBlogMigrationEndpoint(value?: string) {
  try {
    const url = new URL(value || '');
    return url.protocol === 'https:' && url.pathname === webhookPath && !url.username && !url.password && !url.search && !url.hash
      ? url : null;
  } catch { return null; }
}

function summary(job: any) {
  return {
    status: job?.blog_migration_status ?? 'pending',
    runId: job?.blog_migration_run_id || '',
    error: job?.blog_migration_error || '',
    nextAt: job?.blog_migration_next_at || '',
  };
}

async function findJob(base44: any, receipt: any) {
  if (!receipt?.automatic_retry_job_key) return null;
  const matches = await jobs(base44).filter({ job_key: receipt.automatic_retry_job_key }, '-created_date', 2);
  return matches.length === 1 && matches[0].submission_id === receipt.id ? matches[0] : null;
}

export async function expressBlogMigrationStatus(base44: any, receipt: any) {
  if (!savedMigration(receipt?.raw_responses_json).requested) return null;
  return summary(await findJob(base44, receipt));
}

export async function deliverExpressBlogMigration({
  base44, jobId, webhookUrl, webhookToken, manual = false, dueAtOrBefore, fetchImpl = fetch,
}: {
  base44: any; jobId: string; webhookUrl?: string; webhookToken?: string; manual?: boolean;
  dueAtOrBefore?: string; fetchImpl?: typeof fetch;
}) {
  const initial = await jobs(base44).get(jobId);
  if (!initial?.submission_id || !initial.source_draft_id || !initial.source_session_id || !initial.blog_migration_status) return null;
  return withSubmissionSessionLease({
    base44,
    sessionId: initial.source_session_id,
    authority: { trustedDraftId: initial.source_draft_id },
    purpose: `express-blog-migration:${jobId}`,
    operation: async (draft, lease) => {
      const job = await jobs(base44).get(jobId);
      if (!job || job.source_draft_id !== draft.id || job.source_session_id !== draft.session_id) return null;
      if (job.blog_migration_run_id) return summary(job);
      if (!manual && (!job.blog_migration_automatic || !activeStatus.has(job.blog_migration_status))) return summary(job);
      if (dueAtOrBefore && (!job.blog_migration_next_at || job.blog_migration_next_at > dueAtOrBefore)) return summary(job);

      const recordFailure = async (message: string, nextAt = '') => {
        await lease.assertOwned();
        return summary(await jobs(base44).update(job.id, {
          blog_migration_status: nextAt ? 'retry_waiting' : 'failed',
          blog_migration_error: message,
          blog_migration_next_at: nextAt,
        }));
      };
      if (job.exclusion_reason || ['excluded', 'cancelled'].includes(job.status)) {
        return manual ? null : recordFailure('This submission is excluded from delivery.');
      }
      const held = () => manual ? null : recordFailure('The saved questionnaire is held or archived.', later(24));
      if (expressRetryExclusion(draft)) return held();
      if (!job.delivery_accepted_at) {
        if (!manual) await jobs(base44).update(job.id, { blog_migration_next_at: later(1) });
        return { ...summary(job), error: 'The questionnaire’s content submission must be accepted before blog migration can start.' };
      }
      const receipt = await getRecord(base44.asServiceRole.entities.FormSubmission, job.submission_id);
      if (!receipt) return recordFailure('The original submission receipt is unavailable. Review the saved request in Recovery.');
      if (expressRetryExclusion(receipt)) return held();
      let settings;
      try {
        requireExpressRecoveryReceipt(receipt, parse(job.mapped_payload_json), job.raw_responses_json);
        settings = crawlSettings(savedMigration(receipt.raw_responses_json));
        if (!settings || !sameSettings(settings, crawlSettings(savedMigration(job.raw_responses_json)))) {
          throw new Error('Saved blog migration settings mismatch.');
        }
      } catch {
        return recordFailure('The saved submission does not match this blog migration request. Review it in Recovery.');
      }
      const request = await frozenRequest(base44, job, receipt, draft, settings);
      await lease.assertOwned();
      const attempts = Number(job.blog_migration_attempts || 0) + 1;
      const requestJson = JSON.stringify(request);
      await jobs(base44).update(job.id, {
        blog_migration_request_json: requestJson,
        blog_migration_attempts: attempts,
      });
      const retained = await jobs(base44).get(job.id);
      if (retained.blog_migration_request_json !== requestJson || retained.blog_migration_attempts !== attempts) {
        throw error('The blog migration delivery checkpoint could not be confirmed.', 503);
      }

      const fail = (message: string, retryable: boolean) => recordFailure(message,
        retryable && attempts < 8 ? later(Math.min(8, 2 ** (attempts - 1))) : '');

      const endpoint = expressBlogMigrationEndpoint(webhookUrl);
      if (!endpoint || !webhookToken) return fail('Blog crawler delivery is not configured.', true);
      let response;
      try {
        response = await fetchImpl(endpoint.href, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${webhookToken}` },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(8_000),
          redirect: 'error',
        });
      } catch {
        return fail('The blog crawler could not be reached. Retry delivery from Recovery.', true);
      }
      const value = await response.json().catch(() => null);
      if ((response.status !== 200 && response.status !== 201) || !acceptedRunId.test(String(value?.runId || ''))) {
        const retryable = response.status === 408 || response.status === 429 || response.status >= 500 || response.ok;
        return fail(response.status === 409
          ? 'The crawler already has different settings for this saved request.'
          : `Blog crawler delivery returned HTTP ${response.status}.`, retryable);
      }
      await lease.assertOwned();
      return summary(await jobs(base44).update(job.id, {
        blog_migration_status: 'queued',
        blog_migration_run_id: value.runId,
        blog_migration_error: '',
        blog_migration_next_at: '',
      }));
    },
  });
}

export async function resendExpressBlogMigration({ base44, receipt, webhookUrl, webhookToken }: {
  base44: any; receipt: any; webhookUrl?: string; webhookToken?: string;
}) {
  const job = await findJob(base44, receipt);
  if (!job || !savedMigration(receipt.raw_responses_json).requested) return null;
  return deliverExpressBlogMigration({ base44, jobId: job.id, webhookUrl, webhookToken, manual: true });
}

export async function retryDueExpressBlogMigrations({ base44, webhookUrl, webhookToken, now, limit, fetchImpl = fetch }: {
  base44: any; webhookUrl?: string; webhookToken?: string; now: string; limit: number; fetchImpl?: typeof fetch;
}) {
  const due = await jobs(base44).filter({
    blog_migration_automatic: true,
    blog_migration_status: { $in: Array.from(activeStatus) },
    blog_migration_next_at: { $gt: '', $lte: now },
    delivery_accepted_at: { $gt: '' },
    submission_id: { $gt: '' },
    source_draft_id: { $gt: '' },
    source_session_id: { $gt: '' },
    stage: 'delivery',
  }, 'blog_migration_next_at', limit);
  return Promise.all(due.map(async (job: any) => {
    try {
      const result = await deliverExpressBlogMigration({ base44, jobId: job.id, webhookUrl, webhookToken, dueAtOrBefore: now, fetchImpl });
      return { id: job.id, result };
    } catch (failure: any) {
      // Move unavailable records past the current sweep without clobbering a
      // newer retry schedule or a run recorded by a concurrent delivery.
      const missingDraft = failure?.code === 'DRAFT_ACCESS_DENIED';
      await jobs(base44).updateMany({
        id: job.id,
        blog_migration_automatic: true,
        blog_migration_status: job.blog_migration_status,
        blog_migration_next_at: job.blog_migration_next_at,
        blog_migration_run_id: job.blog_migration_run_id ?? null,
      }, { $set: {
        blog_migration_status: missingDraft ? 'failed' : 'retry_waiting',
        blog_migration_error: missingDraft
          ? 'The saved questionnaire draft is unavailable. Review this request in Recovery.'
          : 'The saved request could not be verified. Delivery will be retried.',
        blog_migration_next_at: missingDraft ? '' : later(1),
      } }).catch(() => undefined);
      return { id: job.id, result: null };
    }
  }));
}
