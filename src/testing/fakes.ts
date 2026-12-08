/** Test helpers: a fake fetch that routes by method + path, and fake deps. */

import type { SpawnOptions } from 'node:child_process';

import type { Config } from '../config.js';
import type { Deps } from '../launch.js';
import type { Prompter } from '../prompt.js';
import { MemoryStore } from '../store/index.js';

export const CFG: Config = {
  apiUrl: 'https://portal.test',
  gatewayUrl: 'https://gw.test',
  relayUrl: 'wss://relay.test',
  auth0Domain: 'auth.test',
  auth0ClientId: 'cli-client',
  auth0Audience: 'https://api.test/',
};

export interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (call: Call) => { status?: number; body?: unknown };

export function fakeFetch(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const body = typeof init?.body === 'string' ? (() => { try { return JSON.parse(init.body as string); } catch { return init.body; } })() : undefined;
    const call: Call = { method, path: `${url.host}${url.pathname}`, headers, body };
    calls.push(call);
    const handler = routes[`${method} ${call.path}`];
    if (!handler) return new Response(JSON.stringify({ detail: 'not found' }), { status: 404 });
    const { status = 200, body: out = {} } = handler(call);
    return new Response(JSON.stringify(out), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fn, calls };
}

export function prompter(answers: string[], interactive = true): Prompter & { asked: string[] } {
  const asked: string[] = [];
  return {
    interactive,
    asked,
    async ask(q) {
      asked.push(q);
      return answers.shift() ?? '';
    },
  };
}

export const RECIPE = { v: 1, adapter: 'claude-code', min_cli: '0.1.0', default_model: 'zai-org/glm-5-2' };

/** The happy path: an ADMIN in one funded workspace, catalogue on, CLI released. */
export function standardRoutes(over: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    'GET gw.test/v1/public/apps/claude-code': () => ({ body: { slug: 'claude-code', name: 'Claude Code', cli_available: true, launch_recipe: RECIPE } }),
    'GET gw.test/v1/public/apps/codex': () => ({ body: { slug: 'codex', name: 'Codex', cli_available: true, launch_recipe: { v: 1, adapter: 'codex', min_cli: '0.1.0' } } }),
    'GET portal.test/api/settings/me/teams': () => ({ body: [{ id: 't1', name: 'Acme', slug: 'acme', role: 'ADMIN' }] }),
    'GET portal.test/api/auth/me': () => ({ body: { email: 'ada@acme.test', team_id: 't1', team_name: 'Acme', team_role: 'ADMIN' } }),
    'GET portal.test/api/billing/wallet': () => ({ body: { balance: 12.5 } }),
    'GET gw.test/v1/models/zai-org/glm-5-2/endpoints': () => ({ body: { data: { id: 'zai-org/glm-5-2', endpoints: [{ context_length: 96000 }, { context_length: 1048576 }, { context_length: null }] } } }),
    'GET gw.test/v1/models/zai-org/glm-5-2': () => ({ body: { id: 'zai-org/glm-5-2', context_length: 96000 } }),
    'POST portal.test/api/api-keys/': (c) => ({ body: { id: 'k1', full_key: 'sk_stav_live_SECRET', name: (c.body as { name: string }).name } }),
    'POST portal.test/api/user-keys/': (c) => ({ body: { id: 'u1', full_key: 'sk_stav_user_live_SECRET', name: (c.body as { name: string }).name } }),
    'GET gw.test/v1/auth/validate': (c) => (c.headers.Authorization === 'Bearer sk_stav_live_SAVED'
      ? { body: { valid: true, team_id: 't1' } } : { status: 401, body: { error: { message: 'bad key' } } }),
    'GET portal.test/api/teams/current/members': () => ({ body: { items: [{ email: 'owner@acme.test', role: 'OWNER', status: 'ACTIVE' }, { email: 'm@acme.test', role: 'MEMBER' }] } }),
    ...over,
  };
}

export function deps(routes: Record<string, Handler>, over: Partial<Deps> = {}) {
  const f = fakeFetch(routes);
  const spawned: { command: string; args: string[]; options: SpawnOptions }[] = [];
  const logs: string[] = [];
  const saved: Record<string, string> = {};
  const store = new MemoryStore();
  const d: Deps = {
    cfg: CFG,
    fetchFn: f.fn,
    store,
    prompter: prompter(['y']),
    env: { PATH: '/usr/bin', HOME: '/nonexistent-home' },
    settings: {},
    saveSetting: async (n, v) => {
      saved[n] = v;
    },
    token: async () => 'access-token',
    signIn: async () => undefined,
    which: (p) => `/usr/local/bin/${p}`,
    spawn: async (command, args, options) => {
      spawned.push({ command, args, options });
      return 0;
    },
    log: (l) => logs.push(l),
    platform: 'darwin',
    ...over,
  };
  return { d, calls: f.calls, spawned, logs, saved, store };
}

/**
 * The terminal parts of `AgentDeps` (stav agent watch) when a test does not
 * look at them: 24 rows, never resized, and no key is ever typed.
 */
export const AGENT_TERMINAL = {
  rows: () => 24,
  onResize: () => () => undefined,
  keys: () => () => undefined,
};
