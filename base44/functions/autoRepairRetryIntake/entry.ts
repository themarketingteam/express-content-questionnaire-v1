import { createClientFromRequest } from 'npm:@base44/sdk@0.8.41';

/** Retired migrated schedule: never repairs, creates receipts, or delivers. */
export default async function (req: Request): Promise<Response> {
  if (req.method !== 'POST') return Response.json({ ok: false, error: 'Method not allowed.' }, { status: 405 });
  const base44 = createClientFromRequest(req);
  const user = await base44.auth.me().catch(() => null);
  if (!user) return Response.json({ ok: false, error: 'Administrator authentication is required.' }, { status: 401 });
  if (user?.role !== 'admin') return Response.json({ ok: false, error: 'Administrator access is required.' }, { status: 403 });
  return Response.json({ ok: true, skipped: true, reason: 'legacy_repair_worker_retired', replacement: 'processExpressSubmissionRetries' });
}
