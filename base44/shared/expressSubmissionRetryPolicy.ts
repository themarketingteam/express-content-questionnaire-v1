export const EXPRESS_RETRY_VERSION = 'express-exact-hourly-v1';
export const EXPRESS_RETRY_TERMINAL = new Set(['succeeded', 'cancelled', 'excluded', 'needs_review', 'delivery_unknown']);

export function nextExpressRetryAt(failedAt: string | Date | number): string {
  const value = new Date(failedAt).getTime();
  if (!Number.isFinite(value)) throw new Error('A valid server failure time is required.');
  return new Date(Math.floor(value / 3_600_000) * 3_600_000 + 2 * 3_600_000).toISOString();
}

export function expressRetryExclusion(source: any): string {
  if (!source) return 'source_missing';
  if (source.soft_deleted_at || source.deleted_at || source.archived || source.archived_at || source.deleted || source.status === 'abandoned') return 'source_archived_or_deleted';
  if (source.delivery_suppressed || source.no_delivery || source.active_investigation || source.legal_hold || source.retention_hold) return 'explicit_delivery_hold';
  const identity = [source.business_name, source.domain, source.business_domain, source.source, source.diagnostics_json].filter(Boolean).join(' ');
  if (/synthetic|do[\s_-]*not[\s_-]*deliver/i.test(identity)) return 'synthetic_delivery_suppressed';
  const input = String(source.domain || source.business_domain || '').trim().toLowerCase();
  let domain = input;
  try { domain = new URL(input.includes('://') ? input : `https://${input}`).hostname.replace(/\.+$/, ''); } catch { /* Invalid identity is separately held by snapshot validation. */ }
  if (domain === 'localhost' || /(^|\.)(example\.(com|net|org)|example|test|invalid|localhost)$/.test(domain)) return 'reserved_test_domain';
  return '';
}

export function expressRetryError(error: any) {
  const httpStatus = Number(error?.httpStatus || error?.status || error?.response?.status || 0);
  const code = String(error?.code || (httpStatus ? `HTTP_${httpStatus}` : 'SUBMISSION_RETRY_FAILED'));
  const message = String(error?.message || error?.error || 'The submission could not be confirmed.').slice(0, 1200);
  const review = /INTEGRITY|SNAPSHOT|INVALID|AMBIGUOUS|SOURCE_CHANGED|ACCESS_DENIED|ORGANIZER|MISSING_ATTEMPT/i.test(code)
    || ([400, 401, 403, 404, 409, 410, 422].includes(httpStatus));
  return { httpStatus, code, message, review };
}

export function isExpressRetryDue(job: any, now: string | Date | number): boolean {
  if (!job || job.automatic_enabled === false || EXPRESS_RETRY_TERMINAL.has(job.status)) return false;
  if (job.delivery_accepted_at) return false;
  const current = new Date(now).getTime();
  const due = Date.parse(String(job.next_retry_at || ''));
  if (!Number.isFinite(current) || !Number.isFinite(due) || due > current) return false;
  if (job.status === 'processing') return Date.parse(String(job.idempotency_lock_expires_at || '')) <= current;
  return ['queued', 'retry_waiting', 'submitted'].includes(job.status);
}
