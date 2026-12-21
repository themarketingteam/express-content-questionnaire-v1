import { EXPRESS_QUESTIONNAIRE_URL } from "@/lib/app-params";
import BlogMigrationRecoveryActions from "@/components/admin/BlogMigrationRecoveryActions";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { base44 } from "@/api/base44Client";
import { Input } from "@/components/ui/input";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ChevronDown, ChevronUp, Copy, AlertTriangle, CheckCircle2,
  Loader2, RefreshCw, Wrench, Stethoscope, RotateCcw, Pencil, Link2,
} from "lucide-react";
import { toast } from "sonner";
import LocalRecoveryBackupsPanel from "@/components/admin/LocalRecoveryBackupsPanel";
import { writeLocalFailedSubmissionBackup } from "@/lib/localRecoveryBackup";
import QuestionnaireIntakeRecovery from "@/components/admin/QuestionnaireIntakeRecovery";
import { buildExpressDraftSubmissionPreview } from "@/lib/expressDraftSubmissionPreview";
import PayloadEditor from "@/components/admin/PayloadEditor";
import DraftPdfManager from "@/components/admin/DraftPdfManager";
import AdminFloatingMenu from "@/components/admin/AdminFloatingMenu";
import IdentityResolutionPanel from "@/components/admin/IdentityResolutionPanel";
import ClientDataDeletionDialog from "@/components/admin/ClientDataDeletionDialog";
import RetentionRecoveryPanel from "@/components/admin/RetentionRecoveryPanel";
import StandaloneSubmissionRow from "@/components/admin/StandaloneSubmissionRow";
import QuestionnaireVersionSelector from "@/components/admin/QuestionnaireVersionSelector";
import ExpressSeoPageCounts from "@/components/admin/ExpressSeoPageCounts";
import AutomaticRetryStatus from "@/components/admin/AutomaticRetryStatus";
import { EXPRESS_TEMPLATE_LOGO_DATA_URI } from "@/components/questionnaire/expressTemplateLogo.js";
import { useDraftRecoveryAccess } from "@/lib/DraftRecoveryAccessContext";
import { getBackendErrorMessage } from "@/lib/draftRecoveryAccess";
import { buildDraftIdentityHash } from "@/lib/questionnaireDraftIdentity";
import { copyTextToClipboard } from "@/lib/clipboard";
import {
  createQuestionnaireVersionLoadGate,
  withQuestionnaireVersionRequestTimeout,
} from "@/lib/questionnaireVersionHistory";
import { useAdminRecoveryPagination } from "@/hooks/useAdminRecoveryPagination";
import {
  getPaginationControls,
  getVisibleRecordRange,
  requestRecoveryRecord,
} from "@/lib/adminRecoveryPagination";
import "./FormDraftRecovery.css";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function safeJsonParse(value, fallback = null) {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function canParseJson(value) {
  if (!value) return false;
  try { JSON.parse(value); return true; } catch { return false; }
}

function formatDate(value) {
  if (!value) return "—";
  try { const d = new Date(value); return isNaN(d.getTime()) ? "—" : d.toLocaleString(); } catch { return "—"; }
}

const STATUS_BADGE = {
  draft: "brand-status-badge--neutral",
  submit_attempted: "brand-status-badge--warning",
  submit_failed: "brand-status-badge--danger",
  submitted: "brand-status-badge--submitted",
  auto_repair_pending: "brand-status-badge--info",
  auto_repair_failed: "brand-status-badge--danger",
};

const AI_REPAIR_STATUS_STYLE = {
  diagnosed: "bg-blue-50 text-blue-700 border-blue-200",
  repaired: "bg-violet-50 text-violet-700 border-violet-200",
  applied: "bg-green-50 text-green-700 border-green-200",
  failed: "bg-red-50 text-red-700 border-red-200",
  needs_manual_review: "bg-amber-50 text-amber-700 border-amber-200",
};

function StatusBadge({ status }) {
  const cls = STATUS_BADGE[status] || "brand-status-badge--neutral";
  return <Badge variant="outline" className={`brand-status-badge ${cls}`}>{(status || "unknown").replace(/_/g, " ")}</Badge>;
}

function Detail({ label, value, mono = false }) {
  return (
    <p className="brand-detail">
      <span className="brand-detail__label">{label}:</span>
      <span className={`brand-detail__value ${mono ? "font-mono" : ""}`}>{value || "—"}</span>
    </p>
  );
}

// ─── DraftAiRepairSection ─────────────────────────────────────────────────────

function DraftAiRepairSection({ draft, liveResolution = null, recoveryGrant = "", onReviewed = null, readOnly = false }) {
  const [open, setOpen] = useState(false);
  const report = safeJsonParse(draft.ai_repair_report_json, null);
  const repairedPayload = safeJsonParse(draft.ai_repaired_payload_json, null);
  const identityResolution = liveResolution || report?.identityResolution || null;

  useEffect(() => {
    if (liveResolution) setOpen(true);
  }, [liveResolution]);

  if (!draft.ai_repair_status && !identityResolution) return null;

  return (
    <div className="brand-ai-panel border border-violet-200 rounded-lg overflow-hidden">
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center justify-between px-3 py-2 bg-violet-50 hover:bg-violet-100 transition-colors text-xs font-semibold text-violet-800"
      >
        <span className="flex items-center gap-2">
          <Wrench className="w-3.5 h-3.5" />
          AI Repair
          {draft.ai_repair_status && (
            <Badge variant="outline" className={`text-[10px] border ${AI_REPAIR_STATUS_STYLE[draft.ai_repair_status] || "bg-slate-50 text-slate-600 border-slate-200"}`}>
              {draft.ai_repair_status.replace(/_/g, " ")}
            </Badge>
          )}
          {draft.ai_repair_attempt_count > 0 && (
            <span className="text-violet-500 font-normal">({draft.ai_repair_attempt_count} attempt{draft.ai_repair_attempt_count !== 1 ? "s" : ""})</span>
          )}
        </span>
        {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      </button>

      {open && (
        <div className="p-3 bg-white border-t border-violet-100 space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <div><span className="text-slate-500">Source:</span> <span className="font-medium">{draft.ai_repair_source || "—"}</span></div>
            <div><span className="text-slate-500">Last Repair:</span> <span className="font-medium">{formatDate(draft.last_ai_repair_at)}</span></div>
            <div><span className="text-slate-500">Applied:</span> <span className={draft.ai_repair_applied ? "text-green-700 font-medium" : "font-medium"}>{draft.ai_repair_applied ? "Yes" : "No"}</span></div>
          </div>

          {report?.summary && <div className="bg-slate-50 rounded p-2 text-slate-700">{report.summary}</div>}

          {identityResolution && (
            <IdentityResolutionPanel
              resolution={identityResolution}
              recoveryGrant={recoveryGrant}
              onReviewed={onReviewed}
              disabled={readOnly}
            />
          )}

          {report?.changedPaths?.length > 0 && (
            <div>
              <p className="font-semibold text-slate-600 mb-1">Changed Paths ({report.changedPaths.length})</p>
              <div className="space-y-1">
                {report.changedPaths.map((cp, i) => (
                  <div key={i} className="bg-slate-50 rounded px-2 py-1 flex items-start gap-2">
                    <span className="font-mono text-violet-700 shrink-0">{cp.path}</span>
                    <span className="text-slate-400">•</span>
                    <span className="text-slate-600">{cp.reason}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {report?.warnings?.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded p-2 space-y-1">
              <p className="font-semibold text-amber-700">Warnings</p>
              {report.warnings.map((w, i) => <p key={i} className="text-amber-600">⚠ {w}</p>)}
            </div>
          )}

          {report?.manualReviewReasons?.length > 0 && (
            <div className="bg-red-50 border border-red-200 rounded p-2 space-y-1">
              <p className="font-semibold text-red-700">Manual Review Required</p>
              {report.manualReviewReasons.map((r, i) => <p key={i} className="text-red-600">• {r}</p>)}
            </div>
          )}

          {draft.ai_repair_error_json && (
            <div className="bg-red-50 border border-red-200 rounded p-2">
              <p className="font-semibold text-red-700 mb-1">AI Repair Error</p>
              <p className="text-red-600 font-mono">{(() => { const e = safeJsonParse(draft.ai_repair_error_json); return e?.message || draft.ai_repair_error_json; })()}</p>
            </div>
          )}

          <div className="flex flex-wrap gap-2 pt-1">
            {repairedPayload && (
              <Button size="sm" variant="outline" className="text-xs gap-1.5"
                onClick={() => { navigator.clipboard.writeText(JSON.stringify(repairedPayload, null, 2)); toast.success("AI repaired payload copied"); }}>
                <Copy className="w-3 h-3" /> Copy AI Repaired Payload
              </Button>
            )}
            {report && (
              <Button size="sm" variant="outline" className="text-xs gap-1.5"
                onClick={() => { navigator.clipboard.writeText(JSON.stringify(report, null, 2)); toast.success("AI repair report copied"); }}>
                <Copy className="w-3 h-3" /> Copy AI Report
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── DraftRow ─────────────────────────────────────────────────────────────────

function RawDraftDataSection({ draft }) {
  const [open, setOpen] = useState(false);
  const responses = safeJsonParse(draft.responses_json, null);
  const mappedPayload = safeJsonParse(draft.mapped_payload_json, null);
  const aiRepairedPayload = safeJsonParse(draft.ai_repaired_payload_json, null);
  const metadata = safeJsonParse(draft.metadata_json, null);

  return (
    <div className="brand-raw-panel border border-slate-200 rounded-lg overflow-hidden">
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center justify-between px-3 py-2 bg-slate-100 hover:bg-slate-200 transition-colors text-xs font-semibold text-slate-600"
      >
        <span>Raw Draft Data — internal recovery format</span>
        {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      </button>
      {open && (
        <div className="p-3 bg-white border-t border-slate-100 space-y-3">
          {responses && (
            <div>
              <p className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">responses_json</p>
              <pre className="bg-slate-50 border border-slate-200 rounded p-2 text-xs font-mono overflow-auto max-h-48 text-slate-700 whitespace-pre-wrap">
                {JSON.stringify(responses, null, 2)}
              </pre>
            </div>
          )}
          {mappedPayload && (
            <div>
              <p className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">mapped_payload_json (updated on every auto-save)</p>
              <pre className="bg-slate-50 border border-slate-200 rounded p-2 text-xs font-mono overflow-auto max-h-48 text-slate-700 whitespace-pre-wrap">
                {JSON.stringify(mappedPayload, null, 2)}
              </pre>
            </div>
          )}
          {aiRepairedPayload && (
            <div>
              <p className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">ai_repaired_payload_json</p>
              <pre className="bg-slate-50 border border-slate-200 rounded p-2 text-xs font-mono overflow-auto max-h-48 text-slate-700 whitespace-pre-wrap">
                {JSON.stringify(aiRepairedPayload, null, 2)}
              </pre>
            </div>
          )}
          {metadata && (
            <div>
              <p className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">metadata_json</p>
              <pre className="bg-slate-50 border border-slate-200 rounded p-2 text-xs font-mono overflow-auto max-h-32 text-slate-700 whitespace-pre-wrap">
                {JSON.stringify(metadata, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const SOURCE_LABEL = {
  mapped_payload_json: "mapped_payload_json",
  reconstructed_from_responses_json: "reconstructed from responses_json",
  reconstructed_from_form_data: "reconstructed from form data",
  empty_schema: "empty schema — no data available",
};


function DraftRow({ draft: draftSummary, isDuplicate, onRefresh, onLoadDetail, recoveryGrant }) {
  const [expanded, setExpanded] = useState(false);
  const [fullDraft, setFullDraft] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [actionLoading, setActionLoading] = useState(null);
  const [payloadEditorOpen, setPayloadEditorOpen] = useState(false);
  const [liveIdentityResolution, setLiveIdentityResolution] = useState(null);
  const [draftRecoveryLink, setDraftRecoveryLink] = useState("");
  const [draftRecoveryLinkError, setDraftRecoveryLinkError] = useState("");
  const [draftRecoveryLinkLoading, setDraftRecoveryLinkLoading] = useState(false);
  const [versionMode, setVersionMode] = useState("meaningful");
  const [versionCatalog, setVersionCatalog] = useState(null);
  const [versionCatalogLoading, setVersionCatalogLoading] = useState(false);
  const [versionCatalogError, setVersionCatalogError] = useState("");
  const [selectedVersionId, setSelectedVersionId] = useState("");
  const [selectedVersionDetail, setSelectedVersionDetail] = useState(null);
  const [selectedVersionLoading, setSelectedVersionLoading] = useState(false);
  const [selectedVersionError, setSelectedVersionError] = useState("");
  const [selectedVersionAttempt, setSelectedVersionAttempt] = useState(0);
  const [copyVersionLoading, setCopyVersionLoading] = useState(false);
  const draftRecoveryLinkRequestRef = useRef(null);
  const versionCatalogLoadGateRef = useRef(null);
  if (!versionCatalogLoadGateRef.current) {
    versionCatalogLoadGateRef.current = createQuestionnaireVersionLoadGate();
  }
  const activeDraft = fullDraft || draftSummary;
  const catalogSelectedVersion = versionCatalog?.versions?.find(version => version.id === selectedVersionId) || null;
  const selectedVersion = selectedVersionDetail?.version || catalogSelectedVersion;
  const isHistoricalVersion = Boolean(selectedVersion?.readOnly);
  const draft = selectedVersionDetail?.draft || activeDraft;
  const payloadEditorId = `payload-editor-${activeDraft.id}`;

  const loadDetails = useCallback(async () => {
    setDetailLoading(true);
    setDetailError("");
    try {
      const record = await onLoadDetail(draftSummary.id);
      setFullDraft(record);
    } catch (error) {
      setDetailError(getBackendErrorMessage(error, "Failed to load the complete draft."));
    } finally {
      setDetailLoading(false);
    }
  }, [draftSummary.id, onLoadDetail]);

  const loadVersionCatalog = useCallback((mode = "meaningful", { force = false } = {}) => (
    versionCatalogLoadGateRef.current.run(async () => {
      setVersionCatalogLoading(true);
      setVersionCatalogError("");
      try {
        const response = await withQuestionnaireVersionRequestTimeout(
          base44.functions.invoke("draftRecoveryData", {
            action: "list_versions",
            recordId: draftSummary.id,
            mode,
            recoveryGrant,
          }),
        );
        const data = response?.data || response;
        if (!data?.success) throw new Error(data?.error || "Questionnaire versions could not be loaded.");
        setVersionCatalog(data);
        setSelectedVersionId(current => (
          data.versions?.some(version => version.id === current)
            ? current
            : data.defaultVersionId || `current:${draftSummary.id}`
        ));
      } catch (error) {
        setVersionCatalogError(getBackendErrorMessage(error, "Questionnaire versions could not be loaded."));
      } finally {
        setVersionCatalogLoading(false);
      }
    }, { force })
  ), [draftSummary.id, recoveryGrant]);

  useEffect(() => {
    const gate = versionCatalogLoadGateRef.current;
    if (!gate.shouldAutoLoad({ expanded, detailReady: Boolean(fullDraft), hasCatalog: Boolean(versionCatalog) })) return;
    void loadVersionCatalog("meaningful");
  }, [expanded, fullDraft, loadVersionCatalog, versionCatalog]);

  useEffect(() => {
    if (!expanded || !fullDraft || !selectedVersionId) return;
    let active = true;
    setSelectedVersionLoading(true);
    setSelectedVersionDetail(null);
    setSelectedVersionError("");
    withQuestionnaireVersionRequestTimeout(base44.functions.invoke("draftRecoveryData", {
      action: "get_version",
      recordId: draftSummary.id,
      versionId: selectedVersionId,
      recoveryGrant,
    })).then((response) => {
      const data = response?.data || response;
      if (!data?.success || !data?.draft) throw new Error(data?.error || "The selected version could not be loaded.");
      if (active) setSelectedVersionDetail({ draft: data.draft, submission: data.submission || null, version: data.version || null });
    }).catch((error) => {
      if (active) {
        setSelectedVersionDetail(null);
        const message = getBackendErrorMessage(error, "The selected version could not be loaded.");
        setSelectedVersionError(message);
        toast.error(message);
      }
    }).finally(() => {
      if (active) setSelectedVersionLoading(false);
    });
    return () => { active = false; };
  }, [draftSummary.id, expanded, fullDraft, recoveryGrant, selectedVersionId, selectedVersionAttempt]);

  useEffect(() => {
    if (isHistoricalVersion) setPayloadEditorOpen(false);
  }, [isHistoricalVersion]);

  const toggleExpanded = () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    if (!fullDraft && !detailLoading) loadDetails();
  };

  const metadata = safeJsonParse(draft.metadata_json, {});
  const responses = safeJsonParse(draft.responses_json, {});
  const validationStatus = safeJsonParse(draft.validation_status_json, {});
  const mappedPayload = safeJsonParse(draft.mapped_payload_json, null);
  const aiRepairedPayload = safeJsonParse(draft.ai_repaired_payload_json, null);
  const aiRepairReport = safeJsonParse(draft.ai_repair_report_json, null);
  const linkedSubmission = selectedVersionDetail?.submission
    || (!isHistoricalVersion ? fullDraft?.linked_submission : null)
    || null;
  const responsesParseOk = canParseJson(draft.responses_json);
  const mappedParseOk = canParseJson(draft.mapped_payload_json);
  const hasResponses = Object.keys(responses).length > 0;
  const hasMapped = mappedPayload !== null && Object.keys(mappedPayload).length > 0;
  const hasValidation = Object.keys(validationStatus).length > 0;

  // Build canonical endpoint payload preview
  const preview = buildExpressDraftSubmissionPreview(draft);
  const retainedAnswers = safeJsonParse(linkedSubmission?.raw_responses_json, null);
  const retainedPayload = safeJsonParse(linkedSubmission?.transformed_payload_json, null);
  const canResendQuestionnaire = linkedSubmission
    ? Boolean(retainedAnswers && retainedPayload?.metadata && retainedPayload?.userdata)
    : !isHistoricalVersion && !draft.final_submission_id && Boolean(mappedPayload?.userdata);

  const handleAction = async (actionKey, fn, { refresh = true } = {}) => {
    setActionLoading(actionKey);
    try { await fn(); }
    finally {
      setActionLoading(null);
      if (refresh) await onRefresh?.();
    }
  };

  const handleRetry = () => handleAction("retry", async () => {
    try {
      const res = await base44.functions.invoke("retryQuestionnaireIntakeSubmission", {
        ...(linkedSubmission?.id
          ? { submissionId: linkedSubmission.id }
          : { questionnaireSessionId: draft.session_id, payload: mappedPayload }),
        forceRetry: true,
        recoveryGrant,
      });
      const data = res?.data || res;
      if (data?.success) {
        // Save local backup of the submission payload
        try {
          writeLocalFailedSubmissionBackup({
            sessionId: draft.session_id,
            submitAttemptId: metadata?.submit_attempt_id || "",
            businessName: draft.business_name || "",
            domain: draft.domain || "",
            responses: responses || {},
            transformedPayload: mappedPayload || preview?.payload || null,
            validationStatus: validationStatus || {},
            touchedQuestions: safeJsonParse(draft.touched_questions_json, {}) || {},
            expandedQuestions: safeJsonParse(draft.expanded_questions_json, {}) || {},
            stage: "admin_retry_success",
            diagnostics: { source: "FormDraftRecovery", linkedSubmissionId: data.linkedSubmissionId || null, timestamp: new Date().toISOString() },
          });
        } catch { /* ignore local backup errors */ }
        // Surface Zapier delivery result with clear feedback
        if (data.zapierSent) {
          const countLabel = data.resubmitCount ? ` (resubmit #${data.resubmitCount})` : "";
          toast.success(`Payload sent to Zapier${countLabel}`);
        } else if (data.zapierError) {
          toast.error(`Zapier delivery failed: ${data.zapierError}`);
        } else {
          toast.success("Retry completed");
        }
      } else {
        toast.error(getBackendErrorMessage({ response: { data } }, "Retry failed"));
      }
    } catch (err) {
      const msg = getBackendErrorMessage(err, "Retry failed");
      toast.error(msg);
    }
  });

  const requestDraftRecoveryLink = useCallback(async () => {
    if (draftRecoveryLink) return draftRecoveryLink;
    if (draftRecoveryLinkRequestRef.current) return draftRecoveryLinkRequestRef.current;

    setDraftRecoveryLinkLoading(true);
    setDraftRecoveryLinkError("");
    const request = (async () => {
      const response = await base44.functions.invoke("draftRecoveryData", {
        action: "createDraftRecoveryLink",
        draftId: draftSummary.id,
        recoveryGrant,
      });
      const data = response?.data || response;
      if (!data?.success || !data.sessionId || !data.accessKey) {
        throw new Error(data?.error || "The draft recovery link could not be created.");
      }

      const recoveryUrl = new URL(EXPRESS_QUESTIONNAIRE_URL);
      recoveryUrl.hash = buildDraftIdentityHash("", {
        sessionId: data.sessionId,
        accessKey: data.accessKey,
      });
      return recoveryUrl.toString();
    })();
    draftRecoveryLinkRequestRef.current = request;

    try {
      const link = await request;
      setDraftRecoveryLink(link);
      return link;
    } catch (error) {
      setDraftRecoveryLinkError(getBackendErrorMessage(error, "Draft recovery link could not be created."));
      throw error;
    } finally {
      if (draftRecoveryLinkRequestRef.current === request) {
        draftRecoveryLinkRequestRef.current = null;
      }
      setDraftRecoveryLinkLoading(false);
    }
  }, [draftRecoveryLink, draftSummary.id, recoveryGrant]);

  useEffect(() => {
    if (!expanded
      || draftRecoveryLink || draftRecoveryLinkLoading || draftRecoveryLinkError) return;
    requestDraftRecoveryLink().catch(() => {
      // The persistent row surfaces the error and the copy action can retry.
    });
  }, [
    draftRecoveryLink,
    draftRecoveryLinkError,
    draftRecoveryLinkLoading,
    expanded,
    fullDraft,
    requestDraftRecoveryLink,
    selectedVersion,
    versionCatalog,
  ]);

  const handleCopyDraftLink = () => handleAction("copyDraftLink", async () => {
    try {
      const link = draftRecoveryLink || await requestDraftRecoveryLink();
      await copyTextToClipboard(link);
      toast.success("Draft recovery link copied to the clipboard.");
    } catch (error) {
      toast.error(getBackendErrorMessage(error, "Draft recovery link could not be copied."));
    }
  }, { refresh: false });

  const handleCreateEditableCopy = async () => {
    if (!selectedVersionId || copyVersionLoading) return;
    setCopyVersionLoading(true);
    try {
      const response = await base44.functions.invoke("draftRecoveryData", {
        action: "create_version_copy",
        recordId: draftSummary.id,
        versionId: selectedVersionId,
        recoveryGrant,
      });
      const data = response?.data || response;
      if (!data?.success || !data.sessionId || !data.accessKey) {
        throw new Error(data?.error || "An editable recovery copy could not be created.");
      }
      const recoveryUrl = new URL(EXPRESS_QUESTIONNAIRE_URL);
      recoveryUrl.hash = buildDraftIdentityHash("", {
        sessionId: data.sessionId,
        accessKey: data.accessKey,
      });
      await copyTextToClipboard(recoveryUrl.toString());
      toast.success("Editable recovery copy created. Its secure client link was copied to the clipboard.");
      await onRefresh?.();
      await loadVersionCatalog(versionMode, { force: true });
    } catch (error) {
      toast.error(getBackendErrorMessage(error, "An editable recovery copy could not be created."));
    } finally {
      setCopyVersionLoading(false);
    }
  };

  const handleAiAction = (mode) => handleAction(mode, async () => {
    try {
      const res = await base44.functions.invoke("repairExpressQuestionnaireIntakeSubmission", {
        draftId: draft.id,
        questionnaireSessionId: draft.session_id,
        mode,
        recoveryGrant,
      });
      const data = res?.data || res;
    if (data?.ok) {
      setLiveIdentityResolution(data.repairReport?.identityResolution || null);
      const labels = { diagnose_only: "Diagnosis complete", repair_only: "Repair complete", repair_and_retry: "Repair + retry complete" };
      const detail = data.createdSubmissionId ? ` — Submission: ${data.createdSubmissionId}` : "";
      toast.success((labels[mode] || "Done") + detail);
      if (mode === "repair_and_retry" && data.repairedPayload) {
        try {
          writeLocalFailedSubmissionBackup({
            sessionId: draft.session_id,
            submitAttemptId: metadata?.submit_attempt_id || "",
            businessName: draft.business_name || "",
            domain: draft.domain || "",
            responses: responses || {},
            transformedPayload: data.repairedPayload,
            validationStatus: validationStatus || {},
            touchedQuestions: safeJsonParse(draft.touched_questions_json, {}) || {},
            expandedQuestions: safeJsonParse(draft.expanded_questions_json, {}) || {},
            stage: "ai_repair_retry_success",
            diagnostics: { source: "FormDraftRecovery", submissionId: data.createdSubmissionId || null, timestamp: new Date().toISOString() },
          });
        } catch { /* ignore */ }
        if (data.zapierSent) toast.success("Payload sent to Zapier");
        else toast.error(`Zapier delivery failed: ${data.zapierError || "unknown"}`);
      }
    } else {
      toast.error(getBackendErrorMessage({ response: { data } }, "AI action failed"));
    }
    } catch (err) {
      const msg = getBackendErrorMessage(err, "AI action failed");
      toast.error(msg);
    }
  }, { refresh: mode !== "diagnose_only" });

  const isLoading = !!actionLoading;

  return (
    <article className={`brand-record-card ${expanded ? "brand-record-card--expanded" : ""}`}>
      <button
        type="button"
        onClick={toggleExpanded}
        className="brand-record-trigger"
        aria-expanded={expanded}
      >
        <div className="brand-record-primary">
          <strong>{draft.business_name || "Unnamed business"}</strong>
          <span>{draft.domain || "—"}</span>
        </div>
        <div className="brand-record-field">
          <span className="brand-record-label">User Email</span>
          <span className="brand-record-value">{draft.user_email || "—"}</span>
        </div>
        <div className="brand-record-status">
          <StatusBadge status={draft.status} />
          {isDuplicate && (
            <Badge variant="outline" className="brand-status-badge brand-status-badge--warning">
              <AlertTriangle className="w-3 h-3" /> Duplicate
            </Badge>
          )}
          {draft.ai_repair_status && (
            <Badge variant="outline" className={`brand-status-badge ${AI_REPAIR_STATUS_STYLE[draft.ai_repair_status] || "brand-status-badge--info"}`}>
              AI: {draft.ai_repair_status.replace(/_/g, " ")}
            </Badge>
          )}
        </div>
        <div className="brand-record-field">
          <span className="brand-record-label">Last Saved</span>
          <span className="brand-record-value">{formatDate(draft.last_saved_at || draft.created_date)}</span>
        </div>
        <div className="brand-record-field brand-record-field--question">
          <span className="brand-record-label">Last Changed Question</span>
          <span className="brand-record-value">{draft.last_changed_question_id || draft.current_question_id || "—"}</span>
        </div>
        <div className="brand-record-field brand-record-field--session">
          <span className="brand-record-label">Session ID</span>
          <span className="brand-record-value font-mono">{draft.session_id || "—"}</span>
        </div>
        <div className="brand-record-chevron" aria-hidden="true">
          {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </div>
      </button>

      {expanded && (
        <div className="brand-expanded-panel">
          <div className="brand-draft-link" aria-live="polite">
            <span className="brand-draft-link__label">Draft Link</span>
            {draftRecoveryLink ? (
              <a
                className="brand-draft-link__value"
                href={draftRecoveryLink}
                target="_blank"
                rel="noreferrer"
                title="Open the original questionnaire; submitted answers are read-only"
              >
                {draftRecoveryLink}
              </a>
            ) : draftRecoveryLinkLoading ? (
              <span className="brand-draft-link__status">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Preparing secure draft link…
              </span>
            ) : (
              <span className="brand-draft-link__error">
                <AlertTriangle className="w-3.5 h-3.5" />
                {draftRecoveryLinkError || "Secure draft link is not available yet."}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-600">This link opens the original questionnaire for this record{activeDraft.business_name ? ` (${activeDraft.business_name})` : ''}. Submitted answers are read-only. Selecting a historical version does not change this link.</p>

          <div className="mb-5">
              <Button size="sm" variant="outline" className="brand-button-secondary"
                disabled={draftRecoveryLinkLoading}
                onClick={handleCopyDraftLink}
                title="Copies the original questionnaire link. Submitted answers open read-only; no editable copy is needed.">
                {actionLoading === "copyDraftLink" || draftRecoveryLinkLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
                Copy Draft Link
              </Button>
          </div>
          {detailLoading ? (
            <div className="draft-recovery-brand__loading" role="status">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading complete draft…
            </div>
          ) : detailError ? (
            <div className="draft-recovery-brand__detail-error" role="alert">
              <span><AlertTriangle className="w-4 h-4" /> {detailError}</span>
              <Button type="button" size="sm" variant="outline" onClick={loadDetails}>Retry</Button>
            </div>
          ) : fullDraft ? (
            <>
          <QuestionnaireVersionSelector
            catalog={versionCatalog}
            mode={versionMode}
            selectedVersionId={selectedVersionId}
            selectedVersion={selectedVersion}
            loading={versionCatalogLoading}
            detailLoading={selectedVersionLoading}
            error={versionCatalogError}
            onModeChange={(nextMode) => {
              setVersionMode(nextMode);
              void loadVersionCatalog(nextMode, { force: true });
            }}
            onRetry={() => loadVersionCatalog(versionMode, { force: true })}
            onSelect={setSelectedVersionId}
            onCreateCopy={handleCreateEditableCopy}
            copyLoading={copyVersionLoading}
          />

          {selectedVersionLoading ? (
            <div className="draft-recovery-brand__loading" role="status">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading selected questionnaire version…
            </div>
          ) : selectedVersionError ? (
            <div className="draft-recovery-brand__detail-error" role="alert">
              <span><AlertTriangle className="w-4 h-4" /> {selectedVersionError}</span>
              <Button type="button" size="sm" variant="outline" onClick={() => setSelectedVersionAttempt(value => value + 1)}>Retry</Button>
            </div>
          ) : (
            <>
          <div className="brand-detail-grid">
            <div className="brand-detail-column">
              <Detail label="Business Name" value={draft.business_name} />
              <Detail label="Domain" value={draft.domain} />
              <Detail label="User Name" value={draft.user_name} />
              <Detail label="User Email" value={draft.user_email} />
              <Detail label="User ID" value={draft.user_id} mono />
              <Detail label="Final Submission ID" value={draft.final_submission_id} mono />
              <ExpressSeoPageCounts draft={draft} submission={linkedSubmission} version={selectedVersion} />
              <Detail label="Submit Attempt ID" value={metadata?.submit_attempt_id} mono />
            </div>
            <div className="brand-detail-column">
              <Detail label="Submit Attempted" value={formatDate(draft.submit_attempted_at)} />
              <Detail label="Submitted At" value={formatDate(draft.submitted_at)} />
              <Detail label="Current Question" value={draft.current_question_id} />
              <Detail label="Last Changed At" value={formatDate(draft.last_changed_at)} />
              <Detail label="Last Saved At" value={formatDate(draft.last_saved_at)} />
              <Detail label="Bootstrap Confirmed" value={formatDate(draft.bootstrap_confirmed_at)} />
              <Detail label="Last Confirmed Revision" value={String(draft.last_confirmed_revision ?? "—")} />
              <Detail label="Persistence Health" value={draft.persistence_health_status} />
              <Detail label="Browser Storage" value={draft.storage_available === false ? "Blocked" : draft.storage_available === true ? "Available" : "Unknown"} />
              <Detail label="Save Error" value={draft.save_error} />
              <Detail label="Submit Error" value={typeof draft.submit_error === "string" ? draft.submit_error : JSON.stringify(draft.submit_error)} />
              {mappedPayload && <>
                <Detail label="Zapier Status" value={mappedPayload.zapier_delivery_status} />
                <Detail label="Zapier Sent" value={mappedPayload.zapier_sent ? "Yes" : "No"} />
              </>}
            </div>
          </div>

          <div className="brand-data-flags">
            <span><span className="text-slate-500 font-medium">Mapped Payload:</span> <span className={hasMapped ? "text-green-700" : "text-slate-400"}>{hasMapped ? "Yes" : "No"}</span></span>
            <span><span className="text-slate-500 font-medium">Responses:</span> <span className={hasResponses ? "text-green-700" : "text-slate-400"}>{hasResponses ? "Yes" : "No"}</span></span>
            <span><span className="text-slate-500 font-medium">Validation:</span> <span className={hasValidation ? "text-green-700" : "text-slate-400"}>{hasValidation ? `Yes (${Object.keys(validationStatus).length})` : "No"}</span></span>
          </div>

          {/* Parse warnings */}
          {draft.responses_json && !responsesParseOk && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2 flex items-center gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0" /> Responses JSON could not be parsed.</p>}
          {draft.mapped_payload_json && !mappedParseOk && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2 flex items-center gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0" /> Mapped payload JSON could not be parsed.</p>}
          {draft.save_error && <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2"><span className="font-semibold">Save error:</span> {draft.save_error}</div>}
          {draft.submit_error && <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2"><span className="font-semibold">Submit error:</span> {typeof draft.submit_error === "string" ? draft.submit_error : JSON.stringify(draft.submit_error)}</div>}
          {draft.status === "submitted" && draft.final_submission_id && (
            <div className="text-xs text-green-700 bg-green-50 border border-green-200 rounded px-3 py-2 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              Submission Accepted (ID: {draft.final_submission_id})
            </div>
          )}

          {linkedSubmission && (
            <div className="brand-connected-submission">
              <div>
                <p className="brand-action-label">Connected Final Submission</p>
                <strong>{linkedSubmission.business_name || draft.business_name || "Unnamed business"}</strong>
              </div>
              <div><span>Submission ID</span><code>{linkedSubmission.id}</code></div>
              <div><span>Session ID</span><code>{linkedSubmission.questionnaire_session_id || "—"}</code></div>
              <div><span>Zapier</span><strong>{linkedSubmission.zapier_delivery_status || "not attempted"}</strong></div>
            </div>
          )}

          <DraftPdfManager
            draft={draft}
            submission={linkedSubmission}
            questionnaireVersion={selectedVersion}
            recoveryGrant={recoveryGrant}
          />

          <AutomaticRetryStatus draftId={selectedVersion?.draftId || draft.id} sessionId={draft.session_id} recoveryGrant={recoveryGrant} />

          <div className="brand-action-group">
            <p className="brand-action-label">Actions</p>
            <div className="brand-action-buttons">

              <Button size="sm" variant="outline" className="brand-button-secondary"
                disabled={isLoading || isHistoricalVersion}
                onClick={() => setPayloadEditorOpen(value => !value)}
                aria-expanded={payloadEditorOpen}
                aria-controls={payloadEditorId}>
                <Pencil className="w-3.5 h-3.5" />
                Edit Draft
              </Button>
              <Button size="sm" className="brand-button-primary"
                disabled={isLoading || !canResendQuestionnaire}
                onClick={handleRetry}
                title={canResendQuestionnaire ? "Resends the retained questionnaire to Zapier." : "Create an editable copy if the original submission payload is unavailable."}>
                {actionLoading === "retry" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                Resend Questionnaire
              </Button>
              <ClientDataDeletionDialog
                recordType="draft"
                record={draft}
                recoveryGrant={recoveryGrant}
                onDeleted={onRefresh}
                disabled={isHistoricalVersion}
              />
            </div>
            <BlogMigrationRecoveryActions
              submissionId={linkedSubmission?.id}
              recoveryGrant={recoveryGrant}
              disabled={isLoading}
              onResendQuestionnaire={canResendQuestionnaire ? handleRetry : undefined}
            />
            <PayloadEditor
              draft={draft}
              initialPayload={preview.payload}
              onRefresh={onRefresh}
              recoveryGrant={recoveryGrant}
              open={payloadEditorOpen}
              panelId={payloadEditorId}
            />
          </div>

          <div className="brand-action-group">
            <p className="brand-action-label">AI Actions</p>
            <div className="brand-action-buttons">
              <Button size="sm" variant="outline" className="brand-button-secondary"
                disabled={isLoading || isHistoricalVersion}
                onClick={() => handleAiAction("diagnose_only")}>
                {actionLoading === "diagnose_only" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Stethoscope className="w-3.5 h-3.5" />}
                Diagnose
              </Button>
              <Button size="sm" variant="outline" className="brand-button-secondary"
                disabled={isLoading || isHistoricalVersion}
                onClick={() => handleAiAction("repair_only")}>
                {actionLoading === "repair_only" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wrench className="w-3.5 h-3.5" />}
                Repair Only
              </Button>
              <Button size="sm" className="brand-button-dark"
                disabled={isLoading || isHistoricalVersion}
                title="For draft rows: prefer intake retry for safest recovery. This uses the draft payload directly."
                onClick={() => { if (window.confirm("AI Repair + Retry from draft will attempt to create a FormSubmission from the repaired draft payload. For safer recovery, use intake retry from the Submission Intake Recovery section. Continue?")) handleAiAction("repair_and_retry"); }}>
                {actionLoading === "repair_and_retry" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
                Repair + Retry
              </Button>
            </div>
          </div>

          <div className="brand-action-group">
            <p className="brand-action-label">Data Copy Options (JSON)</p>
            <div className="brand-action-buttons">
              <Button size="sm" variant="outline" className="brand-button-secondary"
                onClick={() => { navigator.clipboard.writeText(JSON.stringify(preview.payload, null, 2)); toast.success("Endpoint payload copied"); }}>
                <Copy className="w-3 h-3" /> Endpoint Payload
              </Button>
              <Button size="sm" variant="outline" className="brand-button-secondary"
                onClick={() => {
                  const bundle = { session_id: draft.session_id, business_name: draft.business_name, domain: draft.domain, status: draft.status, last_saved_at: draft.last_saved_at, submitted_at: draft.submitted_at, final_submission_id: draft.final_submission_id, responses };
                  navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
                  toast.success("Raw draft data copied");
                }}>
                <Copy className="w-3 h-3" /> Raw Draft
              </Button>
              {aiRepairedPayload && (
                <Button size="sm" variant="outline" className="brand-button-secondary"
                  onClick={() => { navigator.clipboard.writeText(JSON.stringify(aiRepairedPayload, null, 2)); toast.success("AI repaired payload copied"); }}>
                  <Copy className="w-3 h-3" /> Copy AI Repaired Payload
                </Button>
              )}
              {aiRepairReport && (
                <Button size="sm" variant="outline" className="brand-button-secondary"
                  onClick={() => { navigator.clipboard.writeText(JSON.stringify(aiRepairReport, null, 2)); toast.success("AI repair report copied"); }}>
                  <Copy className="w-3 h-3" /> Copy AI Repair Report
                </Button>
              )}
            </div>
          </div>

          <DraftAiRepairSection
            draft={draft}
            liveResolution={liveIdentityResolution}
            recoveryGrant={recoveryGrant}
            readOnly={isHistoricalVersion}
            onReviewed={() => {
              onRefresh?.();
              loadDetails();
            }}
          />

          <div className="brand-json-panel">
            <div className="brand-json-panel__header">
              <p>Endpoint Submission Payload</p>
              {preview.ok
                ? <span className="brand-status-badge brand-status-badge--success">Valid</span>
                : <span className="brand-status-badge brand-status-badge--warning">Incomplete</span>
              }
            </div>
            <div className="brand-json-panel__meta">
              <p className="brand-json-panel__source"><span className="font-semibold">Source:</span> {SOURCE_LABEL[preview.source] || preview.source}</p>
              {preview.missingRequiredFields.length > 0 && (
                <p className="brand-json-panel__warning"><span className="font-semibold">Missing required:</span> {preview.missingRequiredFields.join(", ")}</p>
              )}
              {preview.warnings.map((warning, index) => (
                <p key={index} className="brand-json-panel__warning flex items-start gap-1">
                  <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" /> {warning}
                </p>
              ))}
            </div>
            <pre>{JSON.stringify(preview.payload, null, 2)}</pre>
          </div>

          <RawDraftDataSection draft={draft} />
            </>
          )}
            </>
          ) : null}
        </div>
      )}
    </article>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

const STATUS_OPTIONS = [
  { value: "all", label: "All Statuses" },
  { value: "draft", label: "Draft" },
  { value: "submit_attempted", label: "Submit Attempted" },
  { value: "submit_failed", label: "Submit Failed" },
  { value: "submitted", label: "Submitted" },
  { value: "auto_repair_pending", label: "Auto Repair Pending" },
  { value: "auto_repair_failed", label: "Failed to Auto Resend" },
];

export default function FormDraftRecovery() {
  const { recoveryGrant } = useDraftRecoveryAccess();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [archiveState, setArchiveState] = useState("active");
  const [intakeAvailable, setIntakeAvailable] = useState(null);
  const pagination = useAdminRecoveryPagination({
    recordType: "draft",
    recoveryGrant,
    status: statusFilter,
    archiveState,
    search,
    identityState: "identified",
  });
  const unidentifiedPagination = useAdminRecoveryPagination({
    recordType: "draft",
    recoveryGrant,
    status: statusFilter,
    archiveState,
    search,
    identityState: "unidentified",
  });
  const submissionPagination = useAdminRecoveryPagination({
    recordType: "submission",
    recoveryGrant,
    status: "all",
    archiveState,
    search,
  });
  const drafts = pagination.records;
  const unidentifiedDrafts = unidentifiedPagination.records;
  const submissions = submissionPagination.records;

  const loadDraftDetail = useCallback((recordId) => requestRecoveryRecord({
    invoke: (functionName, payload) => base44.functions.invoke(functionName, payload),
    recordType: "draft",
    recordId,
    archiveState,
    recoveryGrant,
  }), [archiveState, recoveryGrant]);

  const loadSubmissionDetail = useCallback((recordId) => requestRecoveryRecord({
    invoke: (functionName, payload) => base44.functions.invoke(functionName, payload),
    recordType: "submission",
    recordId,
    archiveState,
    recoveryGrant,
  }), [archiveState, recoveryGrant]);

  const duplicateSessionIds = useMemo(() => {
    const counts = {};
    [...drafts, ...unidentifiedDrafts].forEach(d => { if (d.session_id) counts[d.session_id] = (counts[d.session_id] || 0) + 1; });
    return new Set(Object.keys(counts).filter(k => counts[k] > 1));
  }, [drafts, unidentifiedDrafts]);

  const visibleRange = getVisibleRecordRange({
    page: pagination.page,
    pageSize: pagination.pageSize,
    recordCount: drafts.length,
  });
  const paginationControls = getPaginationControls({
    page: pagination.page,
    hasMore: pagination.hasMore,
    loading: pagination.loading,
  });
  const unidentifiedRange = getVisibleRecordRange({
    page: unidentifiedPagination.page,
    pageSize: unidentifiedPagination.pageSize,
    recordCount: unidentifiedDrafts.length,
  });
  const unidentifiedControls = getPaginationControls({
    page: unidentifiedPagination.page,
    hasMore: unidentifiedPagination.hasMore,
    loading: unidentifiedPagination.loading,
  });
  const submissionRange = getVisibleRecordRange({
    page: submissionPagination.page,
    pageSize: submissionPagination.pageSize,
    recordCount: submissions.length,
  });
  const submissionControls = getPaginationControls({
    page: submissionPagination.page,
    hasMore: submissionPagination.hasMore,
    loading: submissionPagination.loading,
  });

  const refreshAll = useCallback(async () => {
    await Promise.all([pagination.refresh(), unidentifiedPagination.refresh(), submissionPagination.refresh()]);
  }, [pagination.refresh, unidentifiedPagination.refresh, submissionPagination.refresh]);

  return (
    <main className="draft-recovery-brand draft-recovery-brand-page">
      <AdminFloatingMenu currentPage="draft-recovery" />
      <div className="draft-recovery-brand__shell">
        <header className="draft-recovery-brand__hero">
          <div className="draft-recovery-brand__logo-plate">
            <img
              className="draft-recovery-brand__logo"
              src={EXPRESS_TEMPLATE_LOGO_DATA_URI}
              alt="Kaseya MSP Success Digital"
            />
          </div>
          <div>
            <p className="draft-recovery-brand__eyebrow">Admin support workspace</p>
            <h1><span className="draft-recovery-brand__product-name">Express</span> | Form Draft Recovery</h1>
            <p className="draft-recovery-brand__hero-copy">
              Review questionnaire drafts, recover failed submissions, and manage saved client PDFs.
            </p>
          </div>
        </header>

        <div className="draft-recovery-brand__content">
          <section className="brand-panel" aria-labelledby="draft-filters-heading">
            <div className="brand-section-header">
              <p className="draft-recovery-brand__section-kicker">Find a questionnaire</p>
              <h2 id="draft-filters-heading" className="brand-section-title">Draft Filters</h2>
              <p className="draft-recovery-brand__section-copy">Narrow the records by workflow status or client details.</p>
            </div>

            <div className="draft-recovery-brand__filter-controls">
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                <SelectTrigger aria-label="Filter by status"><SelectValue placeholder="All Statuses" /></SelectTrigger>
                <SelectContent>
                  {STATUS_OPTIONS.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={archiveState} onValueChange={setArchiveState}>
                <SelectTrigger aria-label="Filter by archive state"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">Active Records</SelectItem>
                  <SelectItem value="archived">Archived Records</SelectItem>
                  <SelectItem value="all">All Records</SelectItem>
                </SelectContent>
              </Select>
              <Input
                placeholder="Search business, domain, name/email, session ID, submission ID, or answer text"
                value={search}
                onChange={event => setSearch(event.target.value)}
                className="draft-recovery-brand__filter-search"
                aria-label="Search questionnaire drafts"
              />
              <Button
                type="button"
                variant="outline"
                onClick={refreshAll}
                disabled={pagination.loading || unidentifiedPagination.loading || submissionPagination.loading}
                className="brand-button-secondary draft-recovery-brand__refresh"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${pagination.loading || unidentifiedPagination.loading || submissionPagination.loading ? "animate-spin" : ""}`} />
                Refresh
              </Button>
            </div>

            {pagination.lastRefreshedAt && (
              <p className="draft-recovery-brand__refresh-meta">
                {pagination.isSearchDebouncing ? "Waiting for search input… · " : ""}
                Last updated {pagination.lastRefreshedAt.toLocaleTimeString()}
              </p>
            )}
          </section>

          {pagination.error && (
            <div className="brand-panel draft-recovery-brand__error" role="alert">
              <span><AlertTriangle className="w-4 h-4" /> {pagination.error}</span>
              <Button type="button" size="sm" variant="outline" onClick={pagination.retry}>Retry</Button>
            </div>
          )}

          <section className="draft-recovery-brand__list" aria-labelledby="questionnaire-drafts-heading">
            <div className="draft-recovery-brand__list-heading">
              <h2 id="questionnaire-drafts-heading">Questionnaire Drafts</h2>
              <p>
                {drafts.length === 0
                  ? `Page ${pagination.page} · no visible records`
                  : `Showing ${visibleRange.start}–${visibleRange.end} · Page ${pagination.page}`}
              </p>
            </div>

            {pagination.loading ? (
              <div className="brand-panel draft-recovery-brand__loading" role="status">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading drafts…
              </div>
            ) : !pagination.error && drafts.length === 0 ? (
              <div className="brand-panel draft-recovery-brand__loading">No matching drafts found.</div>
            ) : !pagination.error ? (
              drafts.map(draft => (
                <DraftRow
                  key={`${draft.id}:${pagination.refreshVersion}`}
                  draft={draft}
                  isDuplicate={duplicateSessionIds.has(draft.session_id)}
                  onRefresh={refreshAll}
                  onLoadDetail={loadDraftDetail}
                  recoveryGrant={recoveryGrant}
                />
              ))
            ) : null}

            <div className="draft-recovery-brand__pagination" aria-label="Draft pagination">
              <Button
                type="button"
                variant="outline"
                onClick={pagination.goToPreviousPage}
                disabled={paginationControls.previousDisabled}
              >
                Previous
              </Button>
              <span>Page {pagination.page}</span>
              <Button
                type="button"
                variant="outline"
                onClick={pagination.goToNextPage}
                disabled={paginationControls.nextDisabled}
              >
                Next
              </Button>
            </div>
          </section>

          <section className="draft-recovery-brand__list" aria-labelledby="unidentified-drafts-heading">
            <div className="draft-recovery-brand__list-heading">
              <div>
                <h2 id="unidentified-drafts-heading">Unidentified Drafts</h2>
                <p>Saved answers whose business name or domain has not yet been captured. Search answer text, user identity, or session ID to recover them.</p>
              </div>
              <p>{unidentifiedDrafts.length ? `Showing ${unidentifiedRange.start}–${unidentifiedRange.end} · Page ${unidentifiedPagination.page}` : `Page ${unidentifiedPagination.page} · no visible records`}</p>
            </div>

            {unidentifiedPagination.error && (
              <div className="brand-panel draft-recovery-brand__error" role="alert">
                <span><AlertTriangle className="w-4 h-4" /> {unidentifiedPagination.error}</span>
                <Button size="sm" variant="outline" onClick={unidentifiedPagination.retry}>Retry</Button>
              </div>
            )}
            {unidentifiedPagination.loading ? (
              <div className="brand-panel draft-recovery-brand__loading"><Loader2 className="w-4 h-4 animate-spin" /> Loading unidentified drafts…</div>
            ) : !unidentifiedPagination.error && unidentifiedDrafts.length === 0 ? (
              <div className="brand-panel draft-recovery-brand__loading">No matching unidentified drafts found.</div>
            ) : !unidentifiedPagination.error ? unidentifiedDrafts.map(draft => (
              <DraftRow
                key={`${draft.id}:${unidentifiedPagination.refreshVersion}`}
                draft={draft}
                isDuplicate={duplicateSessionIds.has(draft.session_id)}
                onRefresh={refreshAll}
                onLoadDetail={loadDraftDetail}
                recoveryGrant={recoveryGrant}
              />
            )) : null}

            <div className="draft-recovery-brand__pagination" aria-label="Unidentified draft pagination">
              <Button type="button" variant="outline" onClick={unidentifiedPagination.goToPreviousPage} disabled={unidentifiedControls.previousDisabled}>Previous</Button>
              <span>Page {unidentifiedPagination.page}</span>
              <Button type="button" variant="outline" onClick={unidentifiedPagination.goToNextPage} disabled={unidentifiedControls.nextDisabled}>Next</Button>
            </div>
          </section>

          <section className="draft-recovery-brand__list" aria-labelledby="standalone-submissions-heading">
            <div className="draft-recovery-brand__list-heading">
              <div>
                <h2 id="standalone-submissions-heading">{search ? "Final Submission Search Results" : "Standalone Final Submissions"}</h2>
                <p>{search ? "Searches every submission, including records nested beneath drafts." : "Legacy and other final submissions that have no proven draft link."}</p>
              </div>
              <p>{submissions.length ? `Showing ${submissionRange.start}–${submissionRange.end} · Page ${submissionPagination.page}` : `Page ${submissionPagination.page} · no visible records`}</p>
            </div>

            {submissionPagination.error && (
              <div className="brand-panel draft-recovery-brand__error" role="alert">
                <span><AlertTriangle className="w-4 h-4" /> {submissionPagination.error}</span>
                <Button size="sm" variant="outline" onClick={submissionPagination.retry}>Retry</Button>
              </div>
            )}
            {submissionPagination.loading ? (
              <div className="brand-panel draft-recovery-brand__loading"><Loader2 className="w-4 h-4 animate-spin" /> Loading submissions…</div>
            ) : !submissionPagination.error && submissions.length === 0 ? (
              <div className="brand-panel draft-recovery-brand__loading">No matching final submissions found.</div>
            ) : !submissionPagination.error ? submissions.map(submission => (
              <StandaloneSubmissionRow
                key={`${submission.id}:${submissionPagination.refreshVersion}`}
                submission={submission}
                onLoadDetail={loadSubmissionDetail}
                recoveryGrant={recoveryGrant}
                onRefresh={refreshAll}
              />
            )) : null}

            <div className="draft-recovery-brand__pagination" aria-label="Submission pagination">
              <Button type="button" variant="outline" onClick={submissionPagination.goToPreviousPage} disabled={submissionControls.previousDisabled}>Previous</Button>
              <span>Page {submissionPagination.page}</span>
              <Button type="button" variant="outline" onClick={submissionPagination.goToNextPage} disabled={submissionControls.nextDisabled}>Next</Button>
            </div>
          </section>

          {intakeAvailable !== false && (
            <section className="brand-secondary-section" aria-labelledby="intake-recovery-heading">
              <div className="draft-recovery-brand__list-heading">
                <div>
                  <h2 id="intake-recovery-heading">Submission Intake Recovery</h2>
                  <p>Retry, diagnose, and repair failed Express questionnaire submissions.</p>
                </div>
              </div>
              <div className="brand-panel brand-secondary-body">
                <QuestionnaireIntakeRecovery
                  recoveryGrant={recoveryGrant}
                  onAvailabilityChange={setIntakeAvailable}
                />
              </div>
            </section>
          )}

          <section className="brand-secondary-section" aria-labelledby="local-backups-heading">
            <div className="draft-recovery-brand__list-heading">
              <h2 id="local-backups-heading">Local Browser Recovery Backups</h2>
            </div>
            <div className="brand-panel brand-secondary-body">
              <LocalRecoveryBackupsPanel embedded />
            </div>
          </section>

          <section className="brand-secondary-section" aria-labelledby="retention-protection-heading">
            <div className="draft-recovery-brand__list-heading">
              <div>
                <h2 id="retention-protection-heading">Retention & Recovery Protection</h2>
                <p>Indefinite retention, independent backup health, and checksum-safe restore.</p>
              </div>
            </div>
            <div className="brand-panel brand-secondary-body">
              <RetentionRecoveryPanel recoveryGrant={recoveryGrant} />
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
