import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { DIST_TAGS_URL, updateCommand, updateNotice, type UpdateDeps } from './update-check.js';
import { compareVersions } from './version-compare.js';

const HOUR = 60 * 60 * 1000;

async function setup(answer: () => Response | Promise<Response>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stav-cli-'));
  const asked: { url: string; init: RequestInit }[] = [];
  const clock = { now: 1_800_000_000_000 };
  const d: UpdateDeps = {
    fetchFn: (async (url: string, init: RequestInit) => {
      asked.push({ url: String(url), init });
      return answer();
    }) as typeof fetch,
    env: { STAV_CONFIG_DIR: dir },
    isTerminal: true,
    now: () => clock.now,
    version: '0.1.9',
    command: 'UPDATE',
  };
  return { d, asked, clock, dir };
}

const tags = (latest: unknown) => () => new Response(JSON.stringify({ latest }));

test('an old version is told, with the command, and npm is asked once a day', async () => {
  const t = await setup(tags('0.1.10'));
  const first = await updateNotice(t.d);
  assert.deepEqual(first.slice(0, 2), ['A new version of the Stav CLI is available: 0.1.10 (you have 0.1.9).', 'Update: UPDATE']);
  t.clock.now += 23 * HOUR;
  assert.deepEqual(await updateNotice(t.d), first);
  assert.equal(t.asked.length, 1);
  t.clock.now += 2 * HOUR;
  await updateNotice(t.d);
  assert.equal(t.asked.length, 2);
});

test('the newest version, and a newer one than npm has, are told nothing', async () => {
  assert.ok(compareVersions('0.1.9', '0.1.10') < 0);
  for (const version of ['0.1.10', '0.2.0']) {
    const t = await setup(tags('0.1.10'));
    assert.deepEqual(await updateNotice({ ...t.d, version }), []);
  }
});

test('npm gets no key, no sign-in and no body', async () => {
  const t = await setup(tags('0.1.10'));
  t.d.env.STAV_API_KEY = 'sk_stav_live_K';
  await updateNotice(t.d);
  assert.equal(t.asked[0].url, DIST_TAGS_URL);
  assert.deepEqual(t.asked[0].init.headers, { Accept: 'application/json' });
  assert.equal(t.asked[0].init.body, undefined);
});

test('an answer that is not a release number is never shown', async () => {
  for (const bad of ['0.2.0-beta.1', 'run \u001b[2J this', 7, null, undefined]) {
    assert.deepEqual(await updateNotice((await setup(tags(bad))).d), []);
  }
  assert.deepEqual(await updateNotice((await setup(() => new Response('<html>', { status: 200 }))).d), []);
  assert.deepEqual(await updateNotice((await setup(() => new Response('{"latest":"9.9.9"}', { status: 503 }))).d), []);
});

test('offline: no error, one try a day, and the last known version is still told', async () => {
  let online = true;
  const t = await setup(() => {
    if (!online) throw new TypeError('fetch failed');
    return new Response('{"latest":"0.1.10"}');
  });
  await updateNotice(t.d);
  online = false;
  t.clock.now += 25 * HOUR;
  assert.equal((await updateNotice(t.d)).length, 3);
  await updateNotice(t.d);
  assert.equal(t.asked.length, 2);
});

test('a script, CI or the off switch: npm is not asked', async () => {
  const t = await setup(tags('9.0.0'));
  assert.deepEqual(await updateNotice({ ...t.d, isTerminal: false }), []);
  assert.deepEqual(await updateNotice({ ...t.d, env: { ...t.d.env, CI: 'true' } }), []);
  assert.deepEqual(await updateNotice({ ...t.d, env: { ...t.d.env, STAV_NO_UPDATE_CHECK: '1' } }), []);
  assert.equal(t.asked.length, 0);
});

test('a broken cache, or one from the future, is asked again; the workspace setting is not touched', async () => {
  const t = await setup(tags('0.1.10'));
  await fs.writeFile(path.join(t.dir, 'config.json'), '{"workspace":"w1"}');
  for (const broken of ['{', '{"checked_at":"x","latest":"9"}', JSON.stringify({ checked_at: String(t.clock.now + HOUR), latest: '0.1.0' })]) {
    await fs.writeFile(path.join(t.dir, 'update-check.json'), broken);
    assert.match((await updateNotice(t.d))[0], /0\.1\.10/);
  }
  assert.equal(t.asked.length, 3);
  assert.equal(await fs.readFile(path.join(t.dir, 'config.json'), 'utf8'), '{"workspace":"w1"}');
});

test('a folder that cannot be written does not stop the command', async () => {
  const t = await setup(tags('0.1.10'));
  const file = path.join(t.dir, 'a-file');
  await fs.writeFile(file, '');
  assert.equal((await updateNotice({ ...t.d, env: { STAV_CONFIG_DIR: path.join(file, 'x') } })).length, 3);
});

test('npx has a copy of its own, so it gets its own command', () => {
  assert.equal(updateCommand('/Users/a/.npm/_npx/1f2e/node_modules/@stav-ai/cli/dist/update-check.js'), 'npx @stav-ai/cli@latest');
  assert.equal(updateCommand('/opt/homebrew/lib/node_modules/@stav-ai/cli/dist/update-check.js'), 'npm install -g @stav-ai/cli@latest');
});
