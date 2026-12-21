import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { base44 } from "@/api/base44Client";
import { Button } from "@/components/ui/button";
import { getBackendErrorMessage } from "@/lib/draftRecoveryAccess";

const statusLabels = {
  pending: "Pending",
  retry_waiting: "Waiting to retry",
  queued: "Crawler run created",
  failed: "Delivery failed",
};

export default function BlogMigrationRecoveryActions({
  submissionId, recoveryGrant, onResendQuestionnaire, disabled = false,
}) {
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    setResult(null);
    if (!submissionId) return;
    base44.functions.invoke("draftRecoveryData", {
      action: "getBlogMigrationStatus", submissionId, recoveryGrant,
    }).then((response) => {
      if (active) setResult((response?.data || response)?.blogMigration || null);
    }).catch((error) => {
      if (active) toast.error(getBackendErrorMessage(error, "Blog migration status could not be loaded."));
    });
    return () => { active = false; };
  }, [submissionId, recoveryGrant]);

  const resend = async (both) => {
    setBusy(true);
    try {
      if (both) {
        try { await onResendQuestionnaire(); }
        catch (error) { toast.error(getBackendErrorMessage(error, "Questionnaire could not be resent.")); }
      }
      const response = await base44.functions.invoke("draftRecoveryData", {
        action: "resendBlogMigration", submissionId, recoveryGrant,
      });
      const data = response?.data || response;
      if (!data?.success) throw new Error(data?.error || "Blog migration could not be resent.");
      setResult(data.blogMigration);
      if (data.blogMigration?.runId) toast.success("Blog migration is linked to its crawler run.");
      else toast.error(data.blogMigration?.error || "Blog migration is pending.");
    } catch (error) {
      toast.error(getBackendErrorMessage(error, "Blog migration could not be resent."));
    } finally {
      setBusy(false);
    }
  };

  if (!result || result.submissionId !== submissionId) return null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-sm" aria-live="polite">
        <strong>Blog migration</strong>
        <span>{statusLabels[result.status] || "Pending"}</span>
        {result.runUrl && <a href={result.runUrl} target="_blank" rel="noreferrer" className="font-semibold text-blue-700 underline">Open crawler run</a>}
        {result.error && <span className="text-red-700">{result.error}</span>}
      </div>
      <div className="brand-action-buttons flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy || disabled} onClick={() => resend(false)}>
          <RefreshCw className="h-3.5 w-3.5" /> Resend Blog Migration
        </Button>
        {onResendQuestionnaire && (
          <Button size="sm" variant="outline" disabled={busy || disabled} onClick={() => resend(true)}>
            <RefreshCw className="h-3.5 w-3.5" /> Resend Both
          </Button>
        )}
      </div>
    </div>
  );
}
