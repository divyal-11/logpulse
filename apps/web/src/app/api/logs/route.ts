import { NextRequest, NextResponse } from 'next/server';
import { readOnlyPool } from '@logpulse/database';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const service = searchParams.get('service')?.trim() || '';
  const level = searchParams.get('level')?.trim() || '';
  const format = searchParams.get('format')?.trim() || '';
  const q = searchParams.get('q')?.trim() || '';
  const citedIdsParam = searchParams.get('ids')?.trim() || '';
  const limit = Math.min(1000, Math.max(20, Number(searchParams.get('limit')) || 250));

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (service && service !== 'ALL') {
    params.push(service);
    conditions.push(`service_name = $${params.length}`);
  }
  if (level && level !== 'ALL') {
    params.push(level);
    conditions.push(`level = $${params.length}`);
  }
  if (format && format !== 'ALL') {
    params.push(format);
    conditions.push(`format = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    conditions.push(`(message ILIKE $${params.length} OR COALESCE(event_template, '') ILIKE $${params.length})`);
  }
  if (citedIdsParam) {
    const ids = citedIdsParam.split(',').map((s) => s.trim()).filter(Boolean);
    if (ids.length > 0) {
      params.push(ids);
      conditions.push(`id = ANY($${params.length}::uuid[])`);
    }
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit);

  try {
    const res = await readOnlyPool.query(
      `
      SELECT
        id::text AS id,
        event_id AS "eventId",
        timestamp,
        ingested_at AS "ingestedAt",
        service_name AS "serviceName",
        hostname,
        level,
        format,
        event_template AS "eventTemplate",
        message,
        attributes,
        raw
      FROM logs_normalized
      ${whereClause}
      ORDER BY ingested_at DESC, timestamp DESC
      LIMIT $${params.length}
      `,
      params
    );

    return NextResponse.json({ logs: res.rows });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message, logs: [] }, { status: 500 });
  }
}
