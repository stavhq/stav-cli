/**
 * Sign-in through the browser (R-17, C-4): Auth0 authorization code with
 * PKCE on a loopback redirect, on a native application with no secret.
 *
 * - The listener binds 127.0.0.1 only, on one of three fixed ports (the
 *   callback URLs registered on the Auth0 application).
 * - The answer must carry the state we sent; the code is exchanged with the
 *   PKCE verifier.
 * - offline_access gives a refresh token, so the browser opens once; a
 *   refresh also skips the human check on first login (it ran already).
 */

import http from 'node:http';
import { spawn } from 'node:child_process';

import type { Config } from '../config.js';
import { StavError } from '../errors.js';
import type { Fetch } from '../http.js';
import { USER_AGENT } from '../http.js';
import type { Store } from '../store/index.js';
import { terminalText } from '../terminal-text.js';
import { challengeOf, newState, newVerifier } from './pkce.js';

export const CALLBACK_PORTS = [53682, 53683, 53684] as const;
const SESSION_KEY = 'session';
const SCOPE = 'openid profile email offline_access';

export interface Session {
  access_token: string;
  refresh_token?: string;
  /** Epoch seconds. */
  expires_at: number;
}

interface TokenAnswer {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}

function needClientId(cfg: Config): string {
  if (!cfg.auth0ClientId) {
    throw new StavError(
      'This build of the Stav CLI has no sign-in application yet. Set STAV_API_KEY to use a key, or STAV_AUTH0_CLIENT_ID.',
      'no_client_id',
    );
  }
  return cfg.auth0ClientId;
}

async function tokenCall(fetchFn: Fetch, cfg: Config, body: Record<string, string>): Promise<TokenAnswer> {
  let res: Response;
  try {
    res = await fetchFn(`https://${cfg.auth0Domain}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new StavError(`Could not reach ${cfg.auth0Domain}.`, 'network');
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof data.access_token !== 'string') {
    const reason = typeof data.error_description === 'string' ? printable(data.error_description) : `HTTP ${res.status}`;
    throw new StavError(`Sign-in failed: ${reason}`, 'sign_in_failed', res.status);
  }
  return data as unknown as TokenAnswer;
}

function toSession(t: TokenAnswer, previous?: Session): Session {
  return {
    access_token: t.access_token,
    // A rotated refresh token replaces the old one; keep the old one when none came back.
    refresh_token: t.refresh_token ?? previous?.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + Math.max(0, (t.expires_in ?? 0) - 60),
  };
}

export async function readSession(store: Store): Promise<Session | null> {
  const raw = await store.get(SESSION_KEY);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Session;
    return typeof s.access_token === 'string' ? s : null;
  } catch {
    return null;
  }
}

/** A valid access token, refreshed when it is old; null when not signed in. */
export async function accessToken(fetchFn: Fetch, cfg: Config, store: Store): Promise<string | null> {
  const s = await readSession(store);
  if (!s) return null;
  if (s.expires_at > Math.floor(Date.now() / 1000)) return s.access_token;
  if (!s.refresh_token) return null;
  try {
    const t = await tokenCall(fetchFn, cfg, {
      grant_type: 'refresh_token',
      client_id: needClientId(cfg),
      refresh_token: s.refresh_token,
    });
    const next = toSession(t, s);
    await store.set(SESSION_KEY, JSON.stringify(next));
    return next.access_token;
  } catch (err) {
    // A refused refresh token (expired, revoked) means "sign in again". A
    // network failure or an Auth0 outage is said as what it is.
    if (err instanceof StavError && (err.status === 400 || err.status === 401 || err.status === 403)) return null;
    throw err instanceof StavError ? err : new StavError(`Could not reach ${cfg.auth0Domain} to renew the sign-in.`, 'network');
  }
}

export interface LoginIO {
  /** Open the URL in a browser; print it either way. */
  open(url: string): void;
  log(line: string): void;
}

export const defaultIO: LoginIO = {
  open(url) {
    const [cmd, args] =
      process.platform === 'darwin' ? ['open', [url]]
      : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : ['xdg-open', [url]];
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
      child.on('error', () => undefined);
      child.unref();
    } catch {
      // The URL is printed too.
    }
  },
  log: (line) => process.stderr.write(`${terminalText(line)}\n`),
};

/** Text from a web page, safe to print: no control characters, bounded. */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 300);
}

/** Listen on the first free callback port; resolve with the code or reject. */
function listen(expectedState: string, timeoutMs: number): Promise<{ port: number; code: Promise<string>; close(): void }> {
  return new Promise((resolveListen, rejectListen) => {
    let resolveCode!: (c: string) => void;
    let rejectCode!: (e: Error) => void;
    const code = new Promise<string>((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      // Only an answer with our state counts. Anything else (a stray tab, a
      // page that knows the port) is ignored, and the CLI keeps waiting.
      if (url.searchParams.get('state') !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end('This is not the sign-in the Stav CLI started.');
        return;
      }
      const page = (title: string) =>
        `<!doctype html><meta charset="utf-8"><title>Stav CLI</title><body style="font-family:system-ui;margin:4rem"><h1>${title}</h1><p>You can close this tab and go back to the terminal.</p></body>`;
      const err = url.searchParams.get('error');
      if (err) {
        res.writeHead(400, { 'Content-Type': 'text/html' }).end(page('Sign-in was not completed'));
        rejectCode(new StavError(`Sign-in was not completed: ${printable(url.searchParams.get('error_description') ?? err)}`, 'sign_in_failed'));
        return;
      }
      const got = url.searchParams.get('code');
      if (!got) {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(page('You are signed in to Stav'));
      resolveCode(got);
    });
    const timer = setTimeout(() => rejectCode(new StavError('Sign-in timed out. Run stav login again.', 'timeout')), timeoutMs);
    timer.unref();
    const close = () => {
      clearTimeout(timer);
      server.close();
    };
    const tryPort = (i: number) => {
      if (i >= CALLBACK_PORTS.length) {
        rejectListen(new StavError(`Ports ${CALLBACK_PORTS.join(', ')} on 127.0.0.1 are all in use.`, 'ports_busy'));
        return;
      }
      const port = CALLBACK_PORTS[i];
      const onListening = () => {
        server.off('error', onError);
        resolveListen({ port, code, close });
      };
      const onError = () => {
        // A busy port: drop this attempt's listener, or a later success
        // would report this port to Auth0.
        server.off('listening', onListening);
        tryPort(i + 1);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    };
    tryPort(0);
  });
}

export async function login(
  fetchFn: Fetch, cfg: Config, store: Store, io: LoginIO = defaultIO, timeoutMs = 5 * 60_000,
): Promise<Session> {
  const clientId = needClientId(cfg);
  const verifier = newVerifier();
  const state = newState();
  const listener = await listen(state, timeoutMs);
  try {
    const redirectUri = `http://127.0.0.1:${listener.port}/callback`;
    const url = new URL(`https://${cfg.auth0Domain}/authorize`);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      audience: cfg.auth0Audience,
      scope: SCOPE,
      code_challenge: challengeOf(verifier),
      code_challenge_method: 'S256',
      state,
    }).toString();
    io.log('Opening your browser to sign in to Stav. If it does not open, visit:');
    io.log(url.toString());
    io.open(url.toString());
    const code = await listener.code;
    const t = await tokenCall(fetchFn, cfg, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });
    const session = toSession(t);
    await store.set(SESSION_KEY, JSON.stringify(session));
    return session;
  } finally {
    listener.close();
  }
}

/** Remove the sign-in here and revoke its refresh token at Auth0. */
export async function logout(fetchFn: Fetch, cfg: Config, store: Store): Promise<boolean> {
  const s = await readSession(store);
  await store.delete(SESSION_KEY);
  if (s?.refresh_token && cfg.auth0ClientId) {
    await fetchFn(`https://${cfg.auth0Domain}/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ client_id: cfg.auth0ClientId, token: s.refresh_token }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
  }
  return s !== null;
}
