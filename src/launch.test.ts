import assert from 'node:assert/strict';
import { test } from 'node:test';

import { launch } from './launch.js';
import { deps, prompter, standardRoutes } from './testing/fakes.js';
import { StavError } from './errors.js';

const LAUNCH = { app: 'claude', appArgs: [] as string[] };

test('AC-12: an ADMIN gets a scoped workspace key named for the app, then the app starts', async () => {
  const t = deps(standardRoutes());
  assert.equal(await launch(LAUNCH, t.d), 0);

  const made = t.calls.find((c) => c.method === 'POST');
  assert.equal(made?.path, 'portal.test/api/api-keys/');
  assert.deepEqual(made?.body, {
    name: 'Claude Code (ada@acme.test)', scopes: ['inference:messages'], client_app: 'claude-code', environment: 'PRODUCTION',
  });
  assert.equal(made?.headers['X-Team-Id'], 't1', 'every /api call names the workspace');

  assert.equal(t.spawned.length, 1);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/claude');
  assert.equal(run.options.shell, false);
  assert.ok(!run.args.join(' ').includes('SECRET'), 'the key is never in the arguments');
  const env = run.options.env as Record<string, string>;
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk_stav_live_SECRET');
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://gw.test');
  assert.equal(env.ANTHROPIC_MODEL, 'zai-org/glm-5-2');
  assert.ok(!t.logs.join('\n').includes('SECRET'), 'the key is never printed');

  assert.equal(JSON.parse((await t.store.get('key:t1:claude-code:ada@acme.test'))!).secret, 'sk_stav_live_SECRET');
  assert.equal(t.saved.workspace, 't1');
});

test('a MEMBER gets a personal key with the same scopes and app', async () => {
  const t = deps(standardRoutes({
    'GET portal.test/api/auth/me': () => ({ body: { email: 'm@acme.test', team_role: 'MEMBER' } }),
  }));
  await launch(LAUNCH, t.d);
  const made = t.calls.find((c) => c.method === 'POST');
  assert.equal(made?.path, 'portal.test/api/user-keys/');
  assert.deepEqual((made?.body as { scopes: string[] }).scopes, ['inference:messages']);
});

test('AC-13: a MEMBER whose workspace has personal keys off gets a refusal that names who can change it, and nothing runs', async () => {
  const t = deps(standardRoutes({
    'GET portal.test/api/auth/me': () => ({ body: { email: 'm@acme.test', team_role: 'MEMBER' } }),
    'POST portal.test/api/user-keys/': () => ({ status: 403, body: { detail: { error: { code: 'user_keys_not_enabled', message: 'off', type: 'permission_error' } } } }),
  }));
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => {
    assert.equal(e.code, 'user_keys_not_enabled');
    assert.match(e.message, /owner@acme\.test/);
    assert.match(e.message, /Key policies/);
    return true;
  });
  assert.equal(t.spawned.length, 0);
  assert.equal(await t.store.get('key:t1:claude-code:ada@acme.test'), null);
});

test('a saved key that still works is used, and no key is made', async () => {
  const t = deps(standardRoutes());
  await t.store.set('key:t1:claude-code:ada@acme.test', JSON.stringify({ id: 'k0', secret: 'sk_stav_live_SAVED' }));
  await launch(LAUNCH, t.d);
  assert.ok(!t.calls.some((c) => c.method === 'POST'));
  assert.equal((t.spawned[0].options.env as Record<string, string>).ANTHROPIC_AUTH_TOKEN, 'sk_stav_live_SAVED');
});

test('a saved key that no longer works is replaced', async () => {
  const t = deps(standardRoutes());
  await t.store.set('key:t1:claude-code:ada@acme.test', JSON.stringify({ id: 'k0', secret: 'sk_stav_live_REVOKED' }));
  await launch(LAUNCH, t.d);
  assert.ok(t.calls.some((c) => c.method === 'POST' && c.path === 'portal.test/api/api-keys/'));
});

test('STAV_API_KEY skips sign-in and makes no key', async () => {
  const t = deps(standardRoutes(), { token: async () => { throw new Error('must not sign in'); } });
  t.d.env.STAV_API_KEY = 'sk_stav_live_MINE';
  await launch(LAUNCH, t.d);
  assert.ok(!t.calls.some((c) => c.path.startsWith('portal.test')));
  assert.equal((t.spawned[0].options.env as Record<string, string>).ANTHROPIC_AUTH_TOKEN, 'sk_stav_live_MINE');
});

test('saying no changes nothing', async () => {
  const t = deps(standardRoutes(), { prompter: prompter(['n']) });
  assert.equal(await launch(LAUNCH, t.d), 1);
  assert.ok(!t.calls.some((c) => c.method === 'POST'));
  assert.equal(t.spawned.length, 0);
  assert.deepEqual(t.saved, {});
});

test('without a terminal a new key needs --yes', async () => {
  const t = deps(standardRoutes(), { prompter: prompter([], false) });
  await assert.rejects(launch(LAUNCH, t.d), /--yes/);
  const ok = deps(standardRoutes(), { prompter: prompter([], false) });
  assert.equal(await launch({ ...LAUNCH, yes: true }, ok.d), 0);
});

test('an empty wallet stops before any key is made', async () => {
  const t = deps(standardRoutes({ 'GET portal.test/api/billing/wallet': () => ({ body: { balance: 0 } }) }));
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'wallet_empty' && /app\/billing/.test(e.message));
  assert.ok(!t.calls.some((c) => c.method === 'POST'));
});

test('R-22: an app that is not released, or a catalogue that is off, is refused', async () => {
  const off = deps(standardRoutes({ 'GET gw.test/v1/public/apps/claude-code': () => ({ status: 404, body: { detail: 'Not Found' } }) }));
  await assert.rejects(launch(LAUNCH, off.d), (e: StavError) => e.code === 'not_launchable');
  const unreleased = deps(standardRoutes({
    'GET gw.test/v1/public/apps/claude-code': () => ({ body: { slug: 'claude-code', cli_available: false, launch_recipe: null } }),
  }));
  await assert.rejects(launch(LAUNCH, unreleased.d), (e: StavError) => e.code === 'not_launchable');
});

test('a recipe that needs a newer CLI says how to update', async () => {
  const t = deps(standardRoutes({
    'GET gw.test/v1/public/apps/claude-code': () => ({ body: { cli_available: true, launch_recipe: { v: 1, adapter: 'claude-code', min_cli: '9.0.0' } } }),
  }));
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'update_cli' && /@stav-ai\/cli@latest/.test(e.message));
});

test('R-21: more than one workspace and no terminal is a refusal, never a guess', async () => {
  const t = deps(standardRoutes({
    'GET portal.test/api/settings/me/teams': () => ({ body: [{ id: 't1', name: 'A', role: 'ADMIN' }, { id: 't2', name: 'B', role: 'OWNER' }] }),
  }), { prompter: prompter([], false) });
  await assert.rejects(launch({ ...LAUNCH, yes: true }, t.d), (e: StavError) => e.code === 'workspace_required');
});

test('a bad model id never reaches the app', async () => {
  const t = deps(standardRoutes());
  await assert.rejects(launch({ ...LAUNCH, model: 'x; rm -rf ~' }, t.d), (e: StavError) => e.code === 'bad_model');
});

test('Codex: the provider is set with -c for this run only, and the key is only in STAV_API_KEY', async () => {
  const t = deps(standardRoutes());
  await launch({ app: 'codex', model: 'zai-org/glm-5-2', appArgs: ['exec', 'hi'] }, t.d);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/codex');
  assert.deepEqual(run.args.slice(-4), ['-m', 'zai-org/glm-5-2', 'exec', 'hi']);
  assert.ok(run.args.includes('model_providers.stav.base_url="https://gw.test/v1"'));
  assert.ok(!run.args.join(' ').includes('SECRET'));
  assert.equal((run.options.env as Record<string, string>).STAV_API_KEY, 'sk_stav_live_SECRET');
  const made = t.calls.find((c) => c.method === 'POST');
  assert.deepEqual((made?.body as { scopes: string[] }).scopes, ['inference:chat']);
});

test('Windows is refused for now', async () => {
  const t = deps(standardRoutes(), { platform: 'win32' });
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'unsupported_platform');
});

test('an app that is not installed says how to install it', async () => {
  const t = deps(standardRoutes(), { which: () => null });
  await assert.rejects(launch(LAUNCH, t.d), /npm install -g @anthropic-ai\/claude-code/);
});

test('a saved key belongs to one person: another person signed in on the same account gets their own', async () => {
  const t = deps(standardRoutes({
    'GET portal.test/api/auth/me': () => ({ body: { email: 'bob@acme.test', team_role: 'ADMIN' } }),
  }));
  await t.store.set('key:t1:claude-code:ada@acme.test', JSON.stringify({ id: 'k0', secret: 'sk_stav_live_SAVED' }));
  await launch(LAUNCH, t.d);
  const made = t.calls.find((c) => c.method === 'POST');
  assert.equal((made?.body as { name: string }).name, 'Claude Code (bob@acme.test)');
  assert.notEqual((t.spawned[0].options.env as Record<string, string>).ANTHROPIC_AUTH_TOKEN, 'sk_stav_live_SAVED');
});

test('--workspace is for this run only; a picked workspace is remembered', async () => {
  const routes = standardRoutes({
    'GET portal.test/api/settings/me/teams': () => ({ body: [{ id: 't1', name: 'Acme', slug: 'acme', role: 'ADMIN' }, { id: 't2', name: 'Beta', slug: 'beta', role: 'ADMIN' }] }),
  });
  const once = deps(routes);
  await launch({ ...LAUNCH, workspace: 'acme' }, once.d);
  assert.deepEqual(once.saved, {});
  const picked = deps(routes, { prompter: prompter(['1', 'y']) });
  await launch(LAUNCH, picked.d);
  assert.equal(picked.saved.workspace, 't1');
});

test('a personal key that comes back with no scopes is said to have full access', async () => {
  const t = deps(standardRoutes({
    'GET portal.test/api/auth/me': () => ({ body: { email: 'm@acme.test', team_role: 'MEMBER' } }),
    'POST portal.test/api/user-keys/': () => ({ body: { id: 'u1', full_key: 'sk_stav_user_live_X', name: 'n', scopes: null } }),
  }));
  await launch(LAUNCH, t.d);
  assert.ok(t.logs.some((l) => /full access/.test(l)));
});

test('the plan says where the key is kept', async () => {
  const t = deps(standardRoutes());
  await launch(LAUNCH, t.d);
  assert.ok(t.logs.some((l) => /file only you can read/.test(l)), 'MemoryStore is not a keychain');
});

test('a personal key is said, before the question, to maybe have full access', async () => {
  const t = deps(standardRoutes({
    'GET portal.test/api/auth/me': () => ({ body: { email: 'm@acme.test', team_role: 'MEMBER' } }),
  }), { prompter: prompter(['n']) });
  await launch(LAUNCH, t.d);
  assert.ok(t.logs.some((l) => /full access to your workspace/.test(l)));
  assert.ok(!t.calls.some((c) => c.method === 'POST'), 'said before anything is made');
});
