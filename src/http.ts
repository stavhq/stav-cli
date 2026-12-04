/**
 * The one HTTP client. Global fetch (Node 22+), a User-Agent that names the
 * CLI (audited as origin "api" in Stav), and every Stav error shape turned
 * into a StavError.
 */

import { readError, StavError } from './errors.js';
import { VERSION } from './version.js';

export type Fetch = typeof fetch;

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  token?: string;
  /** X-Team-Id: the workspace. Always sent once one is chosen (R-21). */
  teamId?: string;
  body?: unknown;
  /** Answer null instead of throwing for these statuses. */
  nullOn?: number[];
  /** Give up after this long (default 30 s). */
  timeoutMs?: number;
}

export const USER_AGENT = `stav-cli/${VERSION} (${process.platform}; node ${process.versions.node})`;

export async function request<T>(fetchFn: Fetch, url: string, opts: RequestOptions = {}): Promise<T | null> {
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.teamId) headers['X-Team-Id'] = opts.teamId;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  let text: string;
  try {
    res = await fetchFn(url, {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
    text = await res.text();
  } catch (err) {
    throw new StavError(`Could not reach ${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`, 'network');
  }
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: keep the text for the error message.
  }
  if (res.ok) return body as T;
  if (opts.nullOn?.includes(res.status)) return null;
  throw readError(res.status, body);
}
