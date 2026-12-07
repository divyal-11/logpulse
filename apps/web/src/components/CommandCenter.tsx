'use client';

import React, { useCallback, useEffect, useState } from 'react';
import type { IncidentItem, NormalizedLogRow, OverviewPayload } from '@/types/telemetry';
import { IncidentDossierPanel } from './IncidentDossierPanel';
import { LogStreamPanel } from './LogStreamPanel';
import { TelemetryChart } from './TelemetryChart';
import { TelemetryHeader } from './TelemetryHeader';

export function CommandCenter() {
  const [overview, setOverview] = useState<OverviewPayload | null>(null);
  const [logs, setLogs] = useState<NormalizedLogRow[]>([]);
  const [incidents, setIncidents] = useState<IncidentItem[]>([]);
  const [live, setLive] = useState(true);
  const [simulating, setSimulating] = useState<'normal' | 'anomaly' | null>(null);

  const [serviceFilter, setServiceFilter] = useState('ALL');
  const [levelFilter, setLevelFilter] = useState('ALL');
  const [formatFilter, setFormatFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [citedIdsFilter, setCitedIdsFilter] = useState<string[] | null>(null);

  const fetchAll = useCallback(async () => {
    const params = new URLSearchParams();
    if (serviceFilter !== 'ALL') params.set('service', serviceFilter);
    if (levelFilter !== 'ALL') params.set('level', levelFilter);
    if (formatFilter !== 'ALL') params.set('format', formatFilter);
    if (searchQuery.trim()) params.set('q', searchQuery.trim());
    if (citedIdsFilter && citedIdsFilter.length > 0) params.set('ids', citedIdsFilter.join(','));
    params.set('limit', '250');

    const [ovRes, logsRes, incRes] = await Promise.all([
      fetch('/api/overview', { cache: 'no-store' }).then((r) => r.json()).catch(() => null),
      fetch(`/api/logs?${params.toString()}`, { cache: 'no-store' }).then((r) => r.json()).catch(() => null),
      fetch('/api/incidents', { cache: 'no-store' }).then((r) => r.json()).catch(() => null)
    ]);

    if (ovRes) setOverview(ovRes);
    if (logsRes?.logs) setLogs(logsRes.logs);
    if (incRes?.incidents) setIncidents(incRes.incidents);
  }, [serviceFilter, levelFilter, formatFilter, searchQuery, citedIdsFilter]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => void fetchAll(), 3000);
    return () => clearInterval(id);
  }, [live, fetchAll]);

  async function handleSimulate(mode: 'normal' | 'anomaly') {
    setSimulating(mode);
    try {
      await fetch('/api/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode })
      });
      await new Promise((r) => setTimeout(r, 800));
      await fetchAll();
    } finally {
      setSimulating(null);
    }
  }

  async function handleReview(
    incidentId: string,
    decision: 'APPROVE' | 'DISMISS',
    analyst: string,
    notes: string
  ) {
    await fetch(`/api/incidents/${encodeURIComponent(incidentId)}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, analyst, notes })
    });
    await fetchAll();
  }

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <TelemetryHeader
        overview={overview}
        live={live}
        onToggleLive={() => setLive((v) => !v)}
        onRefresh={() => void fetchAll()}
        onSimulate={handleSimulate}
        simulating={simulating}
      />

      <main className="mx-auto max-w-[1680px] space-y-3 p-4">
        <TelemetryChart
          timeline={overview?.timeline ?? []}
          stats={overview?.stats}
          redisBacklog={overview?.redisBacklog}
        />

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1.55fr_1fr]">
          <LogStreamPanel
            logs={logs}
            services={overview?.stats.servicesList ?? []}
            serviceFilter={serviceFilter}
            levelFilter={levelFilter}
            formatFilter={formatFilter}
            searchQuery={searchQuery}
            citedIdsFilter={citedIdsFilter}
            onServiceChange={setServiceFilter}
            onLevelChange={setLevelFilter}
            onFormatChange={setFormatFilter}
            onSearchChange={setSearchQuery}
            onClearCitedFilter={() => setCitedIdsFilter(null)}
          />

          <IncidentDossierPanel
            incidents={incidents}
            onFilterCitedLogs={(ids) => setCitedIdsFilter(ids)}
            onReviewSubmit={handleReview}
          />
        </div>
      </main>
    </div>
  );
}
