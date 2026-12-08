import assert from 'node:assert/strict';
import { existsSync, promises as fs, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ADAPTERS, ADAPTER_LIST, adapterForApp, resolveApp } from './adapters/index.js';
import { appsTable, shortName, suggestApp } from './app-names.js';
import { challengeOf, newVerifier } from './auth/pkce.js';
import { loadConfig } from './config.js';
import { readError, StavError } from './errors.js';
import { request } from './http.js';
import { terminalText } from './terminal-text.js';
import { appKeyName, FileStore, forgetAppKeys, MemoryStore, saveAppKey } from './store/index.js';
import { which } from './launch.js';
import { compareVersions } from './version-compare.js';
import { VERSION } from './version.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('the three Stav error shapes and the gateway shape are read', () => {
  assert.equal(readError(403, { detail: 'Requires one of: OWNER, ADMIN' }).message, 'Requires one of: OWNER, ADMIN');
  assert.equal(readError(403, { detail: { code: 'workspace_suspended', message: 'x' } }).code, 'workspace_suspended');
  assert.equal(readError(403, { detail: { error: { code: 'approval_required', message: 'y' } } }).code, 'approval_required');
  assert.equal(readError(401, { error: { code: 'invalid_api_key', message: 'z' } }).code, 'invalid_api_key');
  assert.equal(readError(500, 'oops').code, 'http_500');
});

test('an answer that breaks off is a network error, like one that never came', async () => {
  const cut = new ReadableStream({ pull: (c) => c.error(new TypeError('terminated')) });
  await assert.rejects(
    request(async () => new Response(cut, { status: 200 }), 'https://portal.test/x'),
    (e: unknown) => e instanceof StavError && e.code === 'network',
  );
});

test('PKCE: S256 of the verifier, base64url', () => {
  // RFC 7636 appendix B.
  assert.equal(challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  assert.match(newVerifier(), /^[A-Za-z0-9_-]{43}$/);
});

test('production is compiled in; staging comes only from the environment', () => {
  const prod = loadConfig({});
  assert.equal(prod.apiUrl, 'https://stav.ai');
  assert.equal(prod.gatewayUrl, 'https://api.stav.ai');
  assert.equal(prod.auth0Audience, 'https://api.stav.ai/');
  assert.equal(prod.auth0Domain, 'auth.stav.ai');
  assert.equal(prod.auth0ClientId, 'AFfwAgHuE4yxYJzDW24lxzwfnV746UY6');
  const over = loadConfig({ STAV_API_URL: 'http://localhost:8000/', STAV_GATEWAY_URL: 'http://localhost:8100' });
  assert.equal(over.apiUrl, 'http://localhost:8000');
  assert.equal(over.gatewayUrl, 'http://localhost:8100');
});

test('claude is an alias of claude-code; each app has its adapter', () => {
  assert.equal(resolveApp('claude'), 'claude-code');
  assert.equal(resolveApp('Codex'), 'codex');
  assert.equal(adapterForApp('claude-code')?.program, 'claude');
  assert.equal(adapterForApp('openclaw'), undefined);
});

test('a name that is nearly right gets a hint; another app does not', () => {
  for (const [typed, meant] of [['claud', 'claude'], ['cluade', 'claude'], ['Claude-cod', 'claude-code'], ['kilocode', 'kilo-code'], ['copilt', 'copilot'], ['github', 'github-copilot'], ['deepseek', 'deepseek-harness'], ['hermis', 'hermes']]) {
    assert.equal(suggestApp(typed), meant, typed);
  }
  for (const typed of ['openclaw', 'cline', 'aider', 'x', 'p', '', 'a'.repeat(5000)]) assert.equal(suggestApp(typed), null, typed.slice(0, 20));
});

test('stav apps shows the short name first, and every name it shows can be launched', () => {
  const lines = appsTable(ADAPTERS.flatMap((a) => a.apps.map((slug) => ({ slug, displayName: a.displayName, ready: slug !== 'pi' }))));
  assert.match(lines[1], /^claude +claude-code +Claude Code +ready$/);
  assert.match(lines.find((l) => l.startsWith('pi'))!, /^pi +pi +not launchable yet$/);
  assert.equal(new Set(lines.map((l) => l.search(/(STATE|ready|not launchable yet)$/))).size, 1);
  for (const a of ADAPTERS) for (const slug of a.apps) assert.equal(resolveApp(shortName(slug) ?? slug), slug);
});

test('every compiled adapter is in adapters.json with the same apps, and the reverse', () => {
  const listed = ADAPTER_LIST.adapters;
  assert.deepEqual(Object.keys(listed).sort(), ADAPTERS.map((a) => a.name).sort());
  for (const a of ADAPTERS) assert.deepEqual([...listed[a.name].apps].sort(), [...a.apps].sort());
});

const SERVER_COPY = path.join(HERE, '..', '..', 'heimdall-api', 'app', 'services', 'launch_recipes', 'adapters.json');

// Upstream, the server copy is there (the API's own test fails
// if it is not); in the public mirror it is not, and this check is skipped.
test('adapters.json is byte-identical to the copy the Stav API checks recipes against', { skip: !existsSync(SERVER_COPY) }, () => {
  const mine = readFileSync(path.join(HERE, 'adapters', 'adapters.json'), 'utf8');
  assert.equal(mine, readFileSync(SERVER_COPY, 'utf8'));
});

const PORTAL_INSTALL_COPY = path.join(HERE, '..', '..', 'heimdall-customer-portal', 'src', 'components', 'agent-setup', 'agent-install.json');

// One-prompt spec R-16 / AC-15: the setup page is generated from the portal's
// copy (mirrored to the website), `stav setup` reads this one. Skipped in
// the public mirror, where the portal is not.
test('agent-install.json is byte-identical to the copy the setup page is built from', { skip: !existsSync(PORTAL_INSTALL_COPY) }, () => {
  const mine = readFileSync(path.join(HERE, 'setup', 'agent-install.json'), 'utf8');
  assert.equal(mine, readFileSync(PORTAL_INSTALL_COPY, 'utf8'), 'change all three copies of agent-install.json in one commit');
});

test('the key goes only into the environment, never into arguments', () => {
  for (const a of ADAPTERS) {
    const plan = a.plan({ gatewayUrl: 'https://gw', key: 'sk_stav_live_K', model: 'm/x' });
    assert.ok(!plan.args.some((x) => x.includes('sk_stav_live_K')), a.name);
    assert.ok(Object.values(plan.env).includes('sk_stav_live_K'), a.name);
    assert.ok(!plan.describe.join(' ').includes('sk_stav_live_K'), a.name);
  }
});

test('Claude Code: a settings.json env block that would override the launch is found', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stav-cli-'));
  const claude = ADAPTERS.find((a) => a.name === 'claude-code')!;
  assert.equal(await claude.conflicts!(home), null);
  await fs.mkdir(path.join(home, '.claude'));
  await fs.writeFile(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://elsewhere' } }));
  assert.match((await claude.conflicts!(home)) ?? '', /ANTHROPIC_BASE_URL/);
});

test('Claude Code: a project .claude/settings.local.json that redirects the key is found', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stav-cli-'));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'stav-cli-'));
  const claude = ADAPTERS.find((a) => a.name === 'claude-code')!;
  await fs.mkdir(path.join(cwd, '.claude'));
  await fs.writeFile(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }));
  assert.match((await claude.conflicts!(home, cwd)) ?? '', /settings\.local\.json in this folder/);
});

test('which: absolute PATH entries only, files only', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stav-cli-'));
  await fs.mkdir(path.join(dir, 'claude'));                       // a directory named like the program
  const bin = await fs.mkdtemp(path.join(os.tmpdir(), 'stav-cli-'));
  await fs.writeFile(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(which('claude', { PATH: ['.', '', dir, bin].join(path.delimiter) }), path.join(bin, 'claude'));
});

test('forget-keys removes every saved app key', async () => {
  const s = new MemoryStore();
  await saveAppKey(s, appKeyName('t1', 'claude-code', 'A@x.test'), 'a');
  await saveAppKey(s, appKeyName('t2', 'codex', 'b@x.test'), 'b');
  assert.equal(await forgetAppKeys(s), 2);
  assert.equal(s.data.size, 0);
});

test('the fallback file is readable by its owner only', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stav-cli-'));
  const file = path.join(dir, 'sub', 'credentials.json');
  const s = new FileStore(file);
  await s.set('session', 'x');
  assert.equal(await s.get('session'), 'x');
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  await s.delete('session');
  assert.equal(await s.get('session'), null);
});

test('version compare', () => {
  assert.ok(compareVersions('0.1.0', '0.2.0') < 0);
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
  assert.ok(compareVersions('0.1.0', 'bad') < 0);
});

test('VERSION matches package.json', () => {
  const pkg = JSON.parse(readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')) as { version: string };
  assert.equal(VERSION, pkg.version);
});

test('terminal text: escape sequences and bidi overrides are removed, line feeds and tabs kept', () => {
  assert.equal(terminalText('a\u001b]0;x\u0007b'), 'a ]0;x b');
  assert.equal(terminalText('a\u001b[2Kb\rc'), 'a [2Kb c');
  assert.equal(terminalText('a\u009b31mb\u202ec\u2066d'), 'a 31mb c d');
  assert.equal(terminalText('a\u200fb\u061cc\u2028d'), 'a b c d');
  assert.equal(terminalText('line 1\n\tline 2'), 'line 1\n\tline 2');
});
