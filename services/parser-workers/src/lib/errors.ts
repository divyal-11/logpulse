export type FailureKind = 'data' | 'transient';

const TRANSIENT_NET_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH'
]);

const TRANSIENT_SQLSTATE_CLASSES = new Set(['08', '53', '57']);
const DATA_SQLSTATE_CLASSES = new Set(['22', '23']);

const TRANSIENT_MSG_PATTERNS = [
  /timeout exceeded when trying to connect/i,
  /connection terminated unexpectedly/i,
  /remaining connection slots/i,
  /too many clients/i
];

function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { code?: unknown; cause?: unknown };
  if (typeof e.code === 'string') return e.code;
  if (e.cause) return extractErrorCode(e.cause);
  return undefined;
}

/**
 * Classifies sink errors into deterministic 'data' vs 'transient' categories.
 * Unknown errors default to 'transient' so outages never quarantine good logs.
 */
export function classifySinkError(err: unknown): FailureKind {
  const code = extractErrorCode(err);
  if (code) {
    if (TRANSIENT_NET_CODES.has(code)) return 'transient';
    const sqlClass = code.slice(0, 2);
    if (DATA_SQLSTATE_CLASSES.has(sqlClass)) return 'data';
    if (TRANSIENT_SQLSTATE_CLASSES.has(sqlClass)) return 'transient';
  }

  const msg = err instanceof Error ? err.message : String(err);
  if (TRANSIENT_MSG_PATTERNS.some((re) => re.test(msg))) return 'transient';

  return 'transient';
}

export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
