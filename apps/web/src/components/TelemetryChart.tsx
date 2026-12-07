'use client';

import React from 'react';
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import type { OverviewPayload, TimelineBucket } from '@/types/telemetry';

interface TelemetryChartProps {
  timeline: TimelineBucket[];
  stats: OverviewPayload['stats'] | undefined;
  redisBacklog: OverviewPayload['redisBacklog'] | undefined;
}

export function TelemetryChart({ timeline, stats, redisBacklog }: TelemetryChartProps) {
  const total = stats?.totalLogs ?? 0;
  const templated = stats?.templatedCount ?? 0;
  const coveragePct = total > 0 ? Math.round((templated / total) * 100) : 0;

  return (
    <section className="rounded border border-hairline bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-2.5">
        <div className="flex items-center gap-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-inksecondary">
            Ingestion &amp; Anomaly Telemetry
          </h2>
          <div className="flex items-center gap-3 font-mono text-[11px] text-inkmuted">
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm bg-teal" /> Normal
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm bg-amber" /> Warn / Anomaly Score
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm bg-crimson" /> Error/Fatal
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4 font-mono text-[11px] tabular-nums text-inksecondary">
          <span>
            Parsers PEL: <strong className="text-ink">{redisBacklog?.parsersPending ?? 0}</strong>
          </span>
          <span>
            Archiver PEL: <strong className="text-ink">{redisBacklog?.archiverPending ?? 0}</strong>
          </span>
          <span>
            Drain3 Coverage: <strong className="text-teal">{coveragePct}%</strong> ({templated.toLocaleString()})
          </span>
          <span>
            Errors: <strong className="text-crimson">{(stats?.errorCount ?? 0).toLocaleString()}</strong>
          </span>
        </div>
      </div>

      <div className="h-44 w-full px-2 py-2">
        {timeline.length === 0 ? (
          <div className="flex h-full items-center justify-center font-mono text-xs text-inkmuted">
            Waiting for telemetry buckets in the last 45 minutes — click &ldquo;Send Normal&rdquo; or &ldquo;Inject Probe&rdquo; above.
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={timeline} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
              <CartesianGrid stroke="#22262E" strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="bucket"
                stroke="#6E7582"
                tick={{ fill: '#6E7582', fontSize: 11, fontFamily: 'var(--font-mono)' }}
                axisLine={{ stroke: '#22262E' }}
                tickLine={false}
              />
              <YAxis
                yAxisId="left"
                stroke="#6E7582"
                tick={{ fill: '#6E7582', fontSize: 11, fontFamily: 'var(--font-mono)' }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                yAxisId="right"
                orientation="right"
                domain={[0, 1]}
                stroke="#F59E0B"
                tick={{ fill: '#F59E0B', fontSize: 11, fontFamily: 'var(--font-mono)' }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#111317',
                  borderColor: '#313744',
                  borderRadius: '4px',
                  fontSize: '12px',
                  fontFamily: 'var(--font-mono)',
                  color: '#F4F4F5'
                }}
              />
              <Bar yAxisId="left" dataKey="normalLogs" stackId="vol" name="Normal Logs" fill="#14B8A6" radius={[2, 2, 0, 0]} />
              <Bar yAxisId="left" dataKey="warnLogs" stackId="vol" name="Warnings" fill="#F59E0B" />
              <Bar yAxisId="left" dataKey="errorLogs" stackId="vol" name="Errors/Fatal" fill="#EF4444" />
              <Line
                yAxisId="right"
                type="monotone"
                dataKey="maxAnomalyScore"
                name="Max Anomaly Score"
                stroke="#F59E0B"
                strokeWidth={2}
                dot={{ r: 3, fill: '#F59E0B' }}
              />
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>
    </section>
  );
}
