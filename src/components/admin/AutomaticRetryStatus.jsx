import React, { useCallback, useEffect, useState } from 'react';
import { base44 } from '@/api/base44Client';

const displayDate = (value) => {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', dateStyle: 'medium', timeStyle: 'short' }).format(date);
};
const failureMessage = (value) => { try { const parsed = JSON.parse(value || '{}'); return parsed.message || parsed.code || ''; } catch { return 'Failure details need review.'; } };

/** @param {any} props */
export default function AutomaticRetryStatus({ draftId, sessionId, intakeId, submissionId, recoveryGrant }) {
  const [jobs, setJobs] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setBusy(true); setError('');
    try {
      const response = await base44.functions.invoke('draftRecoveryData', { action: 'listAutomaticRetries', draftId, sessionId, intakeId, submissionId, recoveryGrant });
      const data = response?.data || response;
      if (!data?.success) throw new Error('The automatic retry queue could not be loaded.');
      setJobs(data.jobs || []);
    } catch { setError('Automatic retry status is unavailable. Reload status to try again.'); }
    finally { setBusy(false); }
  }, [draftId, sessionId, intakeId, submissionId, recoveryGrant]);
  useEffect(() => { setJobs([]); void load(); }, [load]);
  const stop = async (jobId) => {
    setBusy(true);
    try {
      await base44.functions.invoke('draftRecoveryData', { action: 'cancelAutomaticRetry', jobId, recoveryGrant });
      await load();
    } catch { setError('The retry could not be stopped. Reload its status before continuing.'); setBusy(false); }
  };
  return <section aria-label="Automatic submission retry status" className="rounded-lg border border-slate-200 p-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-3"><h3 className="font-semibold">Automatic submission retries</h3><button type="button" disabled={busy} onClick={load} className="rounded border px-3 py-2 disabled:opacity-50">{busy ? 'Loading…' : 'Reload status'}</button></div>
    <p className="mt-2 text-xs text-slate-600">Times are shown in America/Chicago. Retries use the captured submission answers.</p>
    {error && <p role="alert" className="mt-2 text-amber-800">{error}</p>}
    {!busy && !error && jobs.length === 0 && <p className="mt-3 text-slate-600">No automatic retry job is recorded for this questionnaire.</p>}
    {!busy && jobs.map((job) => <div key={job.id} className="mt-3 border-t pt-3">
      <p className="font-medium">{String(job.status || '').replaceAll('_', ' ')} · {job.stage === 'submission' ? 'Saving submission' : 'Zapier delivery'}</p>
      <p className="mt-1">Next retry: {displayDate(job.next_retry_at)} · Attempts: {Number(job.attempt_count || 0)}</p>
      {job.last_attempt_at && <p className="mt-1 text-slate-600">Last attempt: {displayDate(job.last_attempt_at)}</p>}
      {job.last_error_json && <p className="mt-1 text-amber-900">{failureMessage(job.last_error_json)}</p>}
      {job.exclusion_reason && <p className="mt-1 text-slate-600">Excluded: {job.exclusion_reason.replaceAll('_', ' ')}</p>}
      {job.status === 'delivery_unknown' && <p className="mt-1">Delivery may have been accepted. Automatic redelivery is held for team review.</p>}
      {['queued', 'retry_waiting', 'submitted'].includes(job.status) && !job.delivery_accepted_at && <button type="button" disabled={busy} onClick={() => stop(job.id)} className="mt-2 rounded border px-3 py-2 disabled:opacity-50">Stop automatic retries</button>}
    </div>)}
  </section>;
}
