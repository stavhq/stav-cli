import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CFG, fakeFetch } from '../testing/fakes.js';
import { MemoryStore } from '../store/index.js';
import { challengeOf } from './pkce.js';
import { accessToken, CALLBACK_PORTS, login, logout, printable, readSession } from './session.js';

test('login: PKCE on 127.0.0.1, the state is checked, the code is exchanged with the verifier', async () => {
  let verifierSent = '';
  const f = fakeFetch({
    'POST auth.test/oauth/token': (c) => {
      const form = new URLSearchParams(String(c.body));
      verifierSent = form.get('code_verifier') ?? '';
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.equal(form.get('code'), 'the-code');
      assert.equal(form.get('client_id'), 'cli-client');
      return { body: { access_token: 'AT', refresh_token: 'RT', expires_in: 3600 } };
    },
  });
  let challenge = '';
  const store = new MemoryStore();
  const session = await login(f.fn, CFG, store, {
    log: () => undefined,
    open(url) {
      const u = new URL(url);
      assert.equal(u.host, 'auth.test');
      assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(u.searchParams.get('audience'), 'https://api.test/');
      assert.match(u.searchParams.get('scope') ?? '', /offline_access/);
      challenge = u.searchParams.get('code_challenge') ?? '';
      const redirect = new URL(u.searchParams.get('redirect_uri')!);
      assert.equal(redirect.hostname, '127.0.0.1');
      redirect.searchParams.set('code', 'the-code');
      redirect.searchParams.set('state', u.searchParams.get('state')!);
      void fetch(redirect);
    },
  });
  assert.equal(session.access_token, 'AT');
  assert.equal(challengeOf(verifierSent), challenge);
  assert.equal((await readSession(store))?.refresh_token, 'RT');
});

test('login: answers with another state, or an error without our state, are ignored; the real one still signs in', async () => {
  const f = fakeFetch({ 'POST auth.test/oauth/token': () => ({ body: { access_token: 'AT', expires_in: 3600 } }) });
  const session = await login(f.fn, CFG, new MemoryStore(), {
    log: () => undefined,
    async open(url) {
      const u = new URL(url);
      const redirect = (q: Record<string, string>) => {
        const r = new URL(u.searchParams.get('redirect_uri')!);
        for (const [k, v] of Object.entries(q)) r.searchParams.set(k, v);
        return r;
      };
      const forged = await fetch(redirect({ code: 'stolen', state: 'not-the-state' }));
      assert.equal(forged.status, 400);
      await fetch(redirect({ error: 'access_denied', error_description: '\u001b]0;pwned\u0007' }));
      await fetch(redirect({ code: 'the-code', state: u.searchParams.get('state')! }));
    },
  });
  assert.equal(session.access_token, 'AT');
  assert.equal(f.calls.length, 1, 'one exchange, for the real code');
});

test('login: a busy first port falls back, and Auth0 is told the port that listens', async () => {
  const http = await import('node:http');
  const blocker = http.createServer().listen(CALLBACK_PORTS[0], '127.0.0.1');
  await new Promise((r) => blocker.once('listening', r));
  try {
    const f = fakeFetch({
      'POST auth.test/oauth/token': (c) => {
        assert.match(new URLSearchParams(String(c.body)).get('redirect_uri') ?? '', /:53683\/callback$/);
        return { body: { access_token: 'AT', expires_in: 3600 } };
      },
    });
    await login(f.fn, CFG, new MemoryStore(), {
      log: () => undefined,
      open(url) {
        const u = new URL(url);
        const r = new URL(u.searchParams.get('redirect_uri')!);
        assert.equal(r.port, String(CALLBACK_PORTS[1]));
        r.searchParams.set('code', 'c');
        r.searchParams.set('state', u.searchParams.get('state')!);
        void fetch(r);
      },
    });
  } finally {
    blocker.close();
  }
});

test('printable strips control characters', () => {
  assert.equal(printable('a\u001b]0;x\u0007b'), 'a ]0;x b');
});

test('an old access token is refreshed; logout removes it and revokes the refresh token', async () => {
  const store = new MemoryStore();
  await store.set('session', JSON.stringify({ access_token: 'OLD', refresh_token: 'RT', expires_at: 1 }));
  const f = fakeFetch({
    'POST auth.test/oauth/token': () => ({ body: { access_token: 'NEW', expires_in: 3600 } }),
    'POST auth.test/oauth/revoke': () => ({ body: {} }),
  });
  assert.equal(await accessToken(f.fn, CFG, store), 'NEW');
  assert.equal((await readSession(store))?.refresh_token, 'RT', 'kept when none came back');
  assert.equal(await logout(f.fn, CFG, store), true);
  assert.equal(await readSession(store), null);
  assert.ok(f.calls.some((c) => c.path === 'auth.test/oauth/revoke'));
});

test('a rate-limited refresh is an error, not a sign-out', async () => {
  const store = new MemoryStore();
  await store.set('session', JSON.stringify({ access_token: 'OLD', refresh_token: 'RT', expires_at: 1 }));
  const f = fakeFetch({ 'POST auth.test/oauth/token': () => ({ status: 429, body: { error: 'too_many_requests' } }) });
  await assert.rejects(accessToken(f.fn, CFG, store));
  const g = fakeFetch({ 'POST auth.test/oauth/token': () => ({ status: 403, body: { error: 'invalid_grant' } }) });
  assert.equal(await accessToken(g.fn, CFG, store), null);
});
