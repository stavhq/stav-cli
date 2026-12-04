/**
 * The passkey page (WATCH.md § 4): the CLI opens it in the browser and gets
 * the answer back on 127.0.0.1. Everything the page needs is after `#`, so it
 * never reaches Stav.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { newState } from '../auth/pkce.js';
import { StavError } from '../errors.js';
import { decode } from './wire.js';

export interface PasskeyAnswer {
  id: string;
  client_data: string;
  auth_data: string;
  alg?: number;
  public_key?: string;
  signature?: string;
}

const PASSKEY_ALGS = [-7, -8, -257];

/** The fields of this mode and nothing else, or null. The connector checks what they say. */
function readAnswer(mode: 'pair' | 'watch', raw: string | null): PasskeyAnswer | null {
  let o: Record<string, unknown> | null;
  try {
    o = JSON.parse((decode(raw, 'base64url') ?? '').toString()) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  const text = (name: string) => (decode(o?.[name], 'base64url') ? (o![name] as string) : null);
  const [id, client_data, auth_data] = ['id', 'client_data', 'auth_data'].map(text);
  if (!id || !client_data || !auth_data) return null;
  if (mode === 'pair') {
    const public_key = text('public_key');
    return public_key && PASSKEY_ALGS.includes(o!.alg as number) ? { id, alg: o!.alg as number, public_key, client_data, auth_data } : null;
  }
  const signature = text('signature');
  return signature ? { id, client_data, auth_data, signature } : null;
}

const PAGE = (text: string) =>
  `<!doctype html><meta charset="utf-8"><title>Stav CLI</title><body style="font-family:system-ui;margin:4rem"><h1>${text}</h1><p>You can close this tab and go back to the terminal.</p></body>`;

export interface PasskeyPage {
  url: string;
  /** Rejects when the person cancels, after 5 minutes, or when `signal` aborts. */
  answer: Promise<PasskeyAnswer>;
  close(): void;
}

export async function passkeyPage(
  o: { portal: string; h: Buffer; agent: string; signal: AbortSignal; timeoutMs: number } & ({ mode: 'pair'; computer: string } | { mode: 'watch'; id: string }),
): Promise<PasskeyPage> {
  const state = newState();
  let resolve!: (a: PasskeyAnswer) => void;
  let reject!: (e: unknown) => void;
  const answer = new Promise<PasskeyAnswer>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  answer.catch(() => undefined); // It may end while nobody waits for it yet.
  let used = false;
  const server = http.createServer((req, res) => {
    const [path, query = ''] = (req.url ?? '').split('?', 2);
    const params = new URLSearchParams(query);
    const error = params.get('error');
    const got = readAnswer(o.mode, params.get('answer'));
    // Anything else, such as a stray tab or a page that guesses the port, is ignored.
    if (used || req.method !== 'GET' || path !== '/passkey' || params.get('state') !== state
      || !(got || error === 'cancelled' || error === 'failed')) {
      res.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    used = true;
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
    res.end(PAGE(got ? 'The terminal has the answer' : 'The passkey was not used'));
    if (got) resolve(got);
    else if (error === 'cancelled') reject(new StavError('Cancelled in the browser.', 'cancelled'));
    else reject(new StavError('The browser could not use a passkey. Try another browser, or another place to keep passkeys.', 'passkey_failed'));
  });
  await new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(0, '127.0.0.1', ok);
  });
  const timer = setTimeout(() => reject(new StavError('Nothing came back from the browser in time. Run the command again.', 'timeout')), o.timeoutMs);
  const onAbort = () => reject(o.signal.reason);
  if (o.signal.aborted) onAbort();
  else o.signal.addEventListener('abort', onAbort, { once: true });

  const fragment = {
    v: 1, mode: o.mode, h: o.h.toString('base64url'), port: (server.address() as AddressInfo).port, state, agent: o.agent,
    ...(o.mode === 'pair' ? { computer: o.computer } : { id: o.id }),
  };
  return {
    url: `${o.portal}/app/agent-passkey#${Buffer.from(JSON.stringify(fragment)).toString('base64url')}`,
    answer,
    close() {
      clearTimeout(timer);
      o.signal.removeEventListener('abort', onAbort);
      server.close();
    },
  };
}
