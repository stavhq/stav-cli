/** An error the CLI shows as one plain message, with a code for scripts. */
export class StavError extends Error {
  constructor(
    message: string,
    readonly code: string = 'error',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'StavError';
  }
}

/**
 * The three error shapes the Stav API answers with:
 *   {"detail": "text"}
 *   {"detail": {"code": "...", "message": "..."}}
 *   {"detail": {"error": {"code": "...", "message": "...", "type": "..."}}}
 * The gateway answers {"error": {"code", "message"}}.
 */
export function readError(status: number, body: unknown): StavError {
  const pick = (o: unknown): { code?: string; message?: string } | null => {
    if (!o || typeof o !== 'object') return null;
    const r = o as Record<string, unknown>;
    if (typeof r.code === 'string' || typeof r.message === 'string') {
      return { code: typeof r.code === 'string' ? r.code : undefined, message: typeof r.message === 'string' ? r.message : undefined };
    }
    return null;
  };
  let code: string | undefined;
  let message: string | undefined;
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const detail = b.detail;
    if (typeof detail === 'string') message = detail;
    else if (detail && typeof detail === 'object') {
      const d = detail as Record<string, unknown>;
      const inner = pick(d.error) ?? pick(d);
      code = inner?.code;
      message = inner?.message;
    } else {
      const inner = pick(b.error);
      code = inner?.code;
      message = inner?.message;
    }
  } else if (typeof body === 'string' && body.trim()) {
    message = body.trim().slice(0, 300);
  }
  return new StavError(message || `Stav answered HTTP ${status}`, code || `http_${status}`, status);
}
