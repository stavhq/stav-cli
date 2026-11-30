import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { test } from 'node:test';

import { DSH_MAX_TOKENS, DSH_PATCH_FILE } from './adapters/index.js';

import { launch } from './launch.js';
import { deps, prompter, standardRoutes } from './testing/fakes.js';
import { StavError } from './errors.js';

const LAUNCH = { app: 'claude', appArgs: [] as string[] };

test('AC-12: an ADMIN gets a scoped personal key named for the app first, then the app starts', async () => {
  const t = deps(standardRoutes({
    'POST portal.test/api/user-keys/': (c) => ({ body: { id: 'u1', full_key: 'sk_stav_live_SECRET', name: (c.body as { name: string }).name, scopes: ['inference:messages'] } }),
  }));
  assert.equal(await launch(LAUNCH, t.d), 0);

  const posts = t.calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 1, 'one key, no workspace key as well');
  const made = posts[0];
  assert.equal(made?.path, 'portal.test/api/user-keys/');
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
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1048576', 'the largest window any endpoint of this workspace states');
  const windowCall = t.calls.find((c) => c.path === 'gw.test/v1/models/zai-org/glm-5-2/endpoints');
  assert.equal(windowCall?.headers.Authorization, 'Bearer sk_stav_live_SECRET', 'read with the new key, so the workspace policy applies');
  assert.ok(t.logs.some((l) => /1048576 tokens of context, but at 96000 on one endpoint/.test(l)), 'the person is told the windows differ');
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
  assert.ok(t.calls.some((c) => c.method === 'POST' && c.path === 'portal.test/api/user-keys/'));
});

for (const code of ['user_keys_not_enabled', 'self_service_disabled', 'approval_required', 'max_user_keys_reached', 'max_user_key_seats_reached']) {
  test(`an ADMIN whose workspace refuses a personal key (${code}) gets a workspace key instead, and says so`, async () => {
    const t = deps(standardRoutes({
      'POST portal.test/api/user-keys/': () => ({ status: 403, body: { detail: { error: { code, message: 'no', type: 'permission_error' } } } }),
    }));
    assert.equal(await launch(LAUNCH, t.d), 0);
    const posts = t.calls.filter((c) => c.method === 'POST').map((c) => c.path);
    assert.deepEqual(posts, ['portal.test/api/user-keys/', 'portal.test/api/api-keys/']);
    assert.ok(t.logs.some((l) => /workspace key is made instead/.test(l) && !l.includes(code)), 'a plain reason, not the code');
    assert.equal(JSON.parse((await t.store.get('key:t1:claude-code:ada@acme.test'))!).secret, 'sk_stav_live_SECRET');
    assert.equal(t.spawned.length, 1);
  });
}

test('an ADMIN refused for another reason gets no workspace key: the refusal stands and nothing runs', async () => {
  const t = deps(standardRoutes({
    'POST portal.test/api/user-keys/': () => ({ status: 422, body: { detail: { error: { code: 'invalid_scopes', message: 'bad', type: 'invalid_request_error' } } } }),
  }));
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'invalid_scopes');
  assert.ok(!t.calls.some((c) => c.path === 'portal.test/api/api-keys/'));
  assert.equal(t.spawned.length, 0);
});

test('an ADMIN whose fallback workspace key is refused too gets that refusal explained, and nothing runs', async () => {
  const t = deps(standardRoutes({
    'POST portal.test/api/user-keys/': () => ({ status: 403, body: { detail: { error: { code: 'self_service_disabled', message: 'no', type: 'permission_error' } } } }),
    'POST portal.test/api/api-keys/': () => ({ status: 403, body: { detail: { error: { code: 'ip_allowlist_required', message: 'no', type: 'permission_error' } } } }),
  }));
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'ip_allowlist_required' && /STAV_API_KEY/.test(e.message));
  assert.equal(t.spawned.length, 0);
  assert.equal(await t.store.get('key:t1:claude-code:ada@acme.test'), null);
});

test('a MEMBER refused by policy gets no workspace key', async () => {
  const t = deps(standardRoutes({
    'GET portal.test/api/auth/me': () => ({ body: { email: 'm@acme.test', team_role: 'MEMBER' } }),
    'POST portal.test/api/user-keys/': () => ({ status: 403, body: { detail: { error: { code: 'self_service_disabled', message: 'no', type: 'permission_error' } } } }),
  }));
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'self_service_disabled');
  assert.ok(!t.calls.some((c) => c.path === 'portal.test/api/api-keys/'));
});

test('the plan for an ADMIN names the workspace key as the fallback; a MEMBER is told nothing of it', async () => {
  const a = deps(standardRoutes());
  await launch(LAUNCH, a.d);
  assert.ok(a.logs.some((l) => /does not allow personal keys, make a workspace API key/.test(l)));
  const m = deps(standardRoutes({
    'GET portal.test/api/auth/me': () => ({ body: { email: 'm@acme.test', team_role: 'MEMBER' } }),
  }));
  await launch(LAUNCH, m.d);
  assert.ok(!m.logs.some((l) => /workspace API key/.test(l)));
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
  assert.equal((run.options.env as Record<string, string>).STAV_API_KEY, 'sk_stav_user_live_SECRET');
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

test('Claude Code: an unknown window leaves Claude Code its own guess, says so, and still starts', async () => {
  const t = deps(standardRoutes({
    'GET gw.test/v1/models/zai-org/glm-5-2/endpoints': () => ({ status: 404, body: {} }),
    'GET gw.test/v1/models/zai-org/glm-5-2': () => ({ status: 404, body: {} }),
  }));
  assert.equal(await launch(LAUNCH, t.d), 0);
  assert.equal((t.spawned[0].options.env as Record<string, string>).CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  assert.ok(t.logs.some((l) => /does not know the context window/.test(l)));
});

test('Claude Code: a gateway that cannot be reached for the window does not stop the launch', async () => {
  const t = deps(standardRoutes({ 'GET gw.test/v1/models/zai-org/glm-5-2/endpoints': () => ({ status: 500, body: { detail: 'boom' } }) }));
  assert.equal(await launch(LAUNCH, t.d), 0);
  assert.ok(t.logs.some((l) => /Could not read the context window/.test(l)));
});

test('Claude Code: a Claude model keeps its own window and no window is read', async () => {
  const t = deps(standardRoutes());
  await launch({ ...LAUNCH, model: 'anthropic/claude-sonnet-4-6' }, t.d);
  assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
  assert.equal((t.spawned[0].options.env as Record<string, string>).CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
});

test('Codex reads no window', async () => {
  const t = deps(standardRoutes());
  await launch({ app: 'codex', model: 'zai-org/glm-5-2', appArgs: [] }, t.d);
  assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
});

test('the plan names the window before the question', async () => {
  const t = deps(standardRoutes());
  await launch(LAUNCH, t.d);
  assert.ok(t.logs.some((l) => /CLAUDE_CODE_MAX_CONTEXT_TOKENS=<the model's largest context window/.test(l)));
});

test("Claude Code: no endpoint states a window, so the model's own figure is used", async () => {
  const t = deps(standardRoutes({
    'GET gw.test/v1/models/zai-org/glm-5-2/endpoints': () => ({ body: { data: { endpoints: [{ context_length: null }] } } }),
    'GET gw.test/v1/models/zai-org/glm-5-2': () => ({ body: { context_length: 202752 } }),
  }));
  await launch(LAUNCH, t.d);
  assert.equal((t.spawned[0].options.env as Record<string, string>).CLAUDE_CODE_MAX_CONTEXT_TOKENS, '202752');
});

test("Claude Code: a window from the person's own shell is removed when Stav knows none", async () => {
  const t = deps(standardRoutes({
    'GET gw.test/v1/models/zai-org/glm-5-2/endpoints': () => ({ status: 404, body: {} }),
    'GET gw.test/v1/models/zai-org/glm-5-2': () => ({ status: 404, body: {} }),
  }));
  t.d.env = { ...t.d.env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '2000000' };
  await launch(LAUNCH, t.d);
  assert.equal((t.spawned[0].options.env as Record<string, string>).CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
});

test('Claude Code: a non-Anthropic slug with claude- in it still gets its window', async () => {
  const t = deps(standardRoutes({
    'GET gw.test/v1/models/some-lab/claude-distill/endpoints': () => ({ body: { data: { endpoints: [{ context_length: 131072 }] } } }),
  }));
  await launch({ ...LAUNCH, model: 'some-lab/claude-distill' }, t.d);
  assert.equal((t.spawned[0].options.env as Record<string, string>).CLAUDE_CODE_MAX_CONTEXT_TOKENS, '131072');
});

for (const model of ['auto', '@acme/coding']) {
  test(`Claude Code: no window is read for ${model}, a Router picks the model`, async () => {
    const t = deps(standardRoutes());
    await launch({ ...LAUNCH, model }, t.d);
    assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
    assert.ok(!t.logs.some((l) => /CLAUDE_CODE_MAX_CONTEXT_TOKENS/.test(l)), 'the plan promises no window');
    const u = deps(standardRoutes());
    u.d.env = { ...u.d.env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '2000000' };
    await launch({ ...LAUNCH, model }, u.d);
    assert.equal((u.spawned[0].options.env as Record<string, string>).CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined, 'a shell window never reaches a Stav launch');
  });
}

// DeepSeek Harness: the provider comes from the shipped overlay, every value from STAV_DSH_*.
const DSH_APP = (recipe: Record<string, unknown>) => ({
  'GET gw.test/v1/public/apps/deepseek-harness': () => ({ body: { slug: 'deepseek-harness', name: 'DeepSeek Harness', cli_available: true, launch_recipe: { v: 1, adapter: 'deepseek-harness', min_cli: '0.1.0', ...recipe } } }),
});

test('DeepSeek Harness: the headless command with the shipped overlay, the key only in STAV_DSH_API_KEY', async () => {
  const t = deps(standardRoutes(DSH_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'dsh', appArgs: ['run the tests'] }, t.d);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/dsh');
  assert.deepEqual(run.args, ['--profile', 'headless', '--patch', DSH_PATCH_FILE, 'run the tests']);
  assert.ok(!run.args.join(' ').includes('SECRET'), 'the key is never in the arguments');
  const env = run.options.env as Record<string, string>;
  assert.equal(env.STAV_DSH_API_KEY, 'sk_stav_user_live_SECRET');
  assert.equal(env.STAV_DSH_BASE_URL, 'https://gw.test/v1');
  assert.equal(env.STAV_DSH_MODEL, 'zai-org/glm-5-2');
  assert.equal(env.STAV_DSH_CONTEXT_WINDOW, '1048576', 'the largest window any endpoint of this workspace states');
  assert.equal(env.STAV_DSH_MAX_TOKENS, String(DSH_MAX_TOKENS));
  assert.equal(env.DSH_TELEMETRY_MODE, 'DISABLED');
  const made = t.calls.find((c) => c.method === 'POST');
  assert.deepEqual(made?.body, {
    name: 'DeepSeek Harness (ada@acme.test)', scopes: ['inference:chat'], client_app: 'deepseek-harness', environment: 'PRODUCTION',
  });
  assert.ok(!t.logs.join('\n').includes('SECRET'), 'the key is never printed');
});

test('DeepSeek Harness: the overlay is shipped, reads every value from the environment, and holds no key', async () => {
  const text = await fs.readFile(DSH_PATCH_FILE, 'utf8');
  for (const v of ['STAV_DSH_BASE_URL', 'STAV_DSH_MODEL', 'STAV_DSH_CONTEXT_WINDOW', 'STAV_DSH_MAX_TOKENS']) {
    assert.match(text, new RegExp(`!!js [^\\n]*process\\.env\\.${v}\\b`), `${v} comes from the environment`);
  }
  assert.match(text, /apiKeyEnv: STAV_DSH_API_KEY/);
  assert.match(text, /provider: stav-cli/, 'Stav is the default provider');
  assert.doesNotMatch(text, /sk_stav|https?:\/\//, 'no key and no host is written in it');
});

test('DeepSeek Harness: with no model it runs on auto, never on dsh\'s own DeepSeek default', async () => {
  const t = deps(standardRoutes(DSH_APP({})));
  await launch({ app: 'deepseek-harness', appArgs: [] }, t.d);
  const env = t.spawned[0].options.env as Record<string, string>;
  assert.equal(env.STAV_DSH_MODEL, 'auto');
  assert.equal(env.STAV_DSH_CONTEXT_WINDOW, '1000000', "dsh's own guess");
  assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
});

for (const model of ['auto', '@acme/coding']) {
  test(`DeepSeek Harness: no window is read for ${model}, a Router picks the model`, async () => {
    const t = deps(standardRoutes(DSH_APP({})));
    await launch({ app: 'deepseek-harness', model, appArgs: [] }, t.d);
    assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
    const env = t.spawned[0].options.env as Record<string, string>;
    assert.equal(env.STAV_DSH_MODEL, model);
    assert.equal(env.STAV_DSH_CONTEXT_WINDOW, '1000000');
  });
}

test('DeepSeek Harness: when Stav knows no window, dsh keeps its own guess and the person is told', async () => {
  const t = deps(standardRoutes({
    ...DSH_APP({ default_model: 'zai-org/glm-5-2' }),
    'GET gw.test/v1/models/zai-org/glm-5-2/endpoints': () => ({ status: 404, body: {} }),
    'GET gw.test/v1/models/zai-org/glm-5-2': () => ({ status: 404, body: {} }),
  }));
  await launch({ app: 'deepseek-harness', appArgs: [] }, t.d);
  assert.equal((t.spawned[0].options.env as Record<string, string>).STAV_DSH_CONTEXT_WINDOW, '1000000');
  assert.ok(t.logs.some((l) => /DeepSeek Harness uses its own guess/.test(l)));
});

test('DeepSeek Harness: the plan says it is the one-shot command and how to give the task', async () => {
  const t = deps(standardRoutes(DSH_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'deepseek-harness', appArgs: [] }, t.d);
  assert.ok(t.logs.some((l) => /dsh --profile headless/.test(l)));
  assert.ok(t.logs.some((l) => /the model's largest context window in your workspace, read from Stav/.test(l)), 'the preview names the window before it is read');
  assert.ok(t.logs.some((l) => /stav launch deepseek-harness -- "run the tests"/.test(l)));
  assert.ok(t.logs.some((l) => /DSH_TELEMETRY_MODE=DISABLED/.test(l)));
  assert.ok(t.logs.some((l) => /runs the commands the model writes without asking/.test(l)), 'the person is warned before they agree');
});

test('DeepSeek Harness: not installed says how to install it', async () => {
  const t = deps(standardRoutes(DSH_APP({})), { which: () => null });
  await assert.rejects(launch({ app: 'dsh', appArgs: [] }, t.d), /npm install -g @deepseek-ai\/dsh/);
});
