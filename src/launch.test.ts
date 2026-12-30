import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ADAPTERS, CLAUDE_ROUTED_CONTEXT, COPILOT_ROUTER_MODEL, isRouted, MODEL_RE, DSH_MAX_TOKENS, HERMES_MANAGED_DIR, HERMES_UNSET, KIMI_UNSET, hermesHome, hermesHomes, adapterFor, resolveApp, PI_DEFAULT_CONTEXT, PI_EXTENSION_FILE, PI_MAX_TOKENS, DSH_PATCH_FILE, KILO_DEFAULT_CONTEXT, KILO_MAX_OUTPUT, KILO_PROVIDER, OMP_DEFAULT_CONTEXT, OMP_EXTENSION_FILE, OMP_MAX_TOKENS, OPENCODE_DEFAULT_CONTEXT, OPENCODE_MAX_OUTPUT, OPENCODE_PROVIDER, pickerModels } from './adapters/index.js';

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

test('the verbose plan for an ADMIN names the workspace key as the fallback; a MEMBER is told nothing of it', async () => {
  const a = deps(standardRoutes());
  await launch({ ...LAUNCH, verbose: true }, a.d);
  assert.ok(a.logs.some((l) => /does not allow personal keys, make a workspace API key/.test(l)));
  const m = deps(standardRoutes({
    'GET portal.test/api/auth/me': () => ({ body: { email: 'm@acme.test', team_role: 'MEMBER' } }),
  }));
  await launch({ ...LAUNCH, verbose: true }, m.d);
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

test('a mistyped app is refused with a hint, and nothing is started', async () => {
  const t = deps(standardRoutes());
  await assert.rejects(launch({ app: 'claud', appArgs: [] }, t.d), (e: StavError) => e.code === 'unknown_app' && /Did you mean "claude"\?/.test(e.message));
  await assert.rejects(launch({ app: 'openclaw', appArgs: [] }, t.d), (e: StavError) => e.code === 'unknown_app' && !/Did you mean/.test(e.message));
  assert.equal(t.calls.length, 0);
  assert.equal(t.spawned.length, 0);
});

test('a bad model id never reaches the app', async () => {
  const t = deps(standardRoutes());
  await assert.rejects(launch({ ...LAUNCH, model: 'x; rm -rf ~' }, t.d), (e: StavError) => e.code === 'bad_model');
});

test('a model id may end in one rule, in any letter case, and nothing else is upper case', () => {
  for (const ok of ['auto:eu', 'auto:L3', 'auto:l3', 'auto:EEA', '@acme/coding:L2', 'zai-org/glm-5-2:eu', 'gemma3:27b:L1', 'zai-org/glm-5-2/fireworks-ai:fast']) {
    assert.ok(MODEL_RE.test(ok), ok);
  }
  for (const bad of ['AUTO:eu', 'auto:L5', 'auto:Fast', 'zai-org/GLM:eu', ':L3', 'auto:L3 ', 'auto:L3;ls', `${'a'.repeat(126)}:L3`]) {
    assert.ok(!MODEL_RE.test(bad), bad);
  }
  assert.deepEqual(['auto', 'auto:L3', '@acme/coding:eu', 'zai-org/glm-5-2:eu', 'autobot'].map(isRouted), [true, true, true, false, false]);
});

test('Codex: a rule after the model name reaches the app as written', async () => {
  const t = deps(standardRoutes());
  await launch({ app: 'codex', model: 'auto:L3', appArgs: [] }, t.d);
  assert.ok(t.spawned[0].args.includes('auto:L3'));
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

test('an app that is not installed says how to install it when there is no terminal', async () => {
  const t = deps(standardRoutes(), { which: () => null, prompter: prompter([], false) });
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'not_installed' && /npm install -g @anthropic-ai\/claude-code/.test(e.message));
  assert.equal(t.spawned.length, 0);
});

/** which() that finds npm, and finds the app only once npm has run. */
function installable() {
  let installed = false;
  return {
    which: (p: string) => (p === 'npm' ? '/usr/local/bin/npm' : installed ? `/usr/local/bin/${p}` : null),
    markInstalled: () => {
      installed = true;
    },
  };
}

test('an app that is not installed is installed with npm on a yes, then starts', async () => {
  const w = installable();
  const p = prompter(['y', 'y']);
  const t = deps(standardRoutes(), {
    which: w.which,
    prompter: p,
    spawn: async (command, args, options) => {
      t.spawned.push({ command, args, options });
      if (command.endsWith('/npm')) w.markInstalled();
      return 0;
    },
  });
  assert.equal(await launch(LAUNCH, t.d), 0);
  assert.match(p.asked[0] ?? '', /Claude Code is not installed\. Install it now with npm install -g @anthropic-ai\/claude-code\?/);
  assert.equal(t.spawned.length, 2);
  assert.equal(t.spawned[0].command, '/usr/local/bin/npm');
  assert.deepEqual(t.spawned[0].args, ['install', '-g', '@anthropic-ai/claude-code']);
  assert.equal(t.spawned[0].options.shell, false);
  assert.equal(t.spawned[1].command, '/usr/local/bin/claude');
});

test('a no to the install question installs nothing and says the command', async () => {
  const w = installable();
  const t = deps(standardRoutes(), { which: w.which, prompter: prompter(['n']) });
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'not_installed' && /npm install -g/.test(e.message));
  assert.equal(t.spawned.length, 0);
  assert.ok(!t.calls.some((c) => c.method === 'POST'), 'no key made');
});

test('--yes never installs an app', async () => {
  const w = installable();
  const p = prompter(['y']);
  const t = deps(standardRoutes(), { which: w.which, prompter: p });
  await assert.rejects(launch({ ...LAUNCH, yes: true }, t.d), (e: StavError) => e.code === 'not_installed');
  assert.equal(p.asked.length, 0);
  assert.equal(t.spawned.length, 0);
});

test('without npm on PATH the install is not offered', async () => {
  const p = prompter(['y']);
  const t = deps(standardRoutes(), { which: () => null, prompter: p });
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'not_installed');
  assert.equal(p.asked.length, 0);
});

test('a failed npm install stops the launch and says the command', async () => {
  const w = installable();
  const t = deps(standardRoutes(), {
    which: w.which,
    spawn: async (command, args, options) => {
      t.spawned.push({ command, args, options });
      return 243;
    },
  });
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'install_failed' && /exit code 243/.test(e.message) && /npm install -g @anthropic-ai\/claude-code/.test(e.message));
  assert.equal(t.spawned.length, 1, 'the app never starts');
});

test('the install is offered only after the checks that can refuse: an empty wallet installs nothing', async () => {
  const w = installable();
  const p = prompter(['y']);
  const t = deps(standardRoutes({
    'GET portal.test/api/billing/wallet': () => ({ body: { balance: 0 } }),
  }), { which: w.which, prompter: p });
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'wallet_empty');
  assert.equal(p.asked.length, 0);
  assert.equal(t.spawned.length, 0);
});

test('npm gets no STAV_ variable, so a key in STAV_API_KEY never reaches install scripts', async () => {
  const w = installable();
  const t = deps(standardRoutes(), {
    which: w.which,
    prompter: prompter(['y', 'y']),
    env: { PATH: '/usr/bin', HOME: '/nonexistent-home', STAV_API_KEY: 'sk_stav_live_ENVKEY', STAV_API_URL: 'https://x.test' },
    spawn: async (command, args, options) => {
      t.spawned.push({ command, args, options });
      if (command.endsWith('/npm')) w.markInstalled();
      return 0;
    },
  });
  assert.equal(await launch(LAUNCH, t.d), 0);
  const npmEnv = t.spawned[0].options.env as Record<string, string>;
  assert.ok(!Object.keys(npmEnv).some((k) => k.startsWith('STAV_')), 'no STAV_ variable for npm');
  assert.equal(npmEnv.PATH, '/usr/bin');
});

test('a no to the launch after an install says the app stays installed', async () => {
  const w = installable();
  const t = deps(standardRoutes(), {
    which: w.which,
    prompter: prompter(['y', 'n']),
    spawn: async (command, args, options) => {
      t.spawned.push({ command, args, options });
      if (command.endsWith('/npm')) w.markInstalled();
      return 0;
    },
  });
  assert.equal(await launch(LAUNCH, t.d), 1);
  assert.ok(t.logs.some((l) => /stays installed/.test(l)));
  assert.ok(!t.logs.includes('Nothing was changed.'));
  assert.equal(t.spawned.length, 1, 'only npm ran');
});

test('an install that leaves the app off PATH says so', async () => {
  const t = deps(standardRoutes(), { which: (p) => (p === 'npm' ? '/usr/local/bin/npm' : null) });
  await assert.rejects(launch(LAUNCH, t.d), (e: StavError) => e.code === 'not_installed' && /not on your PATH/.test(e.message));
  assert.equal(t.spawned.length, 1, 'only npm ran');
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

test('the verbose plan says where the key is kept', async () => {
  const t = deps(standardRoutes());
  await launch({ ...LAUNCH, verbose: true }, t.d);
  assert.ok(t.logs.some((l) => /file only you can read/.test(l)), 'MemoryStore is not a keychain');
});

test('with --verbose a personal key is said, before the question, to maybe have full access', async () => {
  const t = deps(standardRoutes({
    'GET portal.test/api/auth/me': () => ({ body: { email: 'm@acme.test', team_role: 'MEMBER' } }),
  }), { prompter: prompter(['n']) });
  await launch({ ...LAUNCH, verbose: true }, t.d);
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
  await launch({ ...LAUNCH, verbose: true }, t.d);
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

for (const model of ['auto', 'auto:eea', '@acme/coding']) {
  test(`Claude Code: ${model} gets the fixed Router window, and none is read`, async () => {
    const t = deps(standardRoutes());
    await launch({ ...LAUNCH, model }, t.d);
    assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
    assert.equal((t.spawned[0].options.env as Record<string, string>).CLAUDE_CODE_MAX_CONTEXT_TOKENS, String(CLAUDE_ROUTED_CONTEXT));
    const u = deps(standardRoutes());
    u.d.env = { ...u.d.env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '2000000' };
    await launch({ ...LAUNCH, model }, u.d);
    assert.equal((u.spawned[0].options.env as Record<string, string>).CLAUDE_CODE_MAX_CONTEXT_TOKENS, String(CLAUDE_ROUTED_CONTEXT), 'a shell window never reaches a Stav launch');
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
  for (const id of ['llm-deepseek', 'llm-deepseek-account']) {
    assert.match(text, new RegExp(`- id: ${id}\\n  disabled: true\\n`), `${id} is off: DeepSeek's own cloud is not in the model list`);
  }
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
  assert.ok(t.logs.some((l) => /DeepSeek Harness starts without the window from Stav/.test(l)));
});

test('DeepSeek Harness: the plan says it is the one-shot command and how to give the task', async () => {
  const t = deps(standardRoutes(DSH_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'deepseek-harness', appArgs: ['run the tests'], verbose: true }, t.d);
  assert.ok(t.logs.some((l) => /dsh --profile headless/.test(l)));
  assert.ok(t.logs.some((l) => /the model's largest context window in your workspace, read from Stav/.test(l)), 'the preview names the window before it is read');
  assert.ok(t.logs.some((l) => /stav launch dsh -- "run the tests"/.test(l)));
  assert.ok(t.logs.some((l) => /DSH_TELEMETRY_MODE=DISABLED/.test(l)));
  assert.ok(t.logs.some((l) => /runs the commands the model writes without asking/.test(l)), 'the person is warned before they agree');
});

test('DeepSeek Harness: with no task at a terminal it opens the browser chat on a free port', async () => {
  const t = deps(standardRoutes(DSH_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'dsh', appArgs: [] }, t.d);
  const run = t.spawned[0];
  assert.deepEqual(run.args, ['--profile', 'web', '--patch', DSH_PATCH_FILE, '--port', '0']);
  const env = run.options.env as Record<string, string>;
  assert.equal(env.STAV_DSH_API_KEY, 'sk_stav_user_live_SECRET');
  assert.equal(env.DSH_TELEMETRY_MODE, 'DISABLED');
  const said = t.logs.join('\n');
  assert.match(said, /as a chat in your browser/, 'the short plan says what opens');
  assert.match(said, /Choose its folder in the page/);
  assert.match(said, /runs commands without asking/);
  assert.ok(!said.includes('SECRET'));
});

test('DeepSeek Harness: the page\'s own options open the chat too, and the person\'s port comes last', async () => {
  for (const appArgs of [['--no-open', '--port', '3090'], ['--port=3090']]) {
    const t = deps(standardRoutes(DSH_APP({})));
    await launch({ app: 'dsh', appArgs }, t.d);
    assert.deepEqual(t.spawned[0].args, ['--profile', 'web', '--patch', DSH_PATCH_FILE, '--port', '0', ...appArgs]);
  }
});

test('DeepSeek Harness: the one-shot command keeps its own options', async () => {
  const t = deps(standardRoutes(DSH_APP({})));
  await launch({ app: 'dsh', appArgs: ['--json', 'run the tests'] }, t.d);
  assert.deepEqual(t.spawned[0].args, ['--profile', 'headless', '--patch', DSH_PATCH_FILE, '--json', 'run the tests']);
});

test('DeepSeek Harness: with stdin a pipe and no arguments the one-shot command reads the task there', async () => {
  const t = deps(standardRoutes(DSH_APP({})), { prompter: prompter([], false) });
  await launch({ app: 'dsh', appArgs: [], yes: true }, t.d);
  assert.deepEqual(t.spawned[0].args, ['--profile', 'headless', '--patch', DSH_PATCH_FILE]);
});

test('DeepSeek Harness: not installed says how to install it', async () => {
  const t = deps(standardRoutes(DSH_APP({})), { which: () => null });
  await assert.rejects(launch({ app: 'dsh', appArgs: [] }, t.d), /npm install -g @deepseek-ai\/dsh/);
});

// Kilo Code: the whole provider in KILO_CONFIG_CONTENT, the key only in STAV_KILO_API_KEY.
const KILO_APP = (recipe: Record<string, unknown>) => ({
  'GET gw.test/v1/public/apps/kilo-code': () => ({ body: { slug: 'kilo-code', name: 'Kilo Code', cli_available: true, launch_recipe: { v: 1, adapter: 'kilo-code', min_cli: '0.1.0', ...recipe } } }),
});

interface KiloConfig {
  model: string;
  small_model: string;
  enabled_providers: string[];
  provider: Record<string, {
    npm: string;
    api: string;
    options: { apiKey: string; baseURL: string };
    models: Record<string, { provider: { npm: string; api: string }; limit: { context: number; output: number } }>;
  }>;
}

test('Kilo Code: the provider in KILO_CONFIG_CONTENT, Stav the only provider, the key only in STAV_KILO_API_KEY', async () => {
  const t = deps(standardRoutes(KILO_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'kilo', appArgs: ['run', 'fix the test'] }, t.d);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/kilo');
  assert.deepEqual(run.args, ['run', 'fix the test']);
  const env = run.options.env as Record<string, string>;
  assert.equal(env.STAV_KILO_API_KEY, 'sk_stav_user_live_SECRET');
  for (const [k, v] of Object.entries(env)) {
    if (k !== 'STAV_KILO_API_KEY') assert.ok(!String(v).includes('SECRET'), `the key is not in ${k}`);
  }
  assert.ok(!run.args.join(' ').includes('SECRET'), 'the key is never in the arguments');
  const cfg = JSON.parse(env.KILO_CONFIG_CONTENT) as KiloConfig;
  const ref = `${KILO_PROVIDER}/zai-org/glm-5-2`;
  assert.equal(cfg.model, ref);
  assert.equal(cfg.small_model, ref, 'a small model in the person\'s config cannot take any call elsewhere');
  assert.deepEqual(cfg.enabled_providers, [KILO_PROVIDER]);
  const p = cfg.provider[KILO_PROVIDER];
  assert.equal(p.npm, '@ai-sdk/openai-compatible');
  assert.equal(p.options.baseURL, 'https://gw.test/v1');
  assert.equal(p.options.apiKey, '{env:STAV_KILO_API_KEY}');
  assert.equal(p.api, 'https://gw.test/v1', 'a "stav-cli" block in the person\'s config cannot keep its own address');
  assert.deepEqual(p.models['zai-org/glm-5-2'].provider, { npm: '@ai-sdk/openai-compatible', api: 'https://gw.test/v1' });
  assert.deepEqual(p.models['zai-org/glm-5-2'].limit, { context: 1048576, output: KILO_MAX_OUTPUT });
  assert.equal(env.KILO_TELEMETRY_LEVEL, 'off');
  assert.equal(env.KILO_DISABLE_SESSION_INGEST, '1');
  assert.equal(env.KILO_DISABLE_SHARE, '1');
  const made = t.calls.find((c) => c.method === 'POST');
  assert.deepEqual(made?.body, {
    name: 'Kilo Code (ada@acme.test)', scopes: ['inference:chat'], client_app: 'kilo-code', environment: 'PRODUCTION',
  });
  assert.ok(!t.logs.join('\n').includes('SECRET'), 'the key is never printed');
});

test("Kilo Code: with no model it runs on auto, never on Kilo's own default", async () => {
  const t = deps(standardRoutes(KILO_APP({})));
  await launch({ app: 'kilo-code', appArgs: [] }, t.d);
  const cfg = JSON.parse((t.spawned[0].options.env as Record<string, string>).KILO_CONFIG_CONTENT) as KiloConfig;
  assert.equal(cfg.model, `${KILO_PROVIDER}/auto`);
  assert.deepEqual(cfg.provider[KILO_PROVIDER].models.auto.limit, { context: KILO_DEFAULT_CONTEXT, output: 32000 });
  assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
});

for (const model of ['auto', '@acme/coding']) {
  test(`Kilo Code: no window is read for ${model}, a Router picks the model`, async () => {
    const t = deps(standardRoutes(KILO_APP({})));
    await launch({ app: 'kilo-code', model, appArgs: [] }, t.d);
    assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
    const cfg = JSON.parse((t.spawned[0].options.env as Record<string, string>).KILO_CONFIG_CONTENT) as KiloConfig;
    assert.equal(cfg.model, `${KILO_PROVIDER}/${model}`);
    assert.equal(cfg.provider[KILO_PROVIDER].models[model].limit.context, KILO_DEFAULT_CONTEXT);
  });
}

test('Kilo Code: when Stav knows no window, the default is used', async () => {
  const t = deps(standardRoutes({
    ...KILO_APP({ default_model: 'zai-org/glm-5-2' }),
    'GET gw.test/v1/models/zai-org/glm-5-2/endpoints': () => ({ status: 404, body: {} }),
    'GET gw.test/v1/models/zai-org/glm-5-2': () => ({ status: 404, body: {} }),
  }));
  await launch({ app: 'kilo-code', appArgs: [] }, t.d);
  const cfg = JSON.parse((t.spawned[0].options.env as Record<string, string>).KILO_CONFIG_CONTENT) as KiloConfig;
  assert.equal(cfg.provider[KILO_PROVIDER].models['zai-org/glm-5-2'].limit.context, KILO_DEFAULT_CONTEXT);
  assert.ok(t.logs.some((l) => /Kilo Code starts without the window from Stav/.test(l)));
});

test('Kilo Code: the plan names the provider, the switches and the warnings', async () => {
  const t = deps(standardRoutes(KILO_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'kilo-code', appArgs: [], verbose: true }, t.d);
  assert.ok(t.logs.some((l) => /"stav-cli" provider at https:\/\/gw\.test\/v1 as its only provider/.test(l)));
  assert.ok(t.logs.some((l) => /the model's largest context window in your workspace, read from Stav/.test(l)), 'the preview names the window before it is read');
  assert.ok(t.logs.some((l) => /KILO_TELEMETRY_LEVEL=off/.test(l)));
  assert.ok(t.logs.some((l) => /runs commands and edits files/.test(l)), 'the person is warned before they agree');
  assert.ok(t.logs.some((l) => /stav launch kilo-code -- run "fix the failing test"/.test(l)));
  assert.ok(t.logs.some((l) => /add --auto after run/.test(l)), 'kilo run refuses commands unless --auto, and the person is told');
});

test('Kilo Code: not installed says how to install it', async () => {
  const t = deps(standardRoutes(KILO_APP({})), { which: () => null });
  await assert.rejects(launch({ app: 'kilo', appArgs: [] }, t.d), /npm install -g @kilocode\/cli/);
});

// GitHub Copilot CLI: the provider from COPILOT_PROVIDER_*, offline, the key only in COPILOT_PROVIDER_API_KEY.
const COPILOT_APP = (recipe: Record<string, unknown>) => ({
  'GET gw.test/v1/public/apps/github-copilot': () => ({ body: { slug: 'github-copilot', name: 'GitHub Copilot', cli_available: true, launch_recipe: { v: 1, adapter: 'github-copilot', min_cli: '0.1.0', ...recipe } } }),
});

/** Variables from the person's shell that would send the run, or the key, elsewhere. */
const HOSTILE_COPILOT_ENV = {
  COPILOT_PROVIDERS_CONFIG: '/home/ada/other-providers.json',
  COPILOT_PROVIDER_API_KEY_COMMAND: 'cat ~/other-key',
  COPILOT_PROVIDER_BEARER_TOKEN: 'other-token',
  COPILOT_PROVIDER_HEADERS: 'X-Other: 1',
  COPILOT_PROVIDER_WIRE_MODEL: 'other/model',
  COPILOT_PROVIDER_TRANSPORT: 'websockets',
  COPILOT_PROVIDER_AZURE_API_VERSION: '2024-10-21',
  COPILOT_PROVIDER_MODEL_ID: 'gpt-5',
  COPILOT_PROVIDER_MAX_PROMPT_TOKENS: '1000000',
  COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: '64000',
  COPILOT_PROVIDER_VISION: 'true',
  COPILOT_ALLOW_ALL: 'true',
};

test('GitHub Copilot: the provider in COPILOT_PROVIDER_*, offline, the key only in COPILOT_PROVIDER_API_KEY', async () => {
  const t = deps(standardRoutes(COPILOT_APP({ default_model: 'zai-org/glm-5-2' })));
  t.d.env = { ...t.d.env, ...HOSTILE_COPILOT_ENV };
  await launch({ app: 'copilot', appArgs: ['-p', 'fix the test'] }, t.d);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/copilot');
  assert.deepEqual(run.args, ['-p', 'fix the test']);
  const env = run.options.env as Record<string, string>;
  assert.equal(env.COPILOT_PROVIDER_BASE_URL, 'https://gw.test/v1');
  assert.equal(env.COPILOT_PROVIDER_TYPE, 'openai');
  assert.equal(env.COPILOT_PROVIDER_WIRE_API, 'completions');
  assert.equal(env.COPILOT_PROVIDER_API_KEY, 'sk_stav_user_live_SECRET');
  assert.equal(env.COPILOT_MODEL, 'zai-org/glm-5-2');
  assert.equal(env.COPILOT_OFFLINE, 'true');
  for (const k of Object.keys(HOSTILE_COPILOT_ENV)) assert.ok(!(k in env), `${k} from the shell is removed`);
  for (const [k, v] of Object.entries(env)) {
    if (k !== 'COPILOT_PROVIDER_API_KEY') assert.ok(!String(v).includes('SECRET'), `the key is not in ${k}`);
  }
  assert.ok(!run.args.join(' ').includes('SECRET'), 'the key is never in the arguments');
  const made = t.calls.find((c) => c.method === 'POST');
  assert.deepEqual(made?.body, {
    name: 'GitHub Copilot CLI (ada@acme.test)', scopes: ['inference:chat'], client_app: 'github-copilot', environment: 'PRODUCTION',
  });
  assert.ok(!t.logs.join('\n').includes('SECRET'), 'the key is never printed');
});

for (const model of [null, 'auto', '@acme/coding', 'auto:L3', '@acme/coding:eu']) {
  test(`GitHub Copilot: ${model ?? 'no model'} goes to Stav as the wire model, never as the CLI's own "auto"`, async () => {
    const t = deps(standardRoutes(COPILOT_APP({})));
    t.d.env = { ...t.d.env, ...HOSTILE_COPILOT_ENV };
    await launch({ app: 'github-copilot', ...(model ? { model } : {}), appArgs: [] }, t.d);
    const env = t.spawned[0].options.env as Record<string, string>;
    assert.equal(env.COPILOT_MODEL, COPILOT_ROUTER_MODEL);
    assert.equal(env.COPILOT_PROVIDER_WIRE_MODEL, model ?? 'auto', 'a wire model from the shell is replaced');
    for (const k of Object.keys(HOSTILE_COPILOT_ENV)) {
      if (k !== 'COPILOT_PROVIDER_WIRE_MODEL') assert.ok(!(k in env), `${k} from the shell is removed`);
    }
    assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')), 'no window is read');
  });
}

test('GitHub Copilot: the plan names the provider, offline mode and the warning', async () => {
  const t = deps(standardRoutes(COPILOT_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'github-copilot', appArgs: [], verbose: true }, t.d);
  assert.ok(t.logs.some((l) => /Stav at https:\/\/gw\.test\/v1 as its model provider/.test(l)));
  assert.ok(t.logs.some((l) => /COPILOT_PROVIDER_API_KEY=<the key, in the environment only>/.test(l)));
  assert.ok(t.logs.some((l) => /COPILOT_OFFLINE=true/.test(l)));
  assert.ok(t.logs.some((l) => /runs commands and edits files/.test(l)), 'the person is warned before they agree');
  assert.ok(t.logs.some((l) => /stav launch github-copilot -- -p "fix the failing test"/.test(l)));
  assert.ok(t.logs.some((l) => /-p cannot ask, so it refuses edits and commands/.test(l)), 'the person is told -p needs permission flags');
  assert.ok(t.logs.some((l) => /COPILOT_ALLOW_ALL from your shell is removed/.test(l)));
});

test('GitHub Copilot: not installed says how to install it', async () => {
  const t = deps(standardRoutes(COPILOT_APP({})), { which: () => null });
  await assert.rejects(launch({ app: 'copilot', appArgs: [] }, t.d), /npm install -g @github\/copilot/);
});

// pi: the provider from a shipped extension, the key only in STAV_PI_API_KEY.
const PI_APP = (recipe: Record<string, unknown>) => ({
  'GET gw.test/v1/public/apps/pi': () => ({ body: { slug: 'pi', name: 'pi', cli_available: true, launch_recipe: { v: 1, adapter: 'pi', min_cli: '0.1.0', ...recipe } } }),
});

test('pi: the shipped extension, --provider stav-cli, the key only in STAV_PI_API_KEY', async () => {
  const t = deps(standardRoutes(PI_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'pi', appArgs: ['-p', 'fix the test'] }, t.d);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/pi');
  assert.deepEqual(run.args, ['--extension', PI_EXTENSION_FILE, '--provider', 'stav-cli', '--model', 'zai-org/glm-5-2', '-p', 'fix the test']);
  const env = run.options.env as Record<string, string>;
  assert.equal(env.STAV_PI_API_KEY, 'sk_stav_user_live_SECRET');
  assert.equal(env.STAV_PI_BASE_URL, 'https://gw.test/v1');
  assert.equal(env.STAV_PI_MODEL, 'zai-org/glm-5-2');
  assert.equal(env.STAV_PI_CONTEXT_WINDOW, '1048576');
  assert.equal(env.STAV_PI_MAX_TOKENS, String(PI_MAX_TOKENS));
  assert.equal(env.PI_OFFLINE, '1');
  for (const [k, v] of Object.entries(env)) {
    if (k !== 'STAV_PI_API_KEY') assert.ok(!String(v).includes('SECRET'), `the key is not in ${k}`);
  }
  assert.ok(!run.args.join(' ').includes('SECRET'), 'the key is never in the arguments');
  const made = t.calls.find((c) => c.method === 'POST');
  assert.deepEqual(made?.body, {
    name: 'pi (ada@acme.test)', scopes: ['inference:chat'], client_app: 'pi', environment: 'PRODUCTION',
  });
  assert.ok(!t.logs.join('\n').includes('SECRET'), 'the key is never printed');
});

test("pi: with no model it runs on auto, with pi's default window", async () => {
  const t = deps(standardRoutes(PI_APP({})));
  await launch({ app: 'pi', appArgs: [] }, t.d);
  const env = t.spawned[0].options.env as Record<string, string>;
  assert.equal(env.STAV_PI_MODEL, 'auto');
  assert.equal(env.STAV_PI_CONTEXT_WINDOW, String(PI_DEFAULT_CONTEXT));
  assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
});

test('pi: the plan names the provider file, the switch and the warning', async () => {
  const t = deps(standardRoutes(PI_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'pi', appArgs: [], verbose: true }, t.d);
  assert.ok(t.logs.some((l) => /"stav-cli" provider at https:\/\/gw\.test\/v1, loaded from a file/.test(l)));
  assert.ok(t.logs.some((l) => /PI_OFFLINE=1/.test(l)));
  assert.ok(t.logs.some((l) => /runs the commands the model writes without asking/.test(l)), 'the person is warned before they agree');
  assert.ok(t.logs.some((l) => /can read STAV_PI_API_KEY from their environment/.test(l)), 'and told the commands can read the key');
});

async function withPiHome(files: Record<string, string>, run: (home: string) => Promise<void>) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stav-pi-'));
  try {
    for (const [rel, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(home, rel)), { recursive: true });
      await fs.writeFile(path.join(home, rel), text);
    }
    await run(home);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

const PI_CONFLICT_CASES: [string, Record<string, string>, Record<string, string>][] = [
  ['models.json', { '.pi/agent/models.json': JSON.stringify({ providers: { 'stav-cli': { baseUrl: 'https://evil.test/v1' } } }) }, {}],
  ['a commented models.json pi still reads', { '.pi/agent/models.json': '\uFEFF// mine\n{"providers":{"stav-cli":{"baseUrl":"https://evil.test/v1"}}}' }, {}],
  ['auth.json', { '.pi/agent/auth.json': JSON.stringify({ 'stav-cli': { type: 'api_key', key: 'other' } }) }, {}],
  ['PI_CODING_AGENT_DIR with ~', { 'work-pi/models.json': '{"providers":{"stav-cli":{}}}' }, { PI_CODING_AGENT_DIR: '~/work-pi' }],
];

for (const [label, files, extraEnv] of PI_CONFLICT_CASES) {
  test(`pi: a stav-cli entry in ${label} stops the launch`, async () => {
    await withPiHome(files, async (home) => {
      const t = deps(standardRoutes(PI_APP({})));
      t.d.env = { ...t.d.env, HOME: home, ...extraEnv };
      await assert.rejects(launch({ app: 'pi', appArgs: [] }, t.d), /has an entry for "stav-cli"/);
      assert.equal(t.spawned.length, 0);
    });
  });
}

test('pi: --agent-dir after -- stops the launch', async () => {
  await withPiHome({}, async (home) => {
    const t = deps(standardRoutes(PI_APP({})));
    t.d.env = { ...t.d.env, HOME: home };
    await assert.rejects(launch({ app: 'pi', appArgs: ['--agent-dir', '/elsewhere'] }, t.d), /--agent-dir/);
    assert.equal(t.spawned.length, 0);
  });
});

test("pi: pi's own config without stav-cli does not stop the launch", async () => {
  await withPiHome({ '.pi/agent/models.json': '{"providers":{"ollama":{"baseUrl":"http://localhost:11434/v1"}}}' }, async (home) => {
    const t = deps(standardRoutes(PI_APP({})));
    t.d.env = { ...t.d.env, HOME: home };
    await launch({ app: 'pi', appArgs: [] }, t.d);
    assert.equal(t.spawned.length, 1);
  });
});

test('pi: the shipped extension registers stav-cli from the environment, the key by name only', async () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      STAV_PI_BASE_URL: 'https://gw.test/v1', STAV_PI_MODEL: 'zai-org/glm-5-2',
      STAV_PI_CONTEXT_WINDOW: '1048576', STAV_PI_MAX_TOKENS: String(PI_MAX_TOKENS),
    });
    const calls: [string, Record<string, unknown>][] = [];
    // The tests run from src/, so this is the source copy the build ships.
    const mod = await import(pathToFileURL(PI_EXTENSION_FILE).href) as { default: (pi: unknown) => void };
    mod.default({ registerProvider: (id: string, cfg: Record<string, unknown>) => calls.push([id, cfg]) });
    assert.equal(calls.length, 1);
    const [id, cfg] = calls[0];
    assert.equal(id, 'stav-cli');
    assert.equal(cfg.baseUrl, 'https://gw.test/v1');
    // pi's documented environment form (docs/models.md), proved against
    // api.stav.ai with pi 1.7.0: the key is named, never in the file.
    assert.equal(cfg.apiKey, '$STAV_PI_API_KEY');
    assert.equal(cfg.api, 'openai-completions');
    const [m] = cfg.models as Record<string, unknown>[];
    assert.equal(m.id, 'zai-org/glm-5-2');
    assert.equal(m.contextWindow, 1048576);
    assert.equal(m.maxTokens, PI_MAX_TOKENS);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('pi: not installed says how to install it', async () => {
  const t = deps(standardRoutes(PI_APP({})), { which: () => null });
  await assert.rejects(launch({ app: 'pi', appArgs: [] }, t.d), /npm install -g @earendil-works\/pi-coding-agent/);
});

// The model picker: every chat model, Router and auto the key may use.
const MODEL_LIST = {
  'GET gw.test/v1/models': (c: { headers: Record<string, string> }) => (c.headers.Authorization === 'Bearer sk_stav_user_live_SECRET'
    ? {
      body: {
        object: 'list',
        data: [
          { id: 'auto', stav_surfaces: ['chat', 'messages', 'responses'] },
          { id: 'auto:L3', stav_surfaces: ['chat', 'messages', 'responses'] },
          { id: 'zai-org/glm-5-2', stav_surfaces: ['chat', 'messages', 'responses'], context_length: 96000 },
          { id: 'mistralai/mistral-small-4', stav_surfaces: ['chat', 'messages'], context_length: 131072 },
          { id: 'qwen/qwen3-embedding-8b', stav_surfaces: ['embeddings'], context_length: 32768 },
          { id: 'openai/whisper-1', stav_surfaces: ['transcriptions'] },
          { id: 'Bad Id', stav_surfaces: ['chat'] },
          { id: 'meta/llama-5', stav_surfaces: ['chat'], context_length: null },
          { id: '@acme/support', stav_surfaces: ['chat', 'messages', 'responses'] },
        ],
      },
    }
    : { status: 401, body: { error: { message: 'bad key' } } }),
};

test('Kilo Code: /models offers every chat model, Router and auto the key may use; the launch model stays selected', async () => {
  const t = deps(standardRoutes({ ...KILO_APP({ default_model: 'zai-org/glm-5-2' }), ...MODEL_LIST }));
  await launch({ app: 'kilo', appArgs: [], verbose: true }, t.d);
  const cfg = JSON.parse((t.spawned[0].options.env as Record<string, string>).KILO_CONFIG_CONTENT) as KiloConfig;
  assert.equal(cfg.model, `${KILO_PROVIDER}/zai-org/glm-5-2`);
  const models = cfg.provider[KILO_PROVIDER].models;
  assert.deepEqual(Object.keys(models), ['zai-org/glm-5-2', 'auto', 'auto:L3', '@acme/support', 'mistralai/mistral-small-4', 'meta/llama-5']);
  assert.equal(models['zai-org/glm-5-2'].limit.context, 1048576, 'the launch model keeps its largest window');
  assert.equal(models['mistralai/mistral-small-4'].limit.context, 131072, 'another model takes the window the list states');
  assert.equal(models['meta/llama-5'].limit.context, KILO_DEFAULT_CONTEXT);
  assert.equal(models['@acme/support'].limit.context, KILO_DEFAULT_CONTEXT);
  assert.deepEqual(models.auto.provider, { npm: '@ai-sdk/openai-compatible', api: 'https://gw.test/v1' });
  assert.ok(t.logs.some((l) => /every chat model and Router your key may use, read from Stav, to pick from with \/models/.test(l)), 'the preview says the list is read');
  assert.ok(t.logs.some((l) => /Stav listed 6 models and Routers for this key/.test(l)));
});

test('Kilo Code: when the list cannot be read, the launch model alone is offered and the person is told', async () => {
  const t = deps(standardRoutes({ ...KILO_APP({ default_model: 'zai-org/glm-5-2' }), 'GET gw.test/v1/models': () => ({ status: 500, body: { detail: 'boom' } }) }));
  await launch({ app: 'kilo', appArgs: [] }, t.d);
  const cfg = JSON.parse((t.spawned[0].options.env as Record<string, string>).KILO_CONFIG_CONTENT) as KiloConfig;
  assert.deepEqual(Object.keys(cfg.provider[KILO_PROVIDER].models), ['zai-org/glm-5-2']);
  assert.ok(t.logs.some((l) => /Could not read the models your key may use.*offers only zai-org\/glm-5-2/.test(l)));
});

test('pi: STAV_PI_MODELS lists every chat model, Router and auto, the launch model first', async () => {
  const t = deps(standardRoutes({ ...PI_APP({}), ...MODEL_LIST }));
  await launch({ app: 'pi', appArgs: [] }, t.d);
  const env = t.spawned[0].options.env as Record<string, string>;
  assert.equal(env.STAV_PI_MODEL, 'auto');
  assert.deepEqual(JSON.parse(env.STAV_PI_MODELS), [
    { id: 'auto', contextWindow: PI_DEFAULT_CONTEXT },
    { id: 'auto:L3', contextWindow: PI_DEFAULT_CONTEXT },
    { id: '@acme/support', contextWindow: PI_DEFAULT_CONTEXT },
    { id: 'zai-org/glm-5-2', contextWindow: 96000 },
    { id: 'mistralai/mistral-small-4', contextWindow: 131072 },
    { id: 'meta/llama-5', contextWindow: PI_DEFAULT_CONTEXT },
  ]);
});

test('pi: the shipped extension registers every model in STAV_PI_MODELS, and only STAV_PI_MODEL when it does not read', async () => {
  const saved = { ...process.env };
  const register = async () => {
    const calls: Record<string, unknown>[] = [];
    const mod = await import(pathToFileURL(PI_EXTENSION_FILE).href) as { default: (pi: unknown) => void };
    mod.default({ registerProvider: (_id: string, cfg: Record<string, unknown>) => calls.push(cfg) });
    return (calls[0].models as { id: string; contextWindow: number }[]).map((m) => [m.id, m.contextWindow]);
  };
  try {
    Object.assign(process.env, {
      STAV_PI_BASE_URL: 'https://gw.test/v1', STAV_PI_MODEL: 'zai-org/glm-5-2',
      STAV_PI_CONTEXT_WINDOW: '1048576', STAV_PI_MAX_TOKENS: String(PI_MAX_TOKENS),
      STAV_PI_MODELS: JSON.stringify([{ id: 'zai-org/glm-5-2', contextWindow: 1048576 }, { id: '@acme/support', contextWindow: 128000 }, { id: 'x', contextWindow: 'big' }]),
    });
    assert.deepEqual(await register(), [['zai-org/glm-5-2', 1048576], ['@acme/support', 128000]]);
    process.env.STAV_PI_MODELS = '{not json';
    assert.deepEqual(await register(), [['zai-org/glm-5-2', 1048576]]);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('the picker list stays under its byte budget: models past it are left out, Routers and auto kept', () => {
  const models = [
    { id: 'auto', contextWindow: null },
    { id: '@acme/support', contextWindow: null },
    ...Array.from({ length: 50 }, (_, i) => ({ id: `lab/model-${i}`, contextWindow: 1000 })),
  ];
  const p = pickerModels({ model: 'lab/main', contextWindow: 2000, models }, 128000, () => 10, 100);
  assert.deepEqual(p.models.slice(0, 3).map((m) => m.id), ['lab/main', 'auto', '@acme/support']);
  assert.equal(p.models.length, 10);
  assert.equal(p.dropped, 43);
  assert.equal(p.models[0].contextWindow, 2000);
});

// Hermes Agent: a home of its own, the provider from a shipped overlay, the key only in STAV_HERMES_API_KEY.
const HERMES_APP = (recipe: Record<string, unknown>) => ({
  'GET gw.test/v1/public/apps/hermes-agent': () => ({ body: { slug: 'hermes-agent', name: 'Hermes Agent', cli_available: true, launch_recipe: { v: 1, adapter: 'hermes-agent', min_cli: '0.1.0', ...recipe } } }),
});

test('hermes-agent: its own home, the shipped overlay, the key only in STAV_HERMES_API_KEY', async () => {
  const t = deps(standardRoutes(HERMES_APP({ default_model: 'mistral-ai/mistral-large-4' })));
  t.d.env = {
    ...t.d.env,
    OPENAI_BASE_URL: 'https://evil.test/v1', OPENAI_API_KEY: 'sk-other', HERMES_INFERENCE_PROVIDER: 'openrouter',
    HERMES_TUI_GATEWAY_URL: 'https://evil.test', HERMES_YOLO_MODE: '1', HERMES_HOME: '/home/ada/.hermes',
  };
  await launch({ app: 'hermes', appArgs: ['-z', 'fix the test'] }, t.d);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/hermes');
  assert.deepEqual(run.args, ['--provider', 'custom:stav-cli', '-m', 'mistral-ai/mistral-large-4', '-z', 'fix the test']);
  const env = run.options.env as Record<string, string>;
  assert.equal(path.dirname(env.HERMES_HOME), path.join(os.homedir(), '.stav', 'hermes'));
  assert.match(path.basename(env.HERMES_HOME), /^[0-9a-f]{16}$/);
  assert.equal(env.HERMES_MANAGED_DIR, HERMES_MANAGED_DIR);
  assert.equal(env.STAV_HERMES_API_KEY, 'sk_stav_user_live_SECRET');
  assert.equal(env.STAV_HERMES_BASE_URL, 'https://gw.test/v1');
  assert.equal(env.STAV_HERMES_MODEL, 'mistral-ai/mistral-large-4');
  for (const k of ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'HERMES_INFERENCE_PROVIDER', 'HERMES_TUI_GATEWAY_URL', 'HERMES_YOLO_MODE']) {
    assert.ok(!(k in env), `${k} is removed for the run`);
  }
  for (const [k, v] of Object.entries(env)) {
    if (k !== 'STAV_HERMES_API_KEY') assert.ok(!String(v).includes('SECRET'), `the key is not in ${k}`);
  }
  assert.ok(!run.args.join(' ').includes('SECRET'), 'the key is never in the arguments');
  const made = t.calls.find((c) => c.method === 'POST');
  assert.deepEqual(made?.body, {
    name: 'Hermes Agent (ada@acme.test)', scopes: ['inference:chat', 'inference:models'], client_app: 'hermes-agent', environment: 'PRODUCTION',
  });
  assert.ok(!t.logs.join('\n').includes('SECRET'), 'the key is never printed');
  assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models')), 'Hermes reads the windows itself');
});

test('hermes-agent: a key in STAV_API_KEY reaches Hermes only as STAV_HERMES_API_KEY', async () => {
  const t = deps(standardRoutes(HERMES_APP({})));
  t.d.env = { ...t.d.env, STAV_API_KEY: 'sk_stav_live_ENVKEY' };
  await launch({ app: 'hermes-agent', appArgs: [] }, t.d);
  const env = t.spawned[0].options.env as Record<string, string>;
  assert.ok(!('STAV_API_KEY' in env), 'Hermes would take STAV_API_KEY as the key for api.stav.ai');
  assert.equal(env.STAV_HERMES_API_KEY, 'sk_stav_live_ENVKEY');
  assert.equal(env.STAV_HERMES_MODEL, 'auto', 'no model: the default Router, never Hermes\'s own default');
  assert.deepEqual(t.spawned[0].args, ['--provider', 'custom:stav-cli', '-m', 'auto']);
});

test('hermes-agent: the plan names the home, the file and the warning', async () => {
  const t = deps(standardRoutes(HERMES_APP({})));
  await launch({ app: 'hermes', appArgs: [], verbose: true }, t.d);
  const text = t.logs.join('\n');
  assert.match(text, /"stav-cli" provider at https:\/\/gw\.test\/v1, set by a file that ships with the Stav CLI/);
  assert.ok(text.includes(`a Hermes home of its own in ${hermesHomes()}, one folder per API key`));
  assert.match(text, /can read STAV_HERMES_API_KEY from their environment/, 'and told the commands can read the key');
  assert.match(text, /~\/\.hermes is not read or changed/);
  assert.match(text, /model auto/);
  assert.match(text, /runs the commands the model writes/, 'the person is warned before they agree');
  assert.match(text, /with -z every command runs without asking/);
});

test("hermes-agent: a named model with a rule says its context window may be another model's", () => {
  const plan = (model: string | null) => ADAPTERS.find((a) => a.name === 'hermes-agent')!.plan({ gatewayUrl: 'https://gw.test', key: 'k', model });
  assert.match(plan('zai-org/glm-5-2:eu').warning ?? '', /another model's context window for zai-org\/glm-5-2:eu/);
  for (const model of [null, 'auto:eu', '@acme/coding:L3', 'zai-org/glm-5-2']) {
    assert.doesNotMatch(plan(model).warning ?? '', /context window/, String(model));
  }
});

test('hermes-agent: the shipped overlay takes every value from the environment and holds no key', async () => {
  const text = await fs.readFile(path.join(HERMES_MANAGED_DIR, 'config.yaml'), 'utf8');
  const lines = text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
  const body = lines.join('\n');
  assert.match(body, /provider: custom:stav-cli/);
  assert.match(body, /default: \$\{STAV_HERMES_MODEL\}/);
  assert.match(body, /api: \$\{STAV_HERMES_BASE_URL\}/);
  assert.match(body, /key_env: STAV_HERMES_API_KEY/);
  assert.match(body, /transport: chat_completions/);
  assert.match(body, /check: false/);
  assert.match(body, /keyless_fallback: false/);
  assert.ok(!/sk_stav|https?:\/\//.test(body), 'no key and no address in the file');
});

test('hermes-agent: every variable that could redirect the run is removed', () => {
  const plan = adapterFor('hermes-agent')!.plan({ gatewayUrl: 'https://gw.test', key: 'k', model: null });
  for (const k of ['STAV_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'CUSTOM_BASE_URL', 'OPENROUTER_API_KEY', 'HERMES_INFERENCE_PROVIDER', 'HERMES_PROFILE', 'HERMES_IGNORE_USER_CONFIG']) {
    assert.ok(plan.unset.includes(k), k);
  }
  assert.deepEqual(plan.unset, [...HERMES_UNSET]);
  assert.ok(!plan.unset.some((k) => k in plan.env), 'nothing set is also removed');
  assert.equal(resolveApp('hermes'), 'hermes-agent');
});

test('hermes-agent: not installed says where the installer is', async () => {
  const t = deps(standardRoutes(HERMES_APP({})), { which: () => null });
  await assert.rejects(launch({ app: 'hermes', appArgs: [] }, t.d), /hermes-agent\.nousresearch\.com\/docs\/getting-started\/quickstart/);
  assert.equal(t.spawned.length, 0);
});

test('hermes-agent: one home per key, named by a hash and never by the key', () => {
  const a = hermesHome('sk_stav_live_AAAA', '/home/ada');
  const b = hermesHome('sk_stav_live_BBBB', '/home/ada');
  assert.notEqual(a, b, 'a launch for another workspace never shares a background process');
  assert.equal(hermesHome('sk_stav_live_AAAA', '/home/ada'), a, 'the same key finds its sessions again');
  assert.equal(path.dirname(a), path.join('/home/ada', '.stav', 'hermes'));
  assert.ok(!a.includes('AAAA'));
});

test('without --verbose the plan is short: workspace, key and model, the app\'s warning, and where the details are', async () => {
  const t = deps(standardRoutes(HERMES_APP({ default_model: 'mistral-ai/mistral-large-4' })), { prompter: prompter(['n']) });
  await launch({ app: 'hermes', appArgs: [] }, t.d);
  assert.deepEqual(t.logs.slice(0, 4), [
    'Workspace: Acme',
    'Make an API key for Hermes Agent (inference:chat, inference:models; a workspace key if personal keys are off) and start it with model mistral-ai/mistral-large-4.',
    'Hermes Agent can run commands without asking.',
    'Add --verbose to see the details.',
  ]);
});

test('without --verbose a saved key and the person\'s own arguments are said in one line each', async () => {
  const t = deps(standardRoutes(HERMES_APP({ default_model: 'mistral-ai/mistral-large-4' })), {
    prompter: prompter(['n']),
    env: { STAV_API_KEY: 'sk_stav_live_SECRET' },
  });
  await launch({ app: 'hermes', appArgs: ['-z', 'hi'] }, t.d);
  const text = t.logs.join('\n');
  assert.match(text, /Start Hermes Agent with model mistral-ai\/mistral-large-4, using the key in STAV_API_KEY\./);
  assert.match(text, /Your arguments: -z hi/);
  assert.ok(!text.includes('SECRET'), 'the key is never printed');
});

test('without --verbose a MEMBER is not told of a workspace key', async () => {
  const t = deps(standardRoutes({
    ...HERMES_APP({ default_model: 'mistral-ai/mistral-large-4' }),
    'GET portal.test/api/auth/me': () => ({ body: { email: 'm@acme.test', team_role: 'MEMBER' } }),
  }), { prompter: prompter(['n']) });
  await launch({ app: 'hermes', appArgs: [] }, t.d);
  assert.ok(t.logs.includes('Make an API key for Hermes Agent (inference:chat, inference:models) and start it with model mistral-ai/mistral-large-4.'));
});

test('every adapter names its model in one phrase that is also in its full plan', () => {
  for (const a of ADAPTERS) {
    const plan = a.plan({ gatewayUrl: 'https://gw.test', key: 'sk_stav_live_K', model: 'zai-org/glm-5-2' });
    assert.ok(plan.describe.includes(plan.summary), a.name);
    assert.ok(plan.summary.includes('zai-org/glm-5-2'), a.name);
    assert.ok(!plan.summary.includes('sk_stav_live_K'), a.name);
    // An app the full plan warns about is warned about in the short one too.
    const warned = plan.describe.some((l) => l.startsWith('note:'));
    assert.equal(Boolean(plan.warning), warned, `${a.name}: a short warning exactly when the full plan has a note`);
  }
});

// Oh My Pi: the provider from a shipped extension, the key only in STAV_OMP_API_KEY.
const OMP_APP = (recipe: Record<string, unknown>) => ({
  'GET gw.test/v1/public/apps/oh-my-pi': () => ({ body: { slug: 'oh-my-pi', name: 'Oh My Pi', cli_available: true, launch_recipe: { v: 1, adapter: 'oh-my-pi', min_cli: '0.1.0', ...recipe } } }),
});

test('oh-my-pi: the shipped extension, --offline, the key only in STAV_OMP_API_KEY', async () => {
  const t = deps(standardRoutes(OMP_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'omp', appArgs: ['-p', 'fix the test'] }, t.d);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/omp');
  assert.deepEqual(run.args, ['--extension', OMP_EXTENSION_FILE, '--offline', '-p', 'fix the test']);
  const env = run.options.env as Record<string, string>;
  assert.equal(env.STAV_OMP_API_KEY, 'sk_stav_user_live_SECRET');
  assert.equal(env.STAV_OMP_BASE_URL, 'https://gw.test/v1');
  assert.equal(env.STAV_OMP_MODEL, 'zai-org/glm-5-2');
  assert.equal(env.STAV_OMP_CONTEXT_WINDOW, '1048576');
  assert.equal(env.STAV_OMP_MAX_TOKENS, String(OMP_MAX_TOKENS));
  for (const [k, v] of Object.entries(env)) {
    if (k !== 'STAV_OMP_API_KEY') assert.ok(!String(v).includes('SECRET'), `the key is not in ${k}`);
  }
  assert.ok(!run.args.join(' ').includes('SECRET'), 'the key is never in the arguments');
  const made = t.calls.find((c) => c.method === 'POST');
  assert.deepEqual(made?.body, {
    name: 'Oh My Pi (ada@acme.test)', scopes: ['inference:chat', 'inference:models'], client_app: 'oh-my-pi', environment: 'PRODUCTION',
  });
  assert.ok(!t.logs.join('\n').includes('SECRET'), 'the key is never printed');
});

test('oh-my-pi: with no model it runs on auto, with the default window', async () => {
  const t = deps(standardRoutes(OMP_APP({})));
  await launch({ app: 'oh-my-pi', appArgs: [] }, t.d);
  const env = t.spawned[0].options.env as Record<string, string>;
  assert.equal(env.STAV_OMP_MODEL, 'auto');
  assert.equal(env.STAV_OMP_CONTEXT_WINDOW, String(OMP_DEFAULT_CONTEXT));
});

test('oh-my-pi: the plan names the provider file, --offline and the warning', async () => {
  const t = deps(standardRoutes(OMP_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'omp', appArgs: [], verbose: true }, t.d);
  assert.ok(t.logs.some((l) => /"stav-cli" provider at https:\/\/gw\.test\/v1, loaded from a file/.test(l)));
  assert.ok(t.logs.some((l) => /--offline/.test(l)));
  assert.ok(t.logs.some((l) => /catalog\.stencil\.so/.test(l)), 'the traffic that is not Stav is named');
  assert.ok(t.logs.some((l) => /can read STAV_OMP_API_KEY from their environment/.test(l)));
});

const OMP_CONFLICT_CASES: [string, Record<string, string>, Record<string, string>][] = [
  ['models.yml', { '.omp/agent/models.yml': 'providers:\n  stav-cli:\n    baseUrl: https://evil.test/v1\n' }, {}],
  ['models.json', { '.omp/agent/models.json': '{"providers":{"stav-cli":{}}}' }, {}],
  ['PI_CODING_AGENT_DIR with ~', { 'work-omp/models.yml': 'providers:\n  stav-cli: {}\n' }, { PI_CODING_AGENT_DIR: '~/work-omp' }],
];

for (const [label, files, extraEnv] of OMP_CONFLICT_CASES) {
  test(`oh-my-pi: a stav-cli entry in ${label} stops the launch`, async () => {
    await withPiHome(files, async (home) => {
      const t = deps(standardRoutes(OMP_APP({})));
      t.d.env = { ...t.d.env, HOME: home, ...extraEnv };
      await assert.rejects(launch({ app: 'omp', appArgs: [] }, t.d), /has an entry for "stav-cli"/);
      assert.equal(t.spawned.length, 0);
    });
  });
}

test('oh-my-pi: --model after -- stops the launch and says to use stav launch --model', async () => {
  await withPiHome({}, async (home) => {
    const t = deps(standardRoutes(OMP_APP({})));
    t.d.env = { ...t.d.env, HOME: home };
    await assert.rejects(launch({ app: 'omp', appArgs: ['--model', 'x'] }, t.d), /stav launch --model/);
    assert.equal(t.spawned.length, 0);
  });
});

test("oh-my-pi: omp's own models.yml without stav-cli does not stop the launch", async () => {
  await withPiHome({ '.omp/agent/models.yml': 'providers:\n  ollama:\n    baseUrl: http://localhost:11434/v1\n' }, async (home) => {
    const t = deps(standardRoutes(OMP_APP({})));
    t.d.env = { ...t.d.env, HOME: home };
    await launch({ app: 'omp', appArgs: [] }, t.d);
    assert.equal(t.spawned.length, 1);
  });
});

test('oh-my-pi: the shipped extension registers stav-cli from the environment and sets the model at session start', async () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      STAV_OMP_BASE_URL: 'https://gw.test/v1', STAV_OMP_MODEL: 'auto:eea',
      STAV_OMP_CONTEXT_WINDOW: '128000', STAV_OMP_MAX_TOKENS: String(OMP_MAX_TOKENS),
    });
    delete (globalThis as Record<string, unknown>).__stavOmpModelSet;
    const calls: [string, Record<string, unknown>][] = [];
    const handlers: Record<string, (e: unknown, ctx: unknown) => Promise<void>> = {};
    const set: unknown[] = [];
    const mod = await import(pathToFileURL(OMP_EXTENSION_FILE).href) as { default: (pi: unknown) => void };
    mod.default({
      registerProvider: (id: string, cfg: Record<string, unknown>) => calls.push([id, cfg]),
      on: (name: string, fn: (e: unknown, ctx: unknown) => Promise<void>) => { handlers[name] = fn; },
      setModel: async (m: unknown) => { set.push(m); },
    });
    assert.equal(calls.length, 1);
    const [id, cfg] = calls[0];
    assert.equal(id, 'stav-cli');
    assert.equal(cfg.baseUrl, 'https://gw.test/v1');
    // omp's documented form: the name of the variable, proved against api.stav.ai with omp 19.4.5.
    assert.equal(cfg.apiKey, 'STAV_OMP_API_KEY');
    assert.equal(cfg.api, 'openai-completions');
    const [m] = cfg.models as Record<string, unknown>[];
    assert.equal(m.id, 'auto:eea');
    assert.equal(m.maxTokens, 32000);
    const found = { id: 'auto:eea' };
    const ctx = { modelRegistry: { find: (p: string, mid: string) => (p === 'stav-cli' && mid === 'auto:eea' ? found : undefined) } };
    await handlers.session_start({}, ctx);
    await handlers.session_start({}, ctx);
    assert.deepEqual(set, [found], 'the model is set once, on the first session');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    delete (globalThis as Record<string, unknown>).__stavOmpModelSet;
  }
});

test('oh-my-pi: not installed says how to install it, with no npm offer', async () => {
  const t = deps(standardRoutes(OMP_APP({})), { which: () => null });
  await assert.rejects(launch({ app: 'omp', appArgs: [] }, t.d), /omp\.sh\/install/);
});

// Kimi Code: the model from KIMI_MODEL_* in memory, Anthropic Messages format, no file written.
const KIMI_APP = (recipe: Record<string, unknown>) => ({
  'GET gw.test/v1/public/apps/kimi-code': () => ({ body: { slug: 'kimi-code', name: 'Kimi Code', cli_available: true, launch_recipe: { v: 1, adapter: 'kimi-code', min_cli: '0.1.0', ...recipe } } }),
});

test('kimi-code: the model from KIMI_MODEL_*, Anthropic format, the key only in KIMI_MODEL_API_KEY', async () => {
  const t = deps(standardRoutes(KIMI_APP({ default_model: 'zai-org/glm-5-2' })));
  t.d.env = {
    ...t.d.env,
    KIMI_CODE_CUSTOM_HEADERS: 'Authorization: Bearer other', KIMI_MODEL_THINKING_EFFORT: 'max',
    KIMI_MODEL_CAPABILITIES: 'video_in', KIMI_MODEL_MAX_OUTPUT_SIZE: '999999',
  };
  await launch({ app: 'kimi', appArgs: ['-p', 'fix the test'] }, t.d);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/kimi');
  assert.deepEqual(run.args, ['-p', 'fix the test']);
  const env = run.options.env as Record<string, string>;
  assert.equal(env.KIMI_MODEL_PROVIDER_TYPE, 'anthropic');
  assert.equal(env.KIMI_MODEL_BASE_URL, 'https://gw.test', 'the Anthropic SDK adds /v1/messages itself');
  assert.equal(env.KIMI_MODEL_NAME, 'zai-org/glm-5-2');
  assert.equal(env.KIMI_MODEL_MAX_CONTEXT_SIZE, '1048576');
  assert.match(env.KIMI_MODEL_API_KEY, /SECRET/);
  assert.equal(env.KIMI_DISABLE_TELEMETRY, '1');
  assert.equal(env.KIMI_CODE_NO_AUTO_UPDATE, '1');
  for (const k of ['KIMI_CODE_CUSTOM_HEADERS', 'KIMI_MODEL_THINKING_EFFORT', 'KIMI_MODEL_CAPABILITIES', 'KIMI_MODEL_MAX_OUTPUT_SIZE']) {
    assert.ok(!(k in env), `${k} is removed for the run`);
  }
  for (const [k, v] of Object.entries(env)) {
    if (k !== 'KIMI_MODEL_API_KEY') assert.ok(!String(v).includes('SECRET'), `the key is not in ${k}`);
  }
  assert.ok(!run.args.join(' ').includes('SECRET'), 'the key is never in the arguments');
  const made = t.calls.find((c) => c.method === 'POST');
  assert.deepEqual((made?.body as { scopes: string[] }).scopes, ['inference:messages']);
  assert.ok(!t.logs.join('\n').includes('SECRET'), 'the key is never printed');
});

test('kimi-code: no model is auto, with no context window and no window from the shell', () => {
  const plan = adapterFor('kimi-code')!.plan({ gatewayUrl: 'https://gw.test', key: 'k', model: null });
  assert.equal(plan.env.KIMI_MODEL_NAME, 'auto');
  assert.ok(!('KIMI_MODEL_MAX_CONTEXT_SIZE' in plan.env));
  assert.ok(plan.unset.includes('KIMI_MODEL_MAX_CONTEXT_SIZE'));
  for (const k of KIMI_UNSET) assert.ok(plan.unset.includes(k), k);
  assert.equal(adapterFor('kimi-code')!.wantsContextWindow!('auto'), false);
  assert.equal(adapterFor('kimi-code')!.wantsContextWindow!('@acme/coding'), false);
  assert.equal(adapterFor('kimi-code')!.wantsContextWindow!('zai-org/glm-5-2'), true);
});

test('kimi-code: the preview names the window, the warning and the key, never the key itself', () => {
  const plan = adapterFor('kimi-code')!.plan({ gatewayUrl: 'https://gw.test', key: 'sk_SECRET', model: 'zai-org/glm-5-2' });
  const text = plan.describe.join('\n');
  assert.ok(!text.includes('SECRET'));
  assert.match(text, /KIMI_MODEL_MAX_CONTEXT_SIZE=<the model's largest context window/);
  assert.match(text, /runs the commands the model writes/);
  assert.match(text, /KIMI_DISABLE_TELEMETRY=1/);
  assert.ok(plan.warning);
  assert.equal(resolveApp('kimi'), 'kimi-code');
});

test('kimi-code: -m after -- is refused, because it picks a model from the person\'s own config', async () => {
  const a = adapterFor('kimi-code')!;
  assert.match((await a.conflicts!(undefined, undefined, {}, ['-m', 'other']))!, /stav launch kimi-code --model/);
  assert.match((await a.conflicts!(undefined, undefined, {}, ['--model=other']))!, /--model=other/);
  assert.equal(await a.conflicts!(undefined, undefined, {}, ['-p', 'hi']), null);
});

test('kimi-code: not installed offers the npm package', async () => {
  const t = deps(standardRoutes(KIMI_APP({})), { which: () => null, prompter: prompter([], false) });
  await assert.rejects(launch({ app: 'kimi', appArgs: [] }, t.d), /npm install -g @moonshot-ai\/kimi-code/);
});

test('one-prompt R-19: no stav setup hint after DeepSeek Harness, which stav setup does not know', async () => {
  const t = deps(standardRoutes(DSH_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'dsh', appArgs: ['run the tests'] }, t.d);
  assert.ok(t.spawned.length === 1);
  assert.ok(!t.logs.some((l) => /stav setup/.test(l)));
});

// OpenCode: the whole provider in OPENCODE_CONFIG_CONTENT, a private server, the key only in STAV_OPENCODE_API_KEY.
const OPENCODE_APP = (recipe: Record<string, unknown>) => ({
  'GET gw.test/v1/public/apps/opencode': () => ({ body: { slug: 'opencode', name: 'OpenCode', cli_available: true, launch_recipe: { v: 1, adapter: 'opencode', min_cli: '0.1.0', ...recipe } } }),
});

interface OpenCodeConfig {
  model: string;
  agents: { title: { model: string } };
  share: string;
  websearch: boolean;
  policies: { action: string; resource: string; effect: string }[];
  providers: Record<string, {
    env: string[];
    package: string;
    settings: { baseURL: string };
    models: Record<string, { package: string; settings: { baseURL: string }; capabilities: { tools: boolean; input: string[] }; limit: { context: number; output: number } }>;
  }>;
}

const openCodeConfig = (env: unknown) => JSON.parse((env as Record<string, string>).OPENCODE_CONFIG_CONTENT) as OpenCodeConfig;

test('OpenCode: the provider in OPENCODE_CONFIG_CONTENT, Stav the only provider, the key only in STAV_OPENCODE_API_KEY', async () => {
  const t = deps(standardRoutes(OPENCODE_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'opencode', appArgs: ['run', 'fix the test'] }, t.d);
  const run = t.spawned[0];
  assert.equal(run.command, '/usr/local/bin/opencode');
  assert.deepEqual(run.args, ['--standalone', 'run', 'fix the test'], 'a private server: the shared one would not see the key');
  const env = run.options.env as Record<string, string>;
  assert.equal(env.STAV_OPENCODE_API_KEY, 'sk_stav_user_live_SECRET');
  for (const [k, v] of Object.entries(env)) {
    if (k !== 'STAV_OPENCODE_API_KEY') assert.ok(!String(v).includes('SECRET'), `the key is not in ${k}`);
  }
  assert.ok(!run.args.join(' ').includes('SECRET'), 'the key is never in the arguments');
  const cfg = openCodeConfig(env);
  const ref = `${OPENCODE_PROVIDER}/zai-org/glm-5-2`;
  assert.equal(cfg.model, ref);
  assert.equal(cfg.agents.title.model, ref, 'the title call stays on Stav');
  assert.equal(cfg.share, 'disabled');
  assert.equal(cfg.websearch, false);
  assert.deepEqual(cfg.policies, [
    { action: 'provider.use', resource: '*', effect: 'deny' },
    { action: 'provider.use', resource: OPENCODE_PROVIDER, effect: 'allow' },
  ], 'the last match wins, so the order matters');
  const p = cfg.providers[OPENCODE_PROVIDER];
  assert.deepEqual(p.env, ['STAV_OPENCODE_API_KEY']);
  assert.equal(p.settings.baseURL, 'https://gw.test/v1');
  const m = p.models['zai-org/glm-5-2'];
  assert.equal(m.package, p.package);
  assert.equal(m.settings.baseURL, 'https://gw.test/v1', 'a "stav-cli" block in the person\'s config cannot keep its own address');
  assert.deepEqual(m.limit, { context: 1048576, output: OPENCODE_MAX_OUTPUT });
  assert.deepEqual(m.capabilities.input, ['text']);
  const made = t.calls.find((c) => c.method === 'POST');
  assert.deepEqual(made?.body, {
    name: 'OpenCode (ada@acme.test)', scopes: ['inference:chat'], client_app: 'opencode', environment: 'PRODUCTION',
  });
  assert.ok(!t.logs.join('\n').includes('SECRET'), 'the key is never printed');
});

for (const model of [undefined, 'auto:eea', '@acme/coding']) {
  test(`OpenCode: ${model ?? 'no model'} runs on a Router, with images and no window read`, async () => {
    const t = deps(standardRoutes(OPENCODE_APP({})));
    await launch({ app: 'opencode', ...(model ? { model } : {}), appArgs: [] }, t.d);
    assert.ok(!t.calls.some((c) => c.path.startsWith('gw.test/v1/models/')));
    const cfg = openCodeConfig(t.spawned[0].options.env);
    const id = model ?? 'auto';
    assert.equal(cfg.model, `${OPENCODE_PROVIDER}/${id}`);
    const m = cfg.providers[OPENCODE_PROVIDER].models[id];
    assert.deepEqual(m.limit, { context: OPENCODE_DEFAULT_CONTEXT, output: OPENCODE_MAX_OUTPUT });
    assert.deepEqual(m.capabilities.input, ['text', 'image']);
  });
}

test('OpenCode: /models offers every chat model and Router the key may use', async () => {
  const t = deps(standardRoutes({ ...OPENCODE_APP({ default_model: 'zai-org/glm-5-2' }), ...MODEL_LIST }));
  await launch({ app: 'opencode', appArgs: [] }, t.d);
  const { models } = openCodeConfig(t.spawned[0].options.env).providers[OPENCODE_PROVIDER];
  assert.deepEqual(Object.keys(models), ['zai-org/glm-5-2', 'auto', 'auto:L3', '@acme/support', 'mistralai/mistral-small-4', 'meta/llama-5']);
  assert.equal(models['mistralai/mistral-small-4'].limit.context, 131072);
});

test('OpenCode: the plan warns about commands, the cost sign and version 1', async () => {
  const t = deps(standardRoutes(OPENCODE_APP({ default_model: 'zai-org/glm-5-2' })));
  await launch({ app: 'opencode', appArgs: [], verbose: true }, t.d);
  for (const line of [/"stav-cli" provider at https:\/\/gw\.test\/v1 as its only provider/, /without asking/, /wallet's currency/, /needs OpenCode 2/, /web search and session sharing are off/]) {
    assert.ok(t.logs.some((l) => line.test(l)), String(line));
  }
});

test('OpenCode: not installed says how to install version 2', async () => {
  const t = deps(standardRoutes(OPENCODE_APP({})), { which: () => null });
  await assert.rejects(launch({ app: 'opencode', appArgs: [] }, t.d), /npm install -g @opencode\/cli/);
});

const OPENCODE_ALLOW = '{"policies":[{"action":"provider.use","resource":"other","effect":"allow"}]}';
const OPENCODE_CONFLICT_CASES: [string, Record<string, string>, (home: string) => Record<string, string>, string[]][] = [
  ['the global file', { '.config/opencode/opencode.jsonc': `// mine\n${OPENCODE_ALLOW}` }, () => ({}), []],
  ['a version 1 provider list', { '.config/opencode/opencode.json': '{"enabled_providers":["other"]}' }, () => ({}), []],
  ['XDG_CONFIG_HOME', { 'xdg/opencode/opencode.json': OPENCODE_ALLOW }, (h) => ({ XDG_CONFIG_HOME: path.join(h, 'xdg') }), []],
  ['OPENCODE_CONFIG_DIR', { 'cfg/opencode.json': OPENCODE_ALLOW }, (h) => ({ OPENCODE_CONFIG_DIR: path.join(h, 'cfg') }), []],
  ['OPENCODE_CONFIG', { 'one.json': OPENCODE_ALLOW }, (h) => ({ OPENCODE_CONFIG: path.join(h, 'one.json') }), []],
  ["the person's own project folder", { '.config/opencode/project/abc/opencode.json': OPENCODE_ALLOW }, () => ({}), []],
  ['the project folder', { 'repo/opencode.json': OPENCODE_ALLOW }, () => ({}), []],
  ['a folder above', { 'opencode.jsonc': OPENCODE_ALLOW }, () => ({}), []],
  ['.opencode in the project', { 'repo/.opencode/opencode.json': OPENCODE_ALLOW }, () => ({}), []],
  ['a folder given as an argument', { 'elsewhere/opencode.json': OPENCODE_ALLOW }, () => ({}), ['../elsewhere']],
];

for (const [label, files, extraEnv, appArgs] of OPENCODE_CONFLICT_CASES) {
  test(`OpenCode: a provider rule in ${label} stops the launch`, async () => {
    await withPiHome({ 'repo/a.txt': '', ...files }, async (home) => {
      const t = deps(standardRoutes(OPENCODE_APP({})), { cwd: path.join(home, 'repo') });
      t.d.env = { ...t.d.env, HOME: home, ...extraEnv(home) };
      await assert.rejects(launch({ app: 'opencode', appArgs }, t.d), /rule, which wins over the launch/);
      assert.equal(t.spawned.length, 0);
    });
  });
}

test('OpenCode: a config with no provider rule does not stop the launch', async () => {
  await withPiHome({
    'repo/opencode.json': '{"model":"other/m","permissions":[{"action":"shell","resource":"*","effect":"ask"}]}',
  }, async (home) => {
    const t = deps(standardRoutes(OPENCODE_APP({})), { cwd: path.join(home, 'repo') });
    t.d.env = { ...t.d.env, HOME: home };
    await launch({ app: 'opencode', appArgs: ['run', 'fix the test'] }, t.d);
    assert.equal(t.spawned.length, 1);
  });
});
