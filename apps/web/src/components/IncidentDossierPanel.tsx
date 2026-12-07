'use client';

import React, { useEffect, useState } from 'react';
import { Check, CheckCircle2, ShieldAlert, XCircle } from 'lucide-react';
import type { IncidentItem } from '@/types/telemetry';

interface IncidentDossierPanelProps {
  incidents: IncidentItem[];
  onFilterCitedLogs: (ids: string[]) => void;
  onReviewSubmit: (incidentId: string, decision: 'APPROVE' | 'DISMISS', analyst: string, notes: string) => Promise<void>;
}

const STEPS = ['Evidence', 'Patterns', 'MITRE', 'Awaiting Review', 'Finalized'];

function getActiveStepIndex(status: string): number {
  if (status === 'TRIAGING') return 1;
  if (status === 'AWAITING_APPROVAL') return 3;
  if (status === 'APPROVED' || status === 'DISMISSED') return 5;
  return 0;
}

const SEVERITY_BADGE: Record<string, string> = {
  CRITICAL: 'border-crimson/50 bg-crimson/15 text-crimson',
  HIGH: 'border-amber/50 bg-amber/15 text-amber',
  MEDIUM: 'border-cobalt/40 bg-cobalt/10 text-cobalt',
  LOW: 'border-hairline bg-elevated text-inksecondary'
};

const STATUS_BADGE: Record<string, string> = {
  AWAITING_APPROVAL: 'border-amber/50 bg-amber/10 text-amber',
  TRIAGING: 'border-cobalt/40 bg-cobalt/10 text-cobalt',
  APPROVED: 'border-teal/40 bg-teal/10 text-teal',
  DISMISSED: 'border-hairline bg-elevated text-inkmuted'
};

export function IncidentDossierPanel({
  incidents,
  onFilterCitedLogs,
  onReviewSubmit
}: IncidentDossierPanelProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [analyst, setAnalyst] = useState('soc-lead');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState<'APPROVE' | 'DISMISS' | null>(null);

  useEffect(() => {
    if (incidents.length > 0 && !incidents.some((i) => i.id === selectedId)) {
      const pending = incidents.find((i) => i.status === 'AWAITING_APPROVAL') ?? incidents[0];
      setSelectedId(pending.id);
    }
  }, [incidents, selectedId]);

  const active = incidents.find((i) => i.id === selectedId) ?? incidents[0] ?? null;
  const activeStep = active ? getActiveStepIndex(active.status) : 0;

  async function handleAction(decision: 'APPROVE' | 'DISMISS') {
    if (!active) return;
    setSubmitting(decision);
    try {
      await onReviewSubmit(active.id, decision, analyst.trim() || 'soc-lead', notes.trim());
      setNotes('');
    } finally {
      setSubmitting(null);
    }
  }

  return (
    <aside className="flex flex-col rounded border border-hairline bg-surface">
      <div className="flex items-center justify-between border-b border-hairline px-4 py-2.5">
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-amber" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-inksecondary">
            LangGraph Incident Triage
          </h2>
        </div>
        <span className="rounded border border-hairline bg-canvas px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-inkmuted">
          {incidents.length} total
        </span>
      </div>

      {/* Incident queue selector */}
      {incidents.length > 0 && (
        <div className="max-h-40 space-y-1 overflow-auto border-b border-hairline bg-canvas/50 p-2">
          {incidents.map((inc) => {
            const isActive = inc.id === active?.id;
            return (
              <button
                key={inc.id}
                type="button"
                onClick={() => setSelectedId(inc.id)}
                className={`flex w-full items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-left transition ${
                  isActive
                    ? 'border-strongborder bg-elevated'
                    : 'border-transparent hover:border-hairline hover:bg-surface'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-ink">{inc.title}</div>
                  <div className="mt-0.5 flex items-center gap-2 font-mono text-[10px] text-inkmuted">
                    <span className="tabular-nums">score {inc.anomaly_score.toFixed(2)}</span>
                    <span>·</span>
                    <span>{new Date(inc.detected_at).toLocaleTimeString([], { hour12: false })}</span>
                  </div>
                </div>
                <span className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] ${STATUS_BADGE[inc.status] ?? ''}`}>
                  {inc.status === 'AWAITING_APPROVAL' ? 'REVIEW' : inc.status}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Active dossier */}
      {!active ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <CheckCircle2 className="mb-2 h-6 w-6 text-teal" />
          <div className="text-sm font-medium text-ink">No active anomalies detected</div>
          <p className="mt-1 max-w-xs text-xs text-inkmuted">
            Normal traffic is clean. Use &ldquo;Inject Probe&rdquo; above or replay logs to watch IsolationForest and LangGraph triage an incident live.
          </p>
        </div>
      ) : (
        <div className="flex flex-1 flex-col justify-between gap-4 p-4">
          <div className="space-y-4">
            {/* Header + badges */}
            <div>
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                <span className={`rounded border px-1.5 py-0.5 font-semibold ${SEVERITY_BADGE[active.severity] ?? ''}`}>
                  {active.severity} · {active.anomaly_score.toFixed(2)}
                </span>
                {active.mitre_attack_technique && (
                  <span className="rounded border border-cobalt/40 bg-cobalt/10 px-1.5 py-0.5 text-cobalt">
                    {active.mitre_attack_technique}
                  </span>
                )}
              </div>
              <h3 className="mt-2 text-sm font-semibold text-ink">{active.title}</h3>
            </div>

            {/* 5-step LangGraph HITL progress stepper */}
            <div className="rounded border border-hairline bg-canvas p-2.5">
              <div className="mb-2 font-mono text-[10px] uppercase tracking-wider text-inkmuted">
                LangGraph HITL Pipeline
              </div>
              <div className="grid grid-cols-5 gap-1">
                {STEPS.map((label, idx) => {
                  const done = idx < activeStep;
                  const current = idx === activeStep && activeStep < 5;
                  return (
                    <div key={label} className="flex flex-col items-start gap-1">
                      <div
                        className={`h-1 w-full rounded-full ${
                          done ? 'bg-teal' : current ? 'bg-amber' : 'bg-hairline'
                        }`}
                      />
                      <span
                        className={`font-mono text-[9px] leading-tight ${
                          done ? 'text-teal' : current ? 'text-amber' : 'text-inkmuted'
                        }`}
                      >
                        {label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Root cause summary */}
            <div className="rounded border border-hairline bg-canvas p-3">
              <div className="mb-1 font-mono text-[10px] uppercase tracking-wider text-inkmuted">
                Root Cause &amp; SQL Evidence Summary
              </div>
              <p className="text-xs leading-relaxed text-inksecondary">
                {active.root_cause_summary || 'Awaiting LangGraph SQL diagnostic analysis...'}
              </p>
              {active.cited_log_ids && active.cited_log_ids.length > 0 && (
                <button
                  type="button"
                  onClick={() => onFilterCitedLogs(active.cited_log_ids)}
                  className="mt-2 rounded border border-strongborder bg-elevated px-2 py-1 font-mono text-[11px] text-teal transition hover:border-teal"
                >
                  Filter {active.cited_log_ids.length} Cited Logs in Stream →
                </button>
              )}
            </div>

            {/* Mitigation checklist */}
            {active.mitigation_steps && active.mitigation_steps.length > 0 && (
              <div>
                <div className="mb-1.5 font-mono text-[10px] uppercase tracking-wider text-inkmuted">
                  Proposed Remediation
                </div>
                <ul className="space-y-1.5">
                  {active.mitigation_steps.map((step, idx) => (
                    <li
                      key={idx}
                      className="flex items-start gap-2 rounded border border-hairline bg-canvas px-2.5 py-1.5 text-xs text-inksecondary"
                    >
                      <span className="mt-0.5 font-mono text-[10px] text-teal">0{idx + 1}</span>
                      <span>{step}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* Human-in-the-loop approval footer */}
          {active.status === 'AWAITING_APPROVAL' || active.status === 'TRIAGING' ? (
            <div className="space-y-2 border-t border-hairline pt-3">
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="text"
                  value={analyst}
                  onChange={(e) => setAnalyst(e.target.value)}
                  placeholder="Analyst ID"
                  className="rounded border border-hairline bg-canvas px-2 py-1 font-mono text-xs text-ink focus:border-teal focus:outline-none"
                />
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Optional review note..."
                  className="col-span-2 rounded border border-hairline bg-canvas px-2 py-1 font-mono text-xs text-ink focus:border-teal focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={submitting !== null}
                  onClick={() => void handleAction('APPROVE')}
                  className="flex items-center justify-center gap-1.5 rounded border border-teal bg-teal px-3 py-1.5 text-xs font-semibold text-canvas transition hover:bg-teal/90 disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5" />
                  {submitting === 'APPROVE' ? 'Approving...' : 'Approve Incident'}
                </button>
                <button
                  type="button"
                  disabled={submitting !== null}
                  onClick={() => void handleAction('DISMISS')}
                  className="flex items-center justify-center gap-1.5 rounded border border-strongborder bg-elevated px-3 py-1.5 text-xs font-medium text-inksecondary transition hover:border-crimson/60 hover:text-crimson disabled:opacity-50"
                >
                  <XCircle className="h-3.5 w-3.5" />
                  {submitting === 'DISMISS' ? 'Dismissing...' : 'Dismiss'}
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded border border-teal/30 bg-teal/5 px-3 py-2 font-mono text-xs text-teal">
              Finalized ({active.status}) by <strong>{active.approved_by || 'analyst'}</strong>
              {active.approved_at ? ` at ${new Date(active.approved_at).toLocaleTimeString([], { hour12: false })}` : ''}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
