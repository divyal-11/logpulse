export interface ServiceStatus {
  name: string;
  healthy: boolean;
  detail: string;
}

export interface TimelineBucket {
  bucket: string;
  normalLogs: number;
  warnLogs: number;
  errorLogs: number;
  maxAnomalyScore: number;
}

export interface OverviewPayload {
  services: ServiceStatus[];
  redisBacklog: {
    parsersLag: number;
    parsersPending: number;
    archiverLag: number;
    archiverPending: number;
  };
  stats: {
    totalLogs: number;
    errorCount: number;
    templatedCount: number;
    openIncidents: number;
    servicesList: string[];
  };
  timeline: TimelineBucket[];
}

export interface NormalizedLogRow {
  id: string;
  eventId: string;
  timestamp: string;
  ingestedAt: string;
  serviceName: string;
  hostname: string;
  level: string;
  format: string;
  eventTemplate: string | null;
  message: string;
  attributes: Record<string, unknown>;
  raw: string;
}

export interface IncidentItem {
  id: string;
  title: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | string;
  status: 'TRIAGING' | 'AWAITING_APPROVAL' | 'APPROVED' | 'DISMISSED' | string;
  detected_at: string;
  anomaly_score: number;
  root_cause_summary: string | null;
  mitre_attack_technique: string | null;
  mitigation_steps: string[];
  cited_log_ids: string[];
  approved_by: string | null;
  approved_at: string | null;
}
