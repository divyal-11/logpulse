'use client';

import React from 'react';
import { Activity, AlertTriangle, Pause, Play, RefreshCw, Terminal, Zap } from 'lucide-react';
import type { OverviewPayload } from '@/types/telemetry';

interface TelemetryHeaderProps {
  overview: OverviewPayload | null;
  live: boolean;
  onToggleLive: () => void;
  onRefresh: () => void;
  onSimulate: (mode: 'normal' | 'anomaly') => Promise<void>;
  simulating: 'normal' | 'anomaly' | null;
}

export function TelemetryHeader({
  overview,
  live,
  onToggleLive,
  onRefresh,
  onSimulate,
  simulating
}: TelemetryHeaderProps) {
  const maxLag = overview
    ? Math.max(overview.redisBacklog.parsersLag, overview.redisBacklog.archiverLag)
    : 0;

  return (
    <header className="sticky top-0 z-30 border-b border-hairline bg-surface/95 px-4 py-2.5 backdrop-blur-sm">
      <div className="mx-auto flex max-w-[1680px] flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded border border-strongborder bg-elevated text-teal">
              <Terminal className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold tracking-tight text-ink">LogPulse</span>
                <span className="rounded border border-hairline bg-elevated px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-inksecondary">
                  Command Center
                </span>
              </div>
            </div>
          </div>

          <div className="hidden h-5 w-px bg-hairline xl:block" />

          <div className="flex flex-wrap items-center gap-1.5">
            {(overview?.services ?? []).map((svc) => (
              <div
                key={svc.name}
                title={svc.detail}
                className="flex items-center gap-1.5 rounded border border-hairline bg-canvas px-2 py-1 font-mono text-[11px]"
              >
                <span className={`h-1.5 w-1.5 rounded-full ${svc.healthy ? 'bg-teal' : 'bg-crimson'}`} />
                <span className="text-inksecondary">{svc.name}</span>
                <span className="hidden text-inkmuted sm:inline">· {svc.detail}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 rounded border border-hairline bg-canvas px-2.5 py-1 font-mono text-[11px] tabular-nums">
            <Activity className="h-3.5 w-3.5 text-teal" />
            <span className="text-inkmuted">Logs</span>
            <span className="font-semibold text-ink">{(overview?.stats.totalLogs ?? 0).toLocaleString()}</span>
            <span className="text-hairline">|</span>
            <span className="text-inkmuted">Lag</span>
            <span className={maxLag > 5000 ? 'font-semibold text-amber' : 'font-semibold text-teal'}>{maxLag.toLocaleString()}</span>
            <span className="text-hairline">|</span>
            <span className="text-inkmuted">Open</span>
            <span className={(overview?.stats.openIncidents ?? 0) > 0 ? 'font-semibold text-crimson' : 'font-semibold text-ink'}>
              {overview?.stats.openIncidents ?? 0}
            </span>
          </div>

          <button
            type="button"
            disabled={simulating !== null}
            onClick={() => void onSimulate('normal')}
            className="flex items-center gap-1.5 rounded border border-strongborder bg-elevated px-2.5 py-1 text-xs font-medium text-ink transition hover:border-teal/60 hover:text-teal disabled:opacity-50"
          >
            <Zap className="h-3.5 w-3.5 text-teal" />
            {simulating === 'normal' ? 'Sending...' : 'Send Normal'}
          </button>

          <button
            type="button"
            disabled={simulating !== null}
            onClick={() => void onSimulate('anomaly')}
            className="flex items-center gap-1.5 rounded border border-amber/40 bg-amber/10 px-2.5 py-1 text-xs font-medium text-amber transition hover:bg-amber/20 disabled:opacity-50"
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            {simulating === 'anomaly' ? 'Injecting...' : 'Inject Probe'}
          </button>

          <button
            type="button"
            onClick={onToggleLive}
            className={`flex items-center gap-1.5 rounded border px-2.5 py-1 font-mono text-[11px] transition ${
              live
                ? 'border-teal/40 bg-teal/10 text-teal'
                : 'border-hairline bg-canvas text-inksecondary hover:border-strongborder'
            }`}
          >
            {live ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            {live ? 'LIVE 3s' : 'PAUSED'}
          </button>

          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh telemetry"
            className="rounded border border-hairline bg-canvas p-1.5 text-inksecondary transition hover:border-strongborder hover:text-ink"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </header>
  );
}
