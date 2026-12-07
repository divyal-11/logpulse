'use client';

import React, { useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Filter, Search, X } from 'lucide-react';
import type { NormalizedLogRow } from '@/types/telemetry';

interface LogStreamPanelProps {
  logs: NormalizedLogRow[];
  services: string[];
  serviceFilter: string;
  levelFilter: string;
  formatFilter: string;
  searchQuery: string;
  citedIdsFilter: string[] | null;
  onServiceChange: (v: string) => void;
  onLevelChange: (v: string) => void;
  onFormatChange: (v: string) => void;
  onSearchChange: (v: string) => void;
  onClearCitedFilter: () => void;
}

const LEVEL_STYLES: Record<string, string> = {
  INFO: 'border-teal/30 bg-teal/10 text-teal',
  DEBUG: 'border-hairline bg-elevated text-inkmuted',
  TRACE: 'border-hairline bg-elevated text-inkmuted',
  WARN: 'border-amber/40 bg-amber/10 text-amber',
  ERROR: 'border-crimson/40 bg-crimson/10 text-crimson',
  FATAL: 'border-crimson bg-crimson/20 text-crimson font-semibold'
};

const FORMAT_STYLES: Record<string, string> = {
  JSON: 'text-cobalt border-cobalt/30 bg-cobalt/10',
  RFC5424_SYSLOG: 'text-amber border-amber/30 bg-amber/10',
  HDFS: 'text-teal border-teal/30 bg-teal/10',
  NGINX: 'text-inksecondary border-strongborder bg-elevated'
};

export function LogStreamPanel({
  logs,
  services,
  serviceFilter,
  levelFilter,
  formatFilter,
  searchQuery,
  citedIdsFilter,
  onServiceChange,
  onLevelChange,
  onFormatChange,
  onSearchChange,
  onClearCitedFilter
}: LogStreamPanelProps) {
  const parentRef = useRef<HTMLDivElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showTemplates, setShowTemplates] = useState(false);

  const rowVirtualizer = useVirtualizer({
    count: logs.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 36,
    overscan: 12
  });

  const selectedLog = useMemo(
    () => logs.find((l) => l.id === selectedId) ?? null,
    [logs, selectedId]
  );

  return (
    <section className="flex flex-col rounded border border-hairline bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-inksecondary">
            Live Normalized Log Stream
          </h2>
          <span className="rounded border border-hairline bg-canvas px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-inkmuted">
            {logs.length} rows
          </span>
          {citedIdsFilter && citedIdsFilter.length > 0 && (
            <button
              type="button"
              onClick={onClearCitedFilter}
              className="flex items-center gap-1 rounded border border-amber/40 bg-amber/10 px-2 py-0.5 font-mono text-[11px] text-amber"
            >
              <Filter className="h-3 w-3" /> Cited ({citedIdsFilter.length}) <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => setShowTemplates((v) => !v)}
          className={`rounded border px-2 py-1 font-mono text-[11px] transition ${
            showTemplates
              ? 'border-teal/40 bg-teal/10 text-teal'
              : 'border-hairline bg-canvas text-inksecondary hover:border-strongborder'
          }`}
        >
          {showTemplates ? 'View: Drain3 Templates' : 'View: Normalized Message'}
        </button>
      </div>

      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-hairline bg-canvas/60 px-3 py-2">
        <div className="relative min-w-[180px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-inkmuted" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Filter message or Drain3 template..."
            className="w-full rounded border border-hairline bg-surface py-1 pl-8 pr-2.5 font-mono text-xs text-ink placeholder:text-inkmuted focus:border-teal focus:outline-none"
          />
        </div>

        <select
          value={serviceFilter}
          onChange={(e) => onServiceChange(e.target.value)}
          aria-label="Filter by service"
          className="rounded border border-hairline bg-surface px-2 py-1 font-mono text-xs text-inksecondary focus:border-teal focus:outline-none"
        >
          <option value="ALL">All Services</option>
          {services.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-1">
          {['ALL', 'INFO', 'WARN', 'ERROR', 'FATAL'].map((lv) => (
            <button
              key={lv}
              type="button"
              onClick={() => onLevelChange(lv)}
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition ${
                levelFilter === lv
                  ? 'border-strongborder bg-elevated text-ink'
                  : 'border-transparent text-inkmuted hover:text-inksecondary'
              }`}
            >
              {lv}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1 border-l border-hairline pl-2">
          {[
            { label: 'ALL', val: 'ALL' },
            { label: 'JSON', val: 'JSON' },
            { label: 'SYSLOG', val: 'RFC5424_SYSLOG' },
            { label: 'HDFS', val: 'HDFS' },
            { label: 'NGINX', val: 'NGINX' }
          ].map((fmt) => (
            <button
              key={fmt.val}
              type="button"
              onClick={() => onFormatChange(fmt.val)}
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition ${
                formatFilter === fmt.val
                  ? 'border-teal/40 bg-teal/10 text-teal'
                  : 'border-transparent text-inkmuted hover:text-inksecondary'
              }`}
            >
              {fmt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Table header */}
      <div className="grid grid-cols-[90px_110px_64px_82px_1fr] gap-2 border-b border-hairline bg-elevated/60 px-3 py-1.5 font-mono text-[10px] uppercase tracking-wider text-inkmuted">
        <span>Time</span>
        <span>Service</span>
        <span>Level</span>
        <span>Format</span>
        <span>{showTemplates ? 'Drain3 Template' : 'Message'}</span>
      </div>

      {/* Virtualized rows */}
      <div ref={parentRef} className="h-[420px] overflow-auto bg-canvas">
        {logs.length === 0 ? (
          <div className="flex h-full items-center justify-center font-mono text-xs text-inkmuted">
            No matching normalized logs found.
          </div>
        ) : (
          <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const row = logs[virtualRow.index];
              const isSelected = row.id === selectedId;
              const timeStr = new Date(row.ingestedAt || row.timestamp).toLocaleTimeString([], {
                hour12: false,
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit'
              });
              const levelCls = LEVEL_STYLES[row.level] ?? 'border-hairline bg-elevated text-inksecondary';
              const fmtShort = row.format === 'RFC5424_SYSLOG' ? 'SYSLOG' : row.format;
              const fmtCls = FORMAT_STYLES[row.format] ?? 'text-inkmuted border-hairline bg-elevated';

              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => setSelectedId(isSelected ? null : row.id)}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: `${virtualRow.size}px`,
                    transform: `translateY(${virtualRow.start}px)`
                  }}
                  className={`grid grid-cols-[90px_110px_64px_82px_1fr] items-center gap-2 border-b border-hairline/70 px-3 text-left font-mono text-xs transition ${
                    isSelected ? 'bg-elevated text-ink' : 'hover:bg-surface/80'
                  }`}
                >
                  <span className="truncate tabular-nums text-inkmuted">{timeStr}</span>
                  <span className="truncate text-inksecondary">{row.serviceName}</span>
                  <span>
                    <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] leading-none ${levelCls}`}>
                      {row.level}
                    </span>
                  </span>
                  <span>
                    <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] leading-none ${fmtCls}`}>
                      {fmtShort}
                    </span>
                  </span>
                  <span className="truncate text-ink">
                    {showTemplates && row.eventTemplate ? (
                      <span className="text-teal">{row.eventTemplate}</span>
                    ) : (
                      row.message
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Selected log forensic inspector */}
      {selectedLog && (
        <div className="border-t border-strongborder bg-elevated p-3 font-mono text-xs">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-teal">Log Event Inspector</span>
              <span className="text-inkmuted">{selectedLog.id}</span>
            </div>
            <button
              type="button"
              onClick={() => setSelectedId(null)}
              className="rounded border border-hairline px-1.5 py-0.5 text-[10px] text-inksecondary hover:text-ink"
            >
              Close
            </button>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            <div className="rounded border border-hairline bg-canvas p-2">
              <div className="mb-1 text-[10px] uppercase text-inkmuted">Drain3 Template &amp; Metadata</div>
              <div className="text-teal">{selectedLog.eventTemplate ?? 'Pending template clustering'}</div>
              <div className="mt-1.5 text-[11px] text-inksecondary">
                Host: {selectedLog.hostname} · Stream ID: {selectedLog.eventId}
              </div>
              <div className="mt-1 text-[11px] text-inkmuted">
                Attributes: {JSON.stringify(selectedLog.attributes)}
              </div>
            </div>
            <div className="rounded border border-hairline bg-canvas p-2">
              <div className="mb-1 text-[10px] uppercase text-inkmuted">Lossless Raw Payload</div>
              <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all text-[11px] text-inksecondary">
                {selectedLog.raw}
              </pre>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
