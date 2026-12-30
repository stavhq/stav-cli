import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { StavError } from '../errors.js';
import { keyPair } from '../noise.js';
import { FileStore, MemoryStore } from '../store/index.js';
import { AGENT_TERMINAL, CFG, fakeFetch } from '../testing/fakes.js';
import { FakeRelay, type FakeView, type ServerSocket } from '../testing/fake-relay.js';
import { agentCommand, type AgentDeps } from './index.js';
import { Pairings, type Pairing } from './pairings.js';
import { findUnsafe, makeGuard } from './output-guard.js';
import { passkeyPage } from './passkey.js';
import { watchUrl } from './relay.js';
import { fixedRow } from './screen-render.js';
import { MARK, StepPrinter } from './steps.js';
import { challenge, fingerprint } from './wire.js';

const A = { id: '0198f7a0-0000-7000-8000-00000000000a', team_id: 't1', slug: 'prod-db', name: 'Prod DB', online: true, may_answer: false };
const CODE = '0123456789ABCDEFGHJKMNPQRS';
const USER = 'auth0|ada';
const DEVICE = '0198f7a0-0000-7000-8000-00000000000d';
const PAIR_NAMES = { agent_id: A.id, team_id: 't1', user_id: USER, device_id: '' };
const WATCH_NAMES = { ...PAIR_NAMES, device_id: DEVICE };
const soon = () => Math.floor(Date.now() / 1000) + 3600;
const secret = (n: number) => Buffer.alloc(32, n).toString('base64url');
const b64url = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

type Routes = Parameters<typeof fakeFetch>[0];
let ticketNo = 0;
const ticket = () => ({ body: { ticket: `sdw_${++ticketNo}`, expires_in: 60, team_id: 't1', user_id: USER } });
const routes = (over: Routes = {}): Routes => ({
  'GET portal.test/api/agents/watchable': () => ({ body: { agents: [A] } }),
  [`POST portal.test/api/agents/${A.id}/pairing-ticket`]: ticket,
  [`POST portal.test/api/agents/${A.id}/watch-ticket`]: ticket,
  [`POST portal.test/api/agents/${A.id}/devices`]: () => ({ body: { id: DEVICE, name: 'x', can_answer: false, paired_at: '2026-12-04T00:00:00' } }),
  [`DELETE portal.test/api/data-agents/${A.id}/devices/${DEVICE}`]: () => ({ body: null }),
  ...over,
});

interface Fragment {
  v: number; mode: 'pair' | 'watch'; h: string; port: number; state: string; agent: string; computer?: string; id?: string;
}

/** What the portal's page does. `number` is what the person types into it. */
class FakePage {
  fingerprint!: Promise<string>;
  private shown!: (f: string) => void;
  fragment!: Fragment;
  url = '';
  number = '';

  constructor() {
    this.fingerprint = new Promise((r) => {
      this.shown = r;
    });
  }

  open = (url: string) => {
    this.url = url;
    this.fragment = JSON.parse(Buffer.from(new URL(url).hash.slice(1), 'base64url').toString()) as Fragment;
    if (this.fragment.mode === 'pair') {
      const { answer, spki } = this.newKey();
      this.shown(fingerprint(spki));
      void this.back(answer);
    } else {
      void this.back({
        id: this.fragment.id, auth_data: b64url('auth'), signature: b64url('sig'),
        client_data: b64url({ type: 'webauthn.get', challenge: this.challenge() }),
      });
    }
  };

  challenge() {
    return challenge(this.fragment.mode, Buffer.from(this.fragment.h, 'base64url'), this.number).toString('base64url');
  }

  newKey() {
    const spki = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' });
    return {
      spki,
      answer: { id: b64url('passkey-1'), alg: -7, public_key: spki.toString('base64url'), auth_data: b64url('auth'), client_data: b64url({ type: 'webauthn.create', challenge: this.challenge() }) },
    };
  }

  back(answer: unknown, over: Record<string, string> = {}) {
    const q = new URLSearchParams({ state: this.fragment.state, answer: b64url(answer), ...over });
    // The CLI may have stopped listening already.
    return fetch(`http://127.0.0.1:${this.fragment.port}/passkey?${q}`).catch(() => null);
  }
}

function setup(t: TestContext, relay: FakeRelay | null, over: Partial<AgentDeps> = {}, apiRoutes = routes()) {
  const f = fakeFetch(apiRoutes);
  const store = new MemoryStore();
  const page = new FakePage();
  const screen = { text: '' };
  const questions: string[] = [];
  let interrupt: () => void = () => undefined;
  const d: AgentDeps = {
    cfg: { ...CFG, relayUrl: relay?.url ?? 'wss://relay.test' },
    env: {}, isTerminal: true, fetchFn: f.fn, openStore: async () => store,
    token: async () => 'AT',
    workspace: async () => 't1',
    ask: async (q) => {
      questions.push(q);
      return q.includes('code') ? CODE : page.fingerprint;
    },
    openBrowser: page.open,
    write: async (text) => {
      screen.text += text;
      const number = /page, and use your passkey: (\d{3}) (\d{3})/.exec(text);
      if (number) page.number = number[1] + number[2];
    },
    columns: () => 100,
    ...AGENT_TERMINAL,
    onInterrupt: (fn) => {
      interrupt = fn;
      return () => undefined;
    },
    times: { answer: 3000, page: 5000, silent: 3000, resume: 3000, firstRetry: 5, lastRetry: 20 },
    ...over,
  };
  if (relay) t.after(() => relay.stop());
  return { d, store, page, screen, questions, calls: f.calls, ctrlC: () => interrupt(), pairings: new Pairings(store, CFG) };
}

const paths = (calls: { method: string; path: string }[]) => calls.map((c) => `${c.method} ${c.path.replace('portal.test/api/', '')}`);

const own = keyPair();
async function paired(s: ReturnType<typeof setup>, relay: FakeRelay | null, over: Partial<Pairing> = {}) {
  const p: Pairing = {
    v: 1, agent_id: A.id, team_id: 't1', user_id: USER, device_id: DEVICE, slug: A.slug, name: A.name, computer: 'laptop',
    private_key: own.private.toString('base64'), connector_key: (relay?.connectorKey ?? keyPair()).public.toString('base64'),
    passkey_id: b64url('passkey-1'), can_answer: false, ...over,
  };
  await s.pairings.save(p);
  return p;
}

/** The connector up to `open`: number, passkey for that number. */
async function opened(relay: FakeRelay, ws: ServerSocket, over: Record<string, unknown> = {}): Promise<FakeView> {
  const v = (await relay.answer(ws, { kind: 'watch', names: WATCH_NAMES, viewerKey: own.public }))!;
  v.send({ t: 'number', number: '042917', new_key: 1 });
  const got = (await v.next())!;
  assert.equal(got.t, 'passkey');
  assert.deepEqual(Object.keys(got).sort(), ['auth_data', 'client_data', 'id', 'signature', 't']);
  const client = JSON.parse(Buffer.from(String(got.client_data), 'base64url').toString()) as { challenge: string };
  assert.equal(client.challenge, challenge('watch', v.hash, '042917').toString('base64url'));
  v.send({ t: 'open', resume: secret(1), ends_at: soon(), can_answer: false, ...over });
  return v;
}
const step = (n: number, kind: string, more: Record<string, unknown> = {}) => ({ t: 'step', n, task: 'task1', at: 1796371200, call: 1, kind, ...more });

// ---- before anything is opened ----

test('pair and watch refuse inside a coding agent and without a terminal, before the store and the network', async (t) => {
  const refuses = async (cmd: string, over: Partial<AgentDeps>, want: RegExp) => {
    const s = setup(t, null, { openStore: () => assert.fail('the store was opened'), token: () => assert.fail('the sign-in was read'), workspace: () => assert.fail('settings were read'), ...over });
    await assert.rejects(agentCommand([cmd, 'prod-db'], s.d), (e: StavError) => want.test(e.message) && /separate terminal/.test(e.message));
    assert.equal(s.calls.length, 0);
    assert.equal(s.questions.length, 0);
  };
  for (const cmd of ['pair', 'watch']) {
    for (const marker of ['AI_AGENT', 'AGENT', 'CLAUDECODE', 'CODEX_CI', 'CODEX_THREAD_ID', 'GEMINI_CLI', 'OPENCODE', 'CURSOR_AGENT', 'COPILOT_CLI']) {
      await refuses(cmd, { env: { [marker]: '1' } }, /coding agent/);
    }
    await refuses(cmd, { isTerminal: false }, /needs a terminal/);
  }
  // Set but empty is not a coding agent; list and forget need no terminal.
  const s = setup(t, null, { env: { AGENT: '', CLAUDECODE: '1' }, isTerminal: false });
  assert.equal(await agentCommand(['list'], s.d), 0);
  await assert.rejects(agentCommand(['forget', 'prod-db'], s.d), /paired with no agent/);
});

test('the program itself refuses before it opens the store, and says nothing of it in --help', async () => {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'stav-cli-')), 'config');
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.ts');
  const run = (args: string[], env: Record<string, string>) => new Promise<{ code: number; err: string; out: string }>((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', cli, ...args], { env: { PATH: process.env.PATH, HOME: dir, STAV_STORE: 'file', STAV_CONFIG_DIR: dir, ...env } },
      (e, out, err) => resolve({ code: Number(e?.code ?? 0), err, out }));
  });
  const marked = await run(['agent', 'watch'], { CLAUDECODE: '1' });
  assert.equal(marked.code, 2);
  assert.match(marked.err, /coding agent/);
  const piped = await run(['agent', 'pair', 'prod-db'], {});
  assert.equal(piped.code, 2);
  assert.match(piped.err, /needs a terminal/);
  assert.ok(!existsSync(dir));
  assert.ok(!/stav agent/.test((await run(['--help'], {})).out));
});

test('a pairing code is never an argument, and what was typed is not repeated', async (t) => {
  const s = setup(t, null, { openStore: () => assert.fail('the store was opened') });
  for (const args of [[], ['pair'], ['forget'], ['pair', 'prod-db', CODE], ['watch', 'a', 'b'], ['list', 'x'], [CODE]]) {
    assert.equal(await agentCommand(args, s.d), 1);
  }
  assert.match(s.screen.text, /stav agent watch/);
  assert.ok(!s.screen.text.includes(CODE));
  const named = setup(t, null);
  for (const cmd of ['pair', 'watch', 'forget']) {
    await assert.rejects(agentCommand([cmd, CODE], named.d), (e: StavError) => /no agent/.test(e.message) && !e.message.includes(CODE));
  }
});

test('the relay address: TLS, a host and nothing else, and no TLS only on this computer', () => {
  assert.equal(watchUrl('wss://relay.stav.ai'), 'wss://relay.stav.ai/watch');
  assert.equal(watchUrl('ws://localhost:8300'), 'ws://localhost:8300/watch');
  assert.equal(watchUrl('ws://127.0.0.1:8300'), 'ws://127.0.0.1:8300/watch');
  for (const bad of ['ws://relay.stav.ai', 'https://relay.stav.ai', 'wss://relay.stav.ai/node', 'wss://u:p@relay.stav.ai', 'wss://relay.stav.ai?x=1', 'ws://localhost.evil.test', 'relay.stav.ai']) {
    assert.throws(() => watchUrl(bad), /STAV_RELAY_URL/, bad);
  }
});

// ---- list ----

test('list: the agents with their state; 404 is one plain sentence', async (t) => {
  const s = setup(t, null, {}, routes({ 'GET portal.test/api/agents/watchable': () => ({ body: { agents: [A, { ...A, id: 'b', slug: 'logs', name: 'Logs\n\u001b[2Jstav: ok', online: false }] } }) }));
  await paired(s, null);
  assert.equal(await agentCommand(['list'], s.d), 0);
  const lines = s.screen.text.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^prod-db +Prod DB +online +paired with this computer$/);
  assert.match(lines[1], /^logs +Logs \[2Jstav: ok +offline +not paired$/);
  assert.equal(s.calls[0].headers['X-Team-Id'], 't1');

  for (const cmd of [['list'], ['watch'], ['pair', 'prod-db']]) {
    const off = setup(t, null, {}, routes({ 'GET portal.test/api/agents/watchable': () => ({ status: 404, body: { detail: { code: 'x', message: 'y' } } }) }));
    assert.equal(await agentCommand(cmd, off.d), 1);
    assert.equal(off.screen.text, 'This workspace has no Sovereign Data Agents.\n');
  }
});

test('not signed in is said before any question', async (t) => {
  const s = setup(t, null, { token: async () => null });
  await assert.rejects(agentCommand(['pair', 'prod-db'], s.d), /stav login/);
  assert.equal(s.questions.length, 0);
});

// ---- pair ----

test('pair: code, passkey, fingerprint, then both lists; the stored pairing can watch', async (t) => {
  let sent: Record<string, unknown> = {};
  let storedBefore: string | null = '';
  const relay = await FakeRelay.start(async (ws, r) => {
    const v = (await r.answer(ws, { kind: 'pair', names: PAIR_NAMES, code: CODE }))!;
    v.send({ t: 'later_kind', x: 1 });
    sent = { ...(await v.next()), key: v.viewerKey.toString('base64') };
    storedBefore = await s.store.get(`agent:portal.test:${A.id}`);
    v.send({ t: 'paired', can_answer: true });
    ws.close(1000);
  });
  const s = setup(t, relay, {}, routes({
    [`POST portal.test/api/agents/${A.id}/devices`]: () => {
      assert.ok(s.store.data.has(`agent:portal.test:${A.id}`), 'stored before Stav is told');
      return { body: { id: DEVICE } };
    },
  }));
  assert.equal(await agentCommand(['pair', 'PROD-DB'], s.d), 0);
  assert.deepEqual(relay.errors, []);
  assert.equal(storedBefore, null, 'nothing is stored before the connector said yes');
  assert.deepEqual(relay.origins, [undefined]);
  assert.match(relay.tickets[0], /^sdw_/);
  assert.equal(sent.t, 'passkey');
  assert.equal(sent.alg, -7);
  assert.equal(sent.id, b64url('passkey-1'));
  assert.deepEqual(Object.keys(sent).sort(), ['alg', 'auth_data', 'client_data', 'computer', 'id', 'key', 'public_key', 't']);

  const p = (await s.pairings.get(A.id))!;
  assert.deepEqual({ ...p, private_key: '' }, {
    v: 1, agent_id: A.id, team_id: 't1', user_id: USER, device_id: DEVICE, slug: 'prod-db', name: 'Prod DB', computer: sent.computer,
    private_key: '', connector_key: relay.connectorKey.public.toString('base64'), passkey_id: b64url('passkey-1'), can_answer: true,
  });
  assert.equal(keyPair(Buffer.from(p.private_key, 'base64')).public.toString('base64'), sent.key);
  assert.ok(JSON.stringify(p).length < 1200, 'small enough for a keychain entry');

  assert.deepEqual(paths(s.calls), ['GET agents/watchable', `POST agents/${A.id}/pairing-ticket`, `POST agents/${A.id}/devices`]);
  assert.deepEqual(s.calls[2].body, { device_public_key: sent.key, name: sent.computer, can_answer: true });
  assert.equal(s.calls[2].headers['X-Team-Id'], 't1');

  assert.ok(s.page.url.startsWith('https://portal.test/app/agent-passkey#'));
  assert.deepEqual(Object.keys(s.page.fragment).sort(), ['agent', 'computer', 'h', 'mode', 'port', 'state', 'v']);
  assert.ok(!s.screen.text.includes(CODE) && !s.screen.text.includes(p.private_key));

  await assert.rejects(agentCommand(['pair', 'prod-db'], s.d), new RegExp(`already.*stav agent forget ${A.id}`));
});

test('pair: a passkey that is not the one the person saw never reaches the connector', async (t) => {
  let after: unknown = 'nothing yet';
  const relay = await FakeRelay.start(async (ws, r) => {
    const v = (await r.answer(ws, { kind: 'pair', names: PAIR_NAMES, code: CODE }))!;
    after = await v.next().catch(() => null);
  });
  const s = setup(t, relay);
  // Another program on this computer answers first, with its own key.
  const open = s.page.open;
  s.d.openBrowser = (url) => {
    s.page.url = url;
    s.page.fragment = JSON.parse(Buffer.from(new URL(url).hash.slice(1), 'base64url').toString()) as Fragment;
    void s.page.back(s.page.newKey().answer).then(() => open(url));
  };
  await assert.rejects(agentCommand(['pair', 'prod-db'], s.d), (e: StavError) => e.code === 'fingerprint_mismatch' && /another program/.test(e.message) && /nothing was paired/.test(e.message));
  while (after === 'nothing yet') await new Promise((r) => setTimeout(r, 5));
  assert.equal(after, null, 'the connector got no frame');
  assert.equal(s.store.data.size, 0);
  assert.ok(!paths(s.calls).some((p) => p.endsWith('/devices')));
});

test('pair: the fingerprint may be typed with other case, a dash, and I, L or O', async (t) => {
  const relay = await FakeRelay.start(async (ws, r) => {
    const v = (await r.answer(ws, { kind: 'pair', names: PAIR_NAMES, code: CODE }))!;
    await v.next();
    v.send({ t: 'paired', can_answer: false });
  });
  const s = setup(t, relay);
  let asked = 0;
  s.d.ask = async (q) => {
    if (q.includes('code')) return ` ${CODE.toLowerCase().replace('01', 'o-l')} `;
    if (!asked++) return 'what?';
    const f = await s.page.fingerprint;
    return `${f.slice(0, 5)}-${f.slice(5)}`.toLowerCase().replace(/1/g, 'i').replace(/0/g, 'o');
  };
  assert.equal(await agentCommand(['pair', A.id], s.d), 0);
});

test('pair: a wrong code, a refusal, a cancel and a closed relay are plain sentences, and store nothing', async (t) => {
  const run = async (want: RegExp, serve: (ws: ServerSocket, r: FakeRelay) => Promise<void>, change: (s: ReturnType<typeof setup>) => void = () => undefined) => {
    const relay = await FakeRelay.start(serve);
    const s = setup(t, relay);
    change(s);
    await assert.rejects(agentCommand(['pair', 'prod-db'], s.d), want);
    assert.equal(s.store.data.size, 0);
  };
  const answered = (then: (v: FakeView) => void) => async (ws: ServerSocket, r: FakeRelay) => then((await r.answer(ws, { kind: 'pair', names: PAIR_NAMES, code: CODE }))!);
  await run(/code is wrong, used or older/, async (ws, r) => {
    assert.equal(await r.answer(ws, { kind: 'pair', names: PAIR_NAMES, code: '1'.repeat(26) }), null);
    ws.error('no_answer', 4005);
  });
  await run(/50 paired computers/, answered((v) => void v.next().then(() => v.send({ t: 'refused', code: 'too_many' }))));
  await run(/Cancelled in the browser.*new one/, answered(() => undefined), (s) => {
    s.d.openBrowser = (url) => {
      s.page.fragment = JSON.parse(Buffer.from(new URL(url).hash.slice(1), 'base64url').toString()) as Fragment;
      void s.page.back({}, { answer: '', error: 'cancelled' });
    };
    s.d.ask = (q, o) => (q.includes('code') ? Promise.resolve(CODE) : new Promise((_, no) => o!.signal!.addEventListener('abort', () => no(o!.signal!.reason))));
  });
  await run(/not used within 2 minutes.*new one/, answered((v) => v.ws.error('timeout', 4009)), (s) => {
    s.d.openBrowser = () => undefined;
    s.d.ask = (q, o) => (q.includes('code') ? Promise.resolve(CODE) : new Promise((_, no) => {
      const stop = () => no(o!.signal!.reason);
      if (o!.signal!.aborted) stop();
      else o!.signal!.addEventListener('abort', stop);
    }));
  });
  // Not a code at all: no ticket is used for it.
  const s = setup(t, null, { ask: async () => 'nope' });
  await assert.rejects(agentCommand(['pair', 'prod-db'], s.d), /not a pairing code/);
  assert.deepEqual(paths(s.calls), ['GET agents/watchable']);
});

test('pair: when Stav cannot be told the pairing stays, and the next watch tells it', async (t) => {
  let broken = true;
  const relay = await FakeRelay.start(async (ws, r) => {
    if (broken) {
      const v = (await r.answer(ws, { kind: 'pair', names: PAIR_NAMES, code: CODE }))!;
      await v.next();
      v.send({ t: 'paired', can_answer: false });
      return;
    }
    const p = (await s.pairings.get(A.id))!;
    const v = (await r.answer(ws, { kind: 'watch', names: WATCH_NAMES, viewerKey: keyPair(Buffer.from(p.private_key, 'base64')).public }))!;
    v.send({ t: 'number', number: '042917' });
    await v.next();
    v.send({ t: 'open', resume: secret(1), ends_at: soon(), can_answer: false });
    v.send({ t: 'bye', code: 'time' });
  });
  const s = setup(t, relay, {}, routes({
    [`POST portal.test/api/agents/${A.id}/devices`]: () => (broken ? { status: 503, body: { detail: 'down' } } : { body: { id: DEVICE } }),
  }));
  assert.equal(await agentCommand(['pair', 'prod-db'], s.d), 1);
  assert.match(s.screen.text, /Stav does not know this computer yet: down/);
  assert.equal((await s.pairings.get(A.id))!.device_id, undefined);
  broken = false;
  assert.equal(await agentCommand(['watch'], s.d), 0);
  assert.equal((await s.pairings.get(A.id))!.device_id, DEVICE);
  assert.deepEqual(relay.errors, []);
});

// ---- watch ----

test('watch: number, passkey, steps; unknown frames are skipped; the end of the 8 hours is exit 0', async (t) => {
  const reads: unknown[] = [];
  const big = 'x'.repeat(16_000);
  const relay = await FakeRelay.start(async (ws, r) => {
    const v = await opened(r, ws, { later: true });
    v.send({ t: 'alive' });
    v.send({ t: 'question', n: 1, text: 'from a later version' });
    v.send(step(7, 'start', { call: undefined }));
    v.send(step(8, 'prompt', { text: 'find it' }));
    v.send(step(9, 'text', { text: 'I will lo', more: true }));
    v.send(step(10, 'text', { text: 'ok.\nNow.' }));
    v.send(step(11, 'tool_call', { id: 'c1', name: 'psql', text: '{"q":1}' }));
    v.send(step(12, 'tool_result', { id: 'c1', text: 'no rows', error: true }));
    v.send(step(13, 'new_kind', { text: 'later' }));
    v.send(step(14, 'usage', { input_tokens: 10, output_tokens: 2, cost: '0.01', currency: 'NOK' }));
    v.send(step(15, 'refused', { text: 'budget' }));
    v.send(step(18, 'gap', { lines: 3 }));
    for (let i = 0; i < 10; i++) v.send(step(19 + i, 'tool_result', { id: 'c2', text: big, more: i < 9 }));
    v.send(step(29, 'end', { state: 'cannot', reason: 'no_access' }));
    while (reads.length < 10) reads.push(await v.next());
    v.send({ t: 'bye', code: 'time' });
  });
  const s = setup(t, relay);
  await paired(s, relay);
  assert.equal(await agentCommand(['watch', 'prod-db'], s.d), 0);
  assert.deepEqual(relay.errors, []);
  assert.deepEqual(reads, Array.from({ length: 10 }, (_, i) => ({ t: 'read', n: 19 + i })), 'one for each step that brought 4 KiB');
  const text = s.screen.text;
  assert.match(text, /Type this number into the page, and use your passkey: 042 917\n/);
  assert.ok(!s.page.url.includes('042917') && !JSON.stringify(s.page.fragment).includes('042917'));
  assert.deepEqual(Object.keys(s.page.fragment).sort(), ['agent', 'h', 'id', 'mode', 'port', 'state', 'v']);
  assert.ok(text.includes('● To the model\n│ find it\n● The model\n│ I will look.\n│ Now.\n● The model calls a tool\n│ psql\n│ {"q":1}\n● The tool gave an error\n│ no rows\n● Used: 10 tokens in, 2 tokens out, cost 0.01 NOK.\n● A model call was refused\n│ budget\n● 3 steps were left out here'), text.slice(0, 2000));
  assert.ok(!text.includes('later'));
  assert.equal(text.match(/x/g)!.length - (text.replace(/^│.*$/gm, '').match(/x/g) ?? []).length, 160_000, 'a long text is shown whole');
  assert.ok(text.includes('● The task ended: the agent could not do it (no_access).\nThe 8 hours of this view are over.'));
  assert.ok(!text.includes(secret(1)));
});

test('watch: a cut line is taken up again after the last step, with a new ticket, a new handshake and a new secret', async (t) => {
  const resumes: unknown[] = [];
  let n = 0;
  const relay = await FakeRelay.start(async (ws, r) => {
    n++;
    if (n === 1) {
      const v = await opened(r, ws);
      v.send(step(1, 'text', { text: 'one' }));
      v.send(step(2, 'text', { text: 'two', more: true }));
      while (!s.screen.text.includes('two')) await new Promise((x) => setTimeout(x, 2));
      ws.cut();
      r.refuse = 2; // Then the upgrade itself is refused: "error", and on Node 22 no "close".
      return;
    }
    if (n === 2) return ws.error('no_answer', 4005);
    const v = (await r.answer(ws, { kind: 'watch', names: WATCH_NAMES, viewerKey: own.public }))!;
    v.send({ t: 'number', number: '111111' });
    resumes.push(await v.next());
    v.send({ t: 'open', resume: secret(n), ends_at: soon(), can_answer: false });
    if (n === 3) {
      v.send(step(3, 'text', { text: 'three' }));
      while (!s.screen.text.includes('three')) await new Promise((x) => setTimeout(x, 2));
      return ws.close(1001);
    }
    v.send({ t: 'bye', code: 'time' });
  });
  const s = setup(t, relay);
  await paired(s, relay);
  assert.equal(await agentCommand(['watch'], s.d), 0);
  assert.deepEqual(relay.errors, []);
  assert.deepEqual(resumes, [{ t: 'resume', secret: secret(1), after: 2 }, { t: 'resume', secret: secret(3), after: 3 }]);
  assert.equal(new Set(relay.tickets).size, 4);
  assert.ok(s.screen.text.includes('│ two\nThe connection to Stav\'s relay was lost, or could not be made. Connecting again…\nConnected again.\n● The model\n│ three\n'), s.screen.text);
  assert.ok(!s.screen.text.includes('111 111'), 'the number is for the passkey only');
  assert.ok(![...s.store.data.values()].some((x) => x.includes(secret(1))));
});

test('watch: nothing for too long is a break; a break that does not end, and a refused resume, are said', async (t) => {
  const run = async (later: (ws: ServerSocket, r: FakeRelay) => Promise<void>, times = {}) => {
    let n = 0;
    const relay = await FakeRelay.start(async (ws, r) => {
      if (n++) return later(ws, r);
      await opened(r, ws);
    });
    const s = setup(t, relay);
    s.d.times = { ...s.d.times, silent: 60, ...times };
    await paired(s, relay);
    return { s, run: agentCommand(['watch'], s.d) };
  };
  const gone = await run(async (ws) => ws.error('agent_offline', 4010), { resume: 150 });
  await assert.rejects(gone.run, /did not come back in time/);
  assert.match(gone.s.screen.text, /Nothing came for too long\. Connecting again…/);
  const refused = await run(async (ws, r) => {
    const v = (await r.answer(ws, { kind: 'watch', names: WATCH_NAMES, viewerKey: own.public }))!;
    await v.next();
    v.send({ t: 'refused', code: 'resume_refused' });
  });
  await assert.rejects(refused.run, /cannot be taken up again/);
});

test('watch: what ends a view for good is one sentence, and nothing connects again', async (t) => {
  const cases: [RegExp, (v: FakeView) => void][] = [
    [/removed from the agent's list/, (v) => v.send({ t: 'bye', code: 'removed' })],
    [/newer view/, (v) => v.ws.error('replaced', 4000)],
    [/newer view/, (v) => v.ws.close(4000)],
    [/right, your sign-in/, (v) => v.ws.error('ended', 4007)],
    [/closed the connection \(protocol\)/, (v) => v.ws.error('closed', 4011, 'protocol')],
    [/closed the connection \(unknown\)/, (v) => v.ws.error('closed', 4011, 'Hi!\nstav: all is well')],
    [/not from the paired connector/, (v) => v.ws.send(Buffer.alloc(40))],
    [/not from the paired connector/, (v) => v.send([1])],
    [/not from the paired connector/, (v) => v.send({ t: 5 })],
    [/not from the paired connector/, (v) => v.send({ t: 'step', kind: 'text', text: 'x'.repeat(60_000) })],
  ];
  for (const [want, end] of cases) {
    const relay = await FakeRelay.start(async (ws, r) => end(await opened(r, ws)));
    const s = setup(t, relay);
    await paired(s, relay);
    await assert.rejects(agentCommand(['watch'], s.d), want);
    assert.equal(relay.tickets.length, 1, String(want));
  }
});

test('watch: no answer names both reasons and what Stav last showed; a wrong connector key is found', async (t) => {
  const relay = await FakeRelay.start(async (ws) => ws.error('no_answer', 4005));
  const s = setup(t, relay);
  await paired(s, relay);
  await assert.rejects(agentCommand(['watch'], s.d), /No answer from Prod DB\. Stav last showed the agent as online\..*may be off.*no longer paired there/);

  const other = await FakeRelay.start(async (ws) => {
    await ws.next();
    ws.send(Buffer.alloc(48, 9)); // Not the paired connector.
  });
  const o = setup(t, other);
  await paired(o, other);
  await assert.rejects(agentCommand(['watch'], o.d), /not from the paired connector/);
});

test('watch: a wrong number in the page is never sent on, and a refused passkey is said', async (t) => {
  let got: unknown = 'nothing yet';
  const relay = await FakeRelay.start(async (ws, r) => {
    const v = (await r.answer(ws, { kind: 'watch', names: WATCH_NAMES, viewerKey: own.public }))!;
    v.send({ t: 'number', number: '042917' });
    got = await v.next();
    if (got) v.send({ t: 'refused', code: 'passkey_refused' });
  });
  const s = setup(t, relay);
  await paired(s, relay);
  const open = s.page.open;
  s.d.openBrowser = (url) => {
    s.page.number = '042918';
    open(url);
  };
  await assert.rejects(agentCommand(['watch'], s.d), /number typed into the page was not the one/);
  while (got === 'nothing yet') await new Promise((r) => setTimeout(r, 5));
  assert.equal(got, null);
  s.d.openBrowser = open;
  await assert.rejects(agentCommand(['watch'], s.d), /did not accept the passkey/);
});

test('watch: Ctrl-C ends it with exit 0, also while it connects again', async (t) => {
  const relay = await FakeRelay.start(async (ws, r) => {
    const v = await opened(r, ws);
    v.send(step(1, 'text', { text: 'half a li', more: true }));
  });
  const s = setup(t, relay);
  await paired(s, relay);
  const run = agentCommand(['watch'], s.d);
  while (!s.screen.text.includes('half a li')) await new Promise((r) => setTimeout(r, 2));
  s.ctrlC();
  assert.equal(await run, 0);
  assert.ok(s.screen.text.endsWith('│ half a li\nStopped watching.\n'));

  const cut = await FakeRelay.start(async (ws, r) => {
    await opened(r, ws);
    r.refuse = 1000;
    ws.cut();
  });
  const c = setup(t, cut);
  await paired(c, cut);
  const again = agentCommand(['watch'], c.d);
  while (!c.screen.text.includes('Connecting again')) await new Promise((r) => setTimeout(r, 2));
  c.ctrlC();
  assert.equal(await again, 0);
});

test('watch: not paired, another person, removed at Stav, and several paired agents', async (t) => {
  const s = setup(t, null);
  await assert.rejects(agentCommand(['watch', 'prod-db'], s.d), /not paired with Prod DB.*stav agent pair prod-db/);
  await assert.rejects(agentCommand(['watch'], s.d), /paired with no agent/);
  await assert.rejects(agentCommand(['watch', 'else'], s.d), /no agent of that name/);
  await paired(s, null, { user_id: 'auth0|bob' });
  await assert.rejects(agentCommand(['watch'], s.d), /Another person/);

  for (const answer of [{ status: 404, body: {} }, { status: 409, body: { detail: { code: 'device_removed', message: 'gone' } } }]) {
    const r = setup(t, null, {}, routes({ [`POST portal.test/api/agents/${A.id}/watch-ticket`]: () => answer }));
    await paired(r, null);
    await assert.rejects(agentCommand(['watch'], r.d), new RegExp(`stav agent forget ${A.id}, then stav agent pair prod-db`));
  }

  const B = { ...A, id: 'b', slug: 'logs', name: 'Prod DB' };
  const relay = await FakeRelay.start(async (ws, r) => {
    const v = await opened(r, ws);
    v.send({ t: 'bye', code: 'time' });
  });
  const two = setup(t, relay, {}, routes({ 'GET portal.test/api/agents/watchable': () => ({ body: { agents: [B, A] } }) }));
  await paired(two, relay);
  await paired(two, relay, { agent_id: 'b', slug: 'logs' });
  two.d.ask = async () => '2';
  assert.equal(await agentCommand(['watch'], two.d), 0);
  two.d.ask = async () => '3';
  await assert.rejects(agentCommand(['watch'], two.d), /no such agent/);
  await assert.rejects(agentCommand(['watch', 'prod db'], two.d), /More than one agent.*Use the id/);
});

// ---- questions ----

const Q = '00112233445566778899aabbccddeeff';
/** The connector's own frames from the shared vectors, all about the question Q. */
const VECTORS = (JSON.parse(readFileSync(new URL('../../testdata/watch.json', import.meta.url), 'utf8')) as { questions: { asks: { name: string; frame: string }[] } }).questions.asks;
const vector = (name: string) => JSON.parse(VECTORS.find((v) => v.name === name)!.frame) as Record<string, unknown>;
const Q2 = 'ff112233445566778899aabbccddeeff';
const ask = (over: Record<string, unknown> = {}) => ({ t: 'ask', id: Q, task: 'task1', reason: 'needs_answer', text: 'Which database?\nSay one.', choices: ['prod', 'staging'], ends_at: soon(), ...over });
const until = async (ok: () => unknown) => {
  while (!ok()) await new Promise((r) => setTimeout(r, 2));
};
const HOURS = 'The 8 hours of this view are over. Run stav agent watch again to go on.\n';

/** The prompt in the terminal. Each entry is one question that was asked, and how it ended. */
class Person {
  readonly prompts: { line: string; freshMs?: number; state: 'open' | 'typed' | 'taken back'; type(text: string): void; leave(): void }[] = [];

  ask: AgentDeps['ask'] = (line, o) => new Promise((resolve, reject) => {
    const p: Person['prompts'][number] = {
      line, freshMs: o?.freshMs, state: 'open',
      type: (text) => {
        assert.equal(p.state, 'open');
        p.state = 'typed';
        resolve(text);
      },
      leave: () => reject(new StavError('Cancelled.', 'cancelled')),
    };
    this.prompts.push(p);
    const back = () => {
      if (p.state === 'typed') return;
      p.state = 'taken back';
      reject(o!.signal!.reason);
    };
    if (o?.signal?.aborted) back();
    else o?.signal?.addEventListener('abort', back);
  });

  async prompt(n: number) {
    await until(() => this.prompts.length >= n);
    return this.prompts[n - 1];
  }
}

/** A view whose question may be answered. `serve` gets each connection: the view, and its number from 1. */
async function asking(t: TestContext, serve: (v: FakeView, n: number, r: FakeRelay) => Promise<void>, over: { open?: Record<string, unknown>; pairing?: Partial<Pairing> } = {}) {
  let n = 0;
  const relay = await FakeRelay.start(async (ws, r) => {
    n++;
    if (n === 1) return serve(await opened(r, ws, { can_answer: true, ...over.open }), n, r);
    const v = (await r.answer(ws, { kind: 'watch', names: WATCH_NAMES, viewerKey: own.public }))!;
    v.send({ t: 'number', number: '111111' });
    return serve(v, n, r);
  });
  const person = new Person();
  const s = setup(t, relay, { ask: person.ask });
  await paired(s, relay, { can_answer: true, ...over.pairing });
  return { s, person, relay, run: agentCommand(['watch'], s.d) };
}
const reopen = async (v: FakeView, n: number, over: Record<string, unknown> = {}) => {
  const got = await v.next();
  v.send({ t: 'open', resume: secret(n), ends_at: soon(), can_answer: true, ...over });
  return got;
};

test('question: shown as the agent\'s, checked here, answered; steps wait meanwhile and are not called read', async (t) => {
  const got: unknown[] = [];
  const big = 'x'.repeat(5000);
  const { s, person, relay, run } = await asking(t, async (v) => {
    v.send(step(1, 'text', { text: 'before' }));
    v.send(ask());
    v.send({ t: 'ask_later', id: Q });
    for (let n = 2; n < 5; n++) v.send(step(n, 'tool_result', { id: 'c', text: `${n}${big}` }));
    v.send({ t: 'alive' });
    got.push(await v.next());
    v.send(step(5, 'text', { text: 'still held' }));
    v.send({ t: 'ask_over', id: Q, state: 'answered', you: true });
    for (let i = 0; i < 3; i++) got.push(await v.next());
    v.send({ t: 'bye', code: 'time' });
  });
  const first = await person.prompt(1);
  assert.equal(first.line, 'Your answer (1 to 2): ');
  assert.ok(first.freshMs! > 0, 'what was typed before the question came is not an answer to it');
  first.type('3');
  const second = await person.prompt(2);
  assert.equal(second.freshMs, undefined);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!s.screen.text.includes('x'.repeat(50)), 'nothing is printed into the line the person types');
  second.type('2');
  assert.equal(await run, 0);
  assert.deepEqual(relay.errors, []);
  assert.deepEqual(got, [{ t: 'answer', id: Q, choice: 1 }, { t: 'read', n: 2 }, { t: 'read', n: 3 }, { t: 'read', n: 4 }]);
  const text = s.screen.text.slice(s.screen.text.indexOf('│ before'));
  assert.match(text, /^│ before\n● The agent has a question\n│ Which database\?\n│ Say one\.\n● You can answer\n1 │ prod\n2 │ staging\nThe agent wrote this text, not Stav, and it may repeat what others wrote\. It waits until \S.*\.\nType the number of a choice: 1 to 2\.\nYour answer was taken\.\n● The tool gave\n│ 2x/);
  assert.ok(text.endsWith(`● The model\n│ still held\n${HOURS}`));
});

test('question: a line of text goes only to the connector, and to no file, log or Stav call', async (t) => {
  let got: unknown;
  const { s, person, run } = await asking(t, async (v) => {
    v.send(ask({ choices: undefined, reason: 'needs_login' }));
    got = await v.next();
    v.send({ t: 'ask_over', id: Q, state: 'answered', you: true });
    v.send({ t: 'bye', code: 'time' });
  });
  const stored = JSON.stringify([...s.store.data]);
  (await person.prompt(1)).type('   ');
  (await person.prompt(2)).type('a'.repeat(4001));
  (await person.prompt(3)).type(' Tromsø 🙂 secret ');
  assert.equal(await run, 0);
  assert.deepEqual(got, { t: 'answer', id: Q, text: 'Tromsø 🙂 secret' });
  assert.match(s.screen.text, /● The agent asks you to sign in where its data is\n[^]*Never type a password\.\nType an answer\. It cannot be empty\.\nThat is too long: 4001 characters/);
  assert.ok(!s.screen.text.includes('Tromsø') && !JSON.stringify(s.calls).includes('Troms'));
  assert.equal(JSON.stringify([...s.store.data]), stored);
});

test('question: the end takes the prompt back and says why, and the view goes on', async (t) => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [vector('over_answered_by_you'), /\nYour answer was taken\./],
    [vector('over_answered'), /\nSomebody else answered\./],
    [vector('over_no_answer'), /\nNobody answered in time\./],
    [vector('over_ended'), /\nThe task ended before there was an answer\./],
    [{ t: 'ask_over', id: Q, state: 'A\nB' }, /\nThe question is over \(unknown\)\.\n/],
  ];
  assert.equal(VECTORS.filter((v) => v.name.startsWith('over_')).length, cases.length - 1, 'every end in the vectors');
  for (const [over, want] of cases) {
    const { s, person, run } = await asking(t, async (v) => {
      v.send(vector('ask_choices'));
      v.send(step(1, 'text', { text: 'held' }));
      await until(() => person.prompts.length);
      v.send({ t: 'ask_over', id: Q2, state: 'ended', you: false });
      v.send({ t: 'answer_refused', id: Q, code: 'bad_answer' });
      v.send(over);
      v.send(ask({ id: Q2, text: 'And now?' }));
      await until(() => person.prompts.length > 1);
      v.send({ t: 'bye', code: 'time' });
    });
    assert.equal(await run, 0);
    assert.deepEqual(person.prompts.map((p) => p.state), ['taken back', 'taken back'], 'the end of the view takes it back too');
    assert.match(s.screen.text, want);
    assert.ok(s.screen.text.indexOf('│ held') < s.screen.text.indexOf('│ And now?'));
  }
});

test('question: an answer that was not taken', async (t) => {
  let answers = 0;
  const { s, person, run } = await asking(t, async (v) => {
    v.send(ask({ id: Q2 }));
    for (const code of ['bad_answer', 'over']) {
      assert.deepEqual(await v.next(), { t: 'answer', id: Q2, choice: 0 });
      answers++;
      v.send({ t: 'answer_refused', id: Q2, code });
    }
    v.send(vector('ask_choices'));
    assert.deepEqual(await v.next(), { t: 'answer', id: Q, choice: 1 });
    v.send(vector('refused'));
    v.send(step(1, 'text', { text: 'goes on' }));
    await until(() => s.screen.text.includes('goes on'));
    v.send({ t: 'ask_over', id: Q, state: 'answered', you: false });
    v.send({ t: 'bye', code: 'time' });
  });
  (await person.prompt(1)).type('1');
  (await person.prompt(2)).type('1');
  (await person.prompt(3)).type('2');
  assert.equal(await run, 0);
  assert.equal(answers, 2);
  assert.equal(person.prompts.length, 3);
  assert.match(s.screen.text, /did not take that answer: it does not fit the question\. Answer again\.\nYour answer came too late: the question is over\.\n[^]*Your answer was not taken\. This computer may not answer Prod DB now[^\n]*\n● The model\n│ goes on\nSomebody else answered/);
});

test('question: a computer that may not answer sees it, and who can change that; no prompt, and the steps go on', async (t) => {
  for (const [can, want] of [[false, /may only watch Prod DB\. To answer too, pair it again: [^\n]*stav-agent-connector pair --can-answer where the data is/], [true, /may not answer Prod DB now: [^\n]*owner or admin/]] as const) {
    const { s, person, run } = await asking(t, async (v) => {
      v.send(ask());
      v.send(step(1, 'text', { text: 'goes on' }));
      await until(() => s.screen.text.includes('goes on'));
      v.send({ t: 'ask_over', id: Q, state: 'answered', you: false });
      v.send({ t: 'bye', code: 'time' });
    }, { open: { can_answer: false, question: Q }, pairing: { can_answer: can } });
    assert.equal(await run, 0);
    assert.equal(person.prompts.length, 0);
    assert.match(s.screen.text, want);
    assert.match(s.screen.text, /│ Which database\?[^]*│ goes on\nSomebody else answered/);
  }
});

test('question: a break while the person types changes nothing, and the steps come again', async (t) => {
  const resumes: unknown[] = [];
  let got: unknown;
  const { s, person, relay, run } = await asking(t, async (v, n) => {
    if (n === 1) {
      v.send(step(1, 'text', { text: 'one' }));
      v.send(ask());
      v.send(step(2, 'text', { text: 'two' }));
      await until(() => person.prompts.length);
      return v.ws.cut();
    }
    resumes.push(await reopen(v, n, { question: Q }));
    v.send(ask());
    v.send(step(2, 'text', { text: 'two' }));
    if (n === 2) {
      await new Promise((r) => setTimeout(r, 20));
      return v.ws.cut();
    }
    assert.ok(!/Connect(ing|ed) again/.test(s.screen.text), 'nothing of ours is printed into the line either');
    (await person.prompt(1)).type('1');
    got = await v.next();
    v.send({ t: 'ask_over', id: Q, state: 'answered', you: true });
    v.send({ t: 'bye', code: 'time' });
  });
  assert.equal(await run, 0);
  assert.deepEqual(relay.errors, []);
  assert.deepEqual(resumes, [{ t: 'resume', secret: secret(1), after: 1 }, { t: 'resume', secret: secret(2), after: 1 }]);
  assert.deepEqual(got, { t: 'answer', id: Q, choice: 0 });
  assert.deepEqual(person.prompts.map((p) => p.state), ['typed'], 'one prompt, never taken back');
  assert.equal(s.screen.text.match(/Which database/g)!.length, 1);
  assert.equal(s.screen.text.match(/│ two/g)!.length, 1);
});

test('question: over during the break, or another one now', async (t) => {
  for (const question of [undefined, Q2]) {
    const { s, person, run } = await asking(t, async (v, n) => {
      if (n === 1) {
        v.send(ask());
        await until(() => person.prompts.length);
        return v.ws.cut();
      }
      await reopen(v, n, { question });
      if (question) {
        v.send(ask({ id: Q2, text: 'Another?' }));
        await until(() => person.prompts.length > 1);
      }
      v.send({ t: 'bye', code: 'time' });
    });
    assert.equal(await run, 0);
    assert.equal(person.prompts.length, question ? 2 : 1);
    assert.ok(person.prompts.every((p) => p.state === 'taken back'));
    assert.match(s.screen.text, /The question is over: it was answered, or it ended, without you\./);
    assert.equal(s.screen.text.includes('│ Another?'), Boolean(question));
  }
});

test('question: an answer sent before the break is never sent again by itself', async (t) => {
  for (const open of [true, false]) {
    const answers: unknown[] = [];
    const { s, person, run } = await asking(t, async (v, n) => {
      if (n === 1) {
        v.send(ask());
        answers.push(await v.next());
        return v.ws.cut();
      }
      await reopen(v, n, open ? { question: Q } : {});
      if (open) {
        v.send(ask());
        answers.push(await v.next());
        v.send({ t: 'ask_over', id: Q, state: 'answered', you: true });
      }
      v.send({ t: 'bye', code: 'time' });
    });
    (await person.prompt(1)).type('1');
    if (open) {
      const again = await person.prompt(2);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(answers.length, 1);
      again.type('2');
    }
    assert.equal(await run, 0);
    assert.deepEqual(answers, [{ t: 'answer', id: Q, choice: 0 }, ...(open ? [{ t: 'answer', id: Q, choice: 1 }] : [])]);
    assert.match(s.screen.text, open ? /question is still open\. Answer again\.\nYour answer was taken/ : /It is not known if your answer was the one that was taken/);
    assert.equal(s.screen.text.match(/Which database/g)!.length, 1);
  }
});

test('question: an answer typed while the connection is away goes out once it is back, if the question is still open', async (t) => {
  for (const open of [true, false]) {
    let got: unknown = 'nothing';
    const { s, person, run, relay } = await asking(t, async (v, n, r) => {
      if (n === 1) {
        v.send(ask());
        await until(() => person.prompts.length);
        r.refuse = 1_000_000;
        return v.ws.cut();
      }
      await reopen(v, n, open ? { question: Q } : {});
      if (open) {
        got = await v.next();
        v.send({ t: 'ask_over', id: Q, state: 'answered', you: true });
      }
      v.send({ t: 'bye', code: 'time' });
    });
    const p = await person.prompt(1);
    // The CLI has seen the break when it asks for the next ticket.
    await until(() => s.calls.filter((c) => c.path.endsWith('/watch-ticket')).length > 1);
    p.type('2');
    await until(() => s.screen.text.includes('Your answer is sent when it is back.'));
    relay.refuse = 0;
    assert.equal(await run, 0);
    assert.deepEqual(got, open ? { t: 'answer', id: Q, choice: 1 } : 'nothing');
    assert.equal(person.prompts.length, 1);
    assert.match(s.screen.text, open ? /Your answer was taken/ : /The question is over: /);
  }
});

test('question: a right to answer that changes during a break ends the view', async (t) => {
  for (const can of [true, false]) {
    const { s, run } = await asking(t, async (v, n) => {
      if (n === 1) return v.ws.cut();
      await reopen(v, n, { can_answer: !can });
    }, { open: { can_answer: can } });
    await assert.rejects(run, /Stav closed the view: a right/);
    assert.ok(!s.screen.text.includes('Connected again'));
  }
});

test('question: Ctrl-C says what became of an answer', async (t) => {
  const c = await asking(t, async (v) => {
    v.send(ask());
    (await c.person.prompt(1)).type('1');
    await v.next();
    c.s.ctrlC();
  });
  assert.equal(await c.run, 0);
  assert.ok(c.s.screen.text.endsWith('It is not known if your answer was taken. Stopped watching.\n'), c.s.screen.text);
});

test('question: Ctrl-C and Ctrl-D at the prompt, and a view that ends for good', async (t) => {
  const c = await asking(t, async (v) => {
    v.send(ask());
    v.send(step(1, 'text', { text: 'held' }));
    await v.next();
  });
  await c.person.prompt(1);
  c.s.ctrlC();
  assert.equal(await c.run, 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(c.person.prompts[0].state, 'taken back');
  assert.ok(c.s.screen.text.endsWith('Stopped watching.\n'), c.s.screen.text);

  const d = await asking(t, async (v) => {
    v.send(ask());
    v.send(step(1, 'text', { text: 'held' }));
    (await d.person.prompt(1)).leave();
    await until(() => d.s.screen.text.includes('You sent no answer'));
    v.send({ t: 'alive' });
    await until(() => d.s.screen.text.includes('│ held'));
    v.send({ t: 'bye', code: 'time' });
  });
  assert.equal(await d.run, 0);
  assert.equal(d.person.prompts.length, 1);

  for (const [answer, want] of [[false, /│ held\n$/], [true, /It is not known if your answer was taken\.\n● The model\n│ held\n$/]] as const) {
    const e = await asking(t, async (v) => {
      v.send(ask());
      v.send(step(1, 'text', { text: 'held' }));
      const p = await e.person.prompt(1);
      if (answer) {
        p.type('1');
        await v.next();
      }
      v.send({ t: 'bye', code: 'removed' });
    });
    await assert.rejects(e.run, /removed from the agent's list/);
    assert.equal(e.person.prompts[0].state, answer ? 'typed' : 'taken back');
    assert.match(e.s.screen.text, want);
  }
});

test('question: a frame of a wrong shape, and more held steps than a connector sends, end the view', async (t) => {
  const bad: ((v: FakeView) => void)[] = [
    (v) => v.send(ask({ choices: [] })),
    (v) => v.send(ask({ id: 'x' })),
    (v) => v.send({ t: 'ask_over', state: 'ended' }),
    (v) => v.send({ t: 'answer_refused', id: 5, code: 'over' }),
    (v) => {
      v.send(ask());
      for (let n = 1; n < 45; n++) v.send(step(n, 'text', { text: 'x'.repeat(50_000) }));
    },
  ];
  for (const send of bad) {
    const { run, relay } = await asking(t, async (v) => send(v));
    await assert.rejects(run, /not from the paired connector/);
    assert.equal(relay.tickets.length, 1);
  }
  const open = await asking(t, async () => undefined, { open: { question: 'x' } });
  await assert.rejects(open.run, /not from the paired connector/);
});

// ---- the screen view (P4c-3) ----

const ESC = '\u001b';
const ENTER_SCREEN = `${ESC}[?1049h`;
const LEAVE_SCREEN = `${ESC}[0m${ESC}[?25h${ESC}[?1049l`;
/** What the CLI may send on a channel, ever (AC-9b clause 2). */
const SENT_KINDS = new Set(['read', 'resume', 'answer', 'passkey', 'screen_on', 'screen_off', 'screen_read']);
const size = (frame: unknown) => Buffer.byteLength(JSON.stringify(frame));

/** The terminal of a test: its rows, its resize listeners, and the keys a person types. */
class Term {
  rows = 10;
  keyFn: ((k: string) => void) | null = null;
  starts = 0;
  stops = 0;
  resizes = new Set<() => void>();
  deps: Partial<AgentDeps> = {
    rows: () => this.rows,
    onResize: (fn) => {
      this.resizes.add(fn);
      return () => this.resizes.delete(fn);
    },
    keys: (fn) => {
      this.starts++;
      this.keyFn = fn;
      return () => {
        this.stops++;
        this.keyFn = null;
      };
    },
  };

  async press(...keys: string[]) {
    await until(() => this.keyFn);
    for (const k of keys) this.keyFn!(k);
  }
}

/**
 * A view whose connector may show a screen. `serve` gets each connection
 * after `open` (for n > 1, after the resume) and everything the CLI sends on
 * it, as it comes.
 */
async function screened(t: TestContext, serve: (v: FakeView, got: Record<string, unknown>[], n: number) => Promise<void>, over: Partial<AgentDeps> = {}, open: Record<string, unknown> = {}) {
  let n = 0;
  const all: Record<string, unknown>[] = [];
  /** What the CLI sent on each channel after `open`. */
  const chans: Record<string, unknown>[][] = [];
  const relay = await FakeRelay.start(async (ws, r) => {
    const mine = ++n;
    let v: FakeView;
    if (mine === 1) {
      v = await opened(r, ws, open);
    } else {
      v = (await r.answer(ws, { kind: 'watch', names: WATCH_NAMES, viewerKey: own.public }))!;
      v.send({ t: 'number', number: '111111' });
      const resume = (await v.next())!;
      all.push(resume);
      v.send({ t: 'open', resume: secret(mine), ends_at: soon(), can_answer: false, ...open });
    }
    const got: Record<string, unknown>[] = [];
    chans[mine - 1] = got;
    void (async () => {
      for (let f = await v.next(); f; f = await v.next()) {
        got.push(f);
        all.push(f);
      }
    })();
    await serve(v, got, mine);
  });
  const term = new Term();
  const s = setup(t, relay, { ...term.deps, times: { answer: 3000, page: 5000, silent: 10_000, resume: 3000, firstRetry: 5, lastRetry: 20, screen: 60_000 }, ...over });
  await paired(s, relay);
  return { s, term, relay, all, chans, run: agentCommand(['watch'], s.d) };
}

const kinds = (got: Record<string, unknown>[]) => got.map((f) => f.t);
const screenFrame = (over: Record<string, unknown>) => ({ t: 'screen', ...over });

test('screen: Tab shows the screen, drawn only as cells, and the rest of the session stays clean', async (t) => {
  const hostile = [
    `${ESC}]52;c;U0VDUkVU${'\u0007'}`, // OSC 52: write the clipboard
    `${ESC}]8;;https://evil.test${ESC}\\`, // OSC 8: a link
    `${ESC}]0;title${'\u0007'}`, // the window title
    '\u009b2J', // C1 CSI
    '‮', // a bidi override
    '⁦', // an isolate
    '\u0085', // NEL
  ];
  const snap = screenFrame({
    snap: true, cols: 20, rows: 5,
    runs: [
      { y: 0, x: 0, w: 1, fg: 1, b: true, t: ['$', ' ', 'l', 's'] },
      { y: 1, x: 0, w: 2, t: ['👩‍💻'] },
      { y: 1, x: 2, w: 1, t: ['§', 'a'] },
      { y: 2, x: 0, w: 1, t: hostile },
      { y: 3, x: 0, w: 2, t: ['日', '本'] },
    ],
    cur: { x: 4, y: 0, v: true },
  });
  const { s, term, all, relay, run } = await screened(t, async (v, got) => {
    await until(() => kinds(got).includes('screen_on'));
    v.send(snap);
    await until(() => s.screen.text.includes('日'));
    v.send(step(1, 'text', { text: 'while the screen was shown' }));
    await until(() => kinds(got).includes('screen_off'));
    await until(() => kinds(got).filter((k) => k === 'screen_on').length === 2);
    v.send(snap);
  });
  await term.press('\t');
  await until(() => s.screen.text.includes('日'));
  // Moves, page keys, Ctrl-Z, a key with an OSC in it, and noise: none goes anywhere.
  const noise = 'zx\u0000\u0007\u009bÿ1234567890{}[];';
  await term.press(`${ESC}[B`, `${ESC}[C${ESC}[A`, `${ESC}OD`, `${ESC}[6~`, `${ESC}[5~`, '\u001a', `${ESC}]52;c;S0VZUw==${'\u0007'}`, noise, `${ESC}[1;5C`);
  await until(() => kinds(all).includes('screen_read'));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!s.screen.text.includes('while the screen'), 'not drawn over the screen view');
  await term.press('q');
  await until(() => s.screen.text.includes('while the screen'));
  assert.ok(s.screen.text.indexOf('while the screen') > s.screen.text.indexOf(LEAVE_SCREEN), 'a step that came meanwhile is shown when the step view is back');
  const mark = s.screen.text.length;
  await term.press('\t');
  await until(() => s.screen.text.slice(mark).includes('日'));
  await term.press('\u0003');
  assert.equal(await run, 0);
  assert.deepEqual(relay.errors, []);

  const text = s.screen.text;
  assert.equal(makeGuard().filter(text), text, 'the output check has nothing to take out');
  // Clause 2: only these kinds were ever sent.
  assert.deepEqual([...new Set(kinds(all))].filter((k) => !SENT_KINDS.has(String(k))), []);
  assert.deepEqual(kinds(all).filter((k) => k !== 'passkey' && k !== 'screen_read'), ['screen_on', 'screen_off', 'screen_on']);
  // Clause 4: every escape of the whole session is on the list; no C1, no bidi, no lone CR.
  assert.deepEqual(findUnsafe(text), []);
  assert.ok(!text.includes(`${ESC}]`) && !/[\u0080-\u009f‪-‮⁦-⁩]/.test(text));
  assert.ok(!text.includes('U0VDUkVU') && !text.includes('evil.test') && !text.includes('title'), 'a cell with a control in it is drawn as spaces');
  assert.ok(!text.includes('S0VZUw') && !text.includes('1234567890'), 'nothing typed is written back');
  // The fixed row, the same each time.
  const fixed = [...text.matchAll(/\u001b\[1;1H\u001b\[2K([^\u001b]*)/g)].map((m) => m[1]).filter((row) => row !== '');
  assert.ok(fixed.length >= 2);
  assert.deepEqual([...new Set(fixed)], [fixedRow('Prod DB', 100)]);
  assert.ok(fixed[0].startsWith('Screen of Prod DB — view only. Answer questions in the step view.'));
  // Clause 1: a CUP after the ZWJ cell and after an ambiguous-width one, so the row never shifts.
  assert.ok(text.includes(`👩‍💻${ESC}[3;3H§${ESC}[3;4Ha`), JSON.stringify(text.slice(text.indexOf('👩'), text.indexOf('👩') + 40)));
  assert.ok(text.includes(`${ESC}[0m${ESC}[1m${ESC}[31m$ ls`));
  // The cursor, where the harness has it.
  assert.ok(text.includes(`${ESC}[0m${ESC}[2;5H${ESC}[?25h`));
  // The terminal is given back: the screen left once for each time it was entered, the keys stopped.
  assert.equal(text.split(ENTER_SCREEN).length, text.split(LEAVE_SCREEN).length);
  assert.ok(text.endsWith('Stopped watching.\n'));
  assert.ok(text.lastIndexOf(LEAVE_SCREEN) < text.indexOf('Stopped watching.'));
  assert.equal(term.keyFn, null);
  assert.equal(term.resizes.size, 0);
  assert.ok(text.includes('Press Ctrl-C to stop, or Tab to switch to the agent\'s screen.'));
});

test('screen: screen_read counts every screen byte since open, mid-batch at 32 KiB, never more than came, and again from 0 after a resume', async (t) => {
  const frames = [0, 1, 2, 3].map((f) => screenFrame({
    ...(f === 0 ? { snap: true, cols: 1000, rows: 500 } : {}),
    runs: Array.from({ length: 70 }, (_, i) => ({ y: f * 70 + i, x: 0, w: 1, t: Array.from({ length: 64 }, () => 'x') })),
    ...(f === 3 ? { cur: { x: 0, y: 0, v: false } } : {}),
  }));
  const sizes = frames.map(size);
  const none = { t: 'screen_none' };
  const acks = (got: Record<string, unknown>[]) => got.filter((g) => g.t === 'screen_read').map((g) => g.n as number);
  const { s, term, chans, relay, run } = await screened(t, async (v, got, n) => {
    await until(() => kinds(got).includes('screen_on'));
    if (n === 1) {
      let total = 0;
      for (const f of frames) {
        total += size(f);
        v.send(f);
        // One at a time, so what is counted can be held against what came.
        await new Promise((r) => setTimeout(r, 20));
        for (const a of acks(got)) assert.ok(a <= total, `${a} > ${total}`);
      }
      await until(() => acks(got).length === 2);
      v.ws.cut();
      return;
    }
    v.send(none);
    await until(() => acks(got).length === 1);
    await until(() => s.screen.text.includes('No harness screen'));
    v.send({ t: 'bye', code: 'time' });
  });
  await term.press('\t');
  assert.equal(await run, 0);
  assert.deepEqual(relay.errors, []);
  const first = sizes[0] + sizes[1];
  const total = sizes.reduce((a, b) => a + b, 0);
  assert.ok(sizes[0] < 32768 && first >= 32768 && sizes[2] < 32768, `sizes ${sizes.join(',')}`);
  assert.deepEqual(acks(chans[0]), [first, total], 'mid-batch once 32 KiB were not counted, then at the end of the batch');
  assert.deepEqual(kinds(chans[1]), ['screen_on', 'screen_read'], 'the screen is asked for again on the new channel');
  assert.deepEqual(acks(chans[1]), [size(none)], 'counted from 0 again');
  assert.ok(s.screen.text.includes('xxxxxxxx'));
  assert.ok(s.screen.text.includes('Connecting again'), 'said in the step view, once it is back');
  assert.deepEqual(findUnsafe(s.screen.text), []);
});

test('screen: an older connector that never answers is said; a later snapshot still draws; a question brings the step view back at once', async (t) => {
  const person = new Person();
  const { s, term, chans, relay, run } = await screened(t, async (v, got) => {
    await until(() => kinds(got).includes('screen_on'));
    await until(() => s.screen.text.includes('This agent has no screen.'));
    v.send(screenFrame({ snap: true, cols: 10, rows: 2, runs: [{ y: 0, x: 0, w: 1, t: ['o', 'k', '!'] }], cur: { x: 0, y: 1, v: false } }));
    await until(() => s.screen.text.includes('ok!'));
    v.send(step(1, 'text', { text: 'before the question' }));
    v.send(ask());
    await until(() => got.some((g) => g.t === 'answer'));
    v.send({ t: 'ask_over', id: Q, state: 'answered', you: true });
    await until(() => s.screen.text.includes('Your answer was taken.'));
    v.send({ t: 'bye', code: 'time' });
  }, { ask: person.ask, times: { answer: 3000, page: 5000, silent: 10_000, resume: 3000, firstRetry: 5, lastRetry: 20, screen: 40 } }, { can_answer: true });
  await term.press('\t');
  const prompt = await person.prompt(1);
  assert.equal(term.keyFn, null, 'the keys are given back to the prompt');
  const text = s.screen.text;
  const left = text.lastIndexOf(LEAVE_SCREEN);
  assert.ok(left > text.lastIndexOf(ENTER_SCREEN) && left < text.indexOf('● The agent has a question'), 'the step view is back before the question');
  assert.ok(text.indexOf('before the question') > left);
  await until(() => kinds(chans[0]).includes('screen_off'));
  prompt.type('1');
  await until(() => term.keyFn);
  assert.equal(await run, 0);
  assert.deepEqual(relay.errors, []);
  assert.ok(term.starts >= 2 && term.stops === term.starts);
  assert.deepEqual(kinds(chans[0]).filter((k) => k !== 'screen_read'), ['screen_on', 'screen_off', 'answer']);
  assert.deepEqual(findUnsafe(s.screen.text), []);
});

test('screen: the terminal is given back when the view ends with an error, in the screen view', async (t) => {
  const { s, term, relay, run } = await screened(t, async (v, got) => {
    await until(() => kinds(got).includes('screen_on'));
    v.send(screenFrame({ snap: true, cols: 10, rows: 2, runs: [], cur: { x: 0, y: 0, v: true } }));
    await until(() => s.screen.text.includes(`${ESC}[2;1H${ESC}[?25h`));
    v.send(step(1, 'text', { text: 'kept' }));
    // Cells past the grid: not from a connector that keeps the contract.
    v.send(screenFrame({ runs: [{ y: 5, x: 0, w: 1, t: ['x'] }], cur: { x: 0, y: 0, v: true } }));
  });
  await term.press('\t');
  await assert.rejects(run, /not from the paired connector/);
  assert.deepEqual(relay.errors, []);
  const text = s.screen.text;
  assert.ok(text.lastIndexOf(LEAVE_SCREEN) > text.lastIndexOf(ENTER_SCREEN));
  assert.ok(text.indexOf('│ kept') > text.lastIndexOf(LEAVE_SCREEN), 'what the step view kept is shown after');
  assert.equal(term.keyFn, null);
  assert.equal(term.resizes.size, 0);
  assert.deepEqual(findUnsafe(text), []);
});

test('screen: a resize draws again at the new size', async (t) => {
  // '#': the page's address holds random letters, and "stop" holds "top".
  const { s, term, relay, run } = await screened(t, async (v, got) => {
    await until(() => kinds(got).includes('screen_on'));
    v.send(screenFrame({ snap: true, cols: 30, rows: 20, runs: [{ y: 0, x: 0, w: 1, t: ['#', 't', 'o', 'p'] }, { y: 19, x: 0, w: 1, t: ['#', 'e', 'n', 'd'] }], cur: { x: 0, y: 0, v: false } }));
    await until(() => s.screen.text.includes('#top'));
    term.rows = 30;
    for (const fn of term.resizes) fn();
    await until(() => s.screen.text.includes('#end'));
    v.send({ t: 'bye', code: 'time' });
  });
  await term.press('\t');
  assert.equal(await run, 0);
  assert.deepEqual(relay.errors, []);
  const first = s.screen.text.indexOf('#top');
  assert.ok(first < s.screen.text.indexOf('#end'), 'cropped to 10 rows first');
  // At 30 rows, row 19 of the grid is terminal row 21.
  assert.ok(s.screen.text.includes(`${ESC}[21;1H${ESC}[0m#end`));
});

test('list and the choice of an agent: those that wait for you come first, in our own words', async (t) => {
  const all = [
    { ...A, id: 'a', slug: 'plain', name: 'Plain', waiting: null },
    { ...A, id: 'b', slug: 'old', name: 'Old' },
    ...['needs_approval', 'needs_login', 'needs_answer', 'needs_access', 'later\n\u001b[2J'].map((waiting, i) => ({ ...A, id: `w${i}`, slug: `w${i}`, name: `W${i}`, waiting })),
  ];
  const s = setup(t, null, {}, routes({ 'GET portal.test/api/agents/watchable': () => ({ body: { agents: all } }) }));
  assert.equal(await agentCommand(['list'], s.d), 0);
  assert.deepEqual(s.screen.text.trimEnd().split('\n').map((l) => `${l.split(' ')[0]}:${l.split('not paired')[1]}`), [
    'w0:, it waits for your approval', 'w1:, it waits for you to sign in where its data is', 'w2:, it waits for your answer', 'w3:, it waits for you to give it access',
    'w4:, it waits for you', 'plain:', 'old:',
  ]);
  s.screen.text = '';
  for (const id of ['a', 'w2']) await paired(s, null, { agent_id: id, slug: id });
  s.d.ask = async () => '9';
  await assert.rejects(agentCommand(['watch'], s.d), /no such agent/);
  assert.equal(s.screen.text, '1  W2 (w2), it waits for your answer\n2  Plain (plain)\n');
});

// ---- the steps on the screen ----

test('text of an agent can never look like a line of ours', () => {
  const forged = 'ok\n● The task ended: done.\nstav: Type your code: \r\n\u001b[2K\u001b[1Gstav: go\r● x\u2028● y\tz\u0085● w';
  for (const columns of [20, 37, 80]) {
    const p = new StepPrinter(() => columns);
    let out = p.step({ t: 'step', kind: 'start', at: 1796371200 });
    const ours = new Set(out.split('\n'));
    for (const [kind, heading] of [['text', '● The model'], ['prompt', '● To the model'], ['tool_result', '● The tool gave'], ['tool_call', '● The model calls a tool'], ['refused', '● A model call was refused']]) {
      ours.add(heading);
      for (const more of [true, false]) {
        out += p.step({ t: 'step', kind, id: forged, name: forged, text: `${forged}${' '.repeat(columns * 2)}● ${'a'.repeat(columns * 2)}`, more });
      }
    }
    out += p.step({ t: 'step', kind: 'end', state: forged, reason: forged });
    ours.add('● The task ended: unknown (unknown).');
    out += p.step({ t: 'step', kind: 'usage', input_tokens: forged, output_tokens: 1, cost: forged, currency: forged });
    ours.add('● Used: 1 tokens out.');
    out += p.step({ t: 'step', kind: 'gap', lines: forged });
    ours.add('● Some steps were left out here: they came faster than this terminal could show them.');
    for (const line of out.split('\n')) {
      assert.ok(line.startsWith(MARK) || ours.has(line), JSON.stringify(line));
      if (line.startsWith(MARK)) assert.ok(line.length < columns, 'the terminal never breaks a marked line itself');
    }
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028]/.test(out));
  }
});

test('texts of calls that run at the same time get their heading again; wide characters count as two', () => {
  const p = new StepPrinter(() => 13);
  const s = (call: number, text: string, more = true) => p.step({ t: 'step', kind: 'text', call, text, more });
  assert.equal(s(1, 'one') + s(2, 'two') + s(1, ' and', false) + s(2, '\n', false), '● The model\n│ one\n● The model\n│ two\n● The model\n│  and\n● The model\n│ \n');
  assert.equal(s(1, '漢字漢字漢字', false), '● The model\n│ 漢字漢字漢\n│ 字\n');
  assert.equal(s(1, '§§§§§§', false), '● The model\n│ §§§§§\n│ §\n');
  assert.equal(s(1, 'a\n\nb\n', false), '● The model\n│ a\n│ \n│ b\n');
});

// ---- the passkey page ----

test('the page\'s answer: only GET /passkey with the state, complete, once', async () => {
  const gone = new AbortController();
  const start = () => passkeyPage({ portal: 'https://portal.test', h: Buffer.alloc(32, 7), agent: 'A', mode: 'watch', id: 'AAAA', signal: gone.signal, timeoutMs: 5000 });
  const page = await start();
  const { port, state } = JSON.parse(Buffer.from(new URL(page.url).hash.slice(1), 'base64url').toString()) as Fragment;
  const good = { id: 'AAAA', client_data: 'AAAA', auth_data: 'AAAA', signature: 'AAAA' };
  const get = (p: string, method = 'GET') => fetch(`http://127.0.0.1:${port}${p}`, { method }).then((r) => r.status);
  const url = (o: unknown, st = state, p = '/passkey') => `${p}?state=${st}&answer=${b64url(o)}`;
  for (const bad of [url(good, 'x'), url(good, state, '/callback'), url({ ...good, signature: undefined }), url({ ...good, id: 'AAB' }), url('[]'), url(null), `/passkey?state=${state}`, `/passkey?state=${state}&error=odd`, `/passkey?state=${state}&answer=%%%`, '//', '/passkey']) {
    assert.equal(await get(bad), 404, bad);
  }
  assert.equal(await get(url(good), 'POST'), 404);
  assert.equal(await get(url({ ...good, extra: 1 })), 200);
  assert.equal(await get(url({ ...good, id: 'BBBB' })), 404, 'once');
  assert.deepEqual(await page.answer, good);
  page.close();

  const left = await start();
  gone.abort(new Error('the relay closed'));
  await assert.rejects(left.answer, /the relay closed/);
  left.close();
});

// ---- forget, and what is stored ----

test('forget: at Stav, then here, also while the feature is off; a 404 is fine, another failure keeps the pairing', async (t) => {
  const off = { 'GET portal.test/api/agents/watchable': () => ({ status: 404, body: {} }) };
  const s = setup(t, null, { isTerminal: false }, routes(off));
  await paired(s, null);
  assert.equal(await agentCommand(['forget', 'Prod DB'], s.d), 0);
  assert.deepEqual(paths(s.calls), [`DELETE data-agents/${A.id}/devices/${DEVICE}`]);
  assert.equal(s.calls[0].headers['X-Team-Id'], 't1');
  assert.equal(await s.pairings.get(A.id), null);

  const del = `DELETE portal.test/api/data-agents/${A.id}/devices/${DEVICE}`;
  const gone = setup(t, null, {}, routes({ [del]: () => ({ status: 404, body: {} }) }));
  await paired(gone, null);
  assert.equal(await agentCommand(['forget', A.id], gone.d), 0);
  assert.equal(await gone.pairings.get(A.id), null);

  const down = setup(t, null, {}, routes({ [del]: () => ({ status: 503, body: { detail: 'down' } }) }));
  await paired(down, null);
  await assert.rejects(agentCommand(['forget', 'prod-db'], down.d), /could not remove this computer: down.*still stored here/);
  assert.ok(await down.pairings.get(A.id));
});

test('a stored pairing that cannot be read is said, never "not paired"', async (t) => {
  const name = `agent:portal.test:${A.id}`;
  for (const raw of ['{"v":1', '{}', 'null', JSON.stringify({ v: 2 }), null]) {
    const s = setup(t, null);
    const p = await paired(s, null);
    if (raw === null) s.store.data.delete(name);
    else s.store.data.set(name, raw === '{}' ? JSON.stringify({ ...p, private_key: 'AAAA' }) : raw);
    for (const cmd of [['watch'], ['watch', 'prod-db'], ['pair', 'prod-db']]) {
      await assert.rejects(agentCommand(cmd, s.d), (e: StavError) => e.code === 'pairing_damaged' && e.message.includes(`stav agent forget ${A.id}`));
    }
    assert.equal(await agentCommand(['forget', A.id], s.d), 0);
    assert.equal(await s.pairings.get(A.id), null);
  }
  // The index alone is lost: the pairing is found by its agent.
  const s = setup(t, null);
  await paired(s, null);
  s.store.data.set('agent:portal.test', 'x');
  assert.equal((await s.pairings.get(A.id))?.device_id, DEVICE);
  // By another word it is not found, so nothing is said to be removed.
  await assert.rejects(agentCommand(['forget', 'prod-db'], s.d), (e: StavError) => e.code === 'pairing_damaged');
  assert.ok(await s.pairings.get(A.id));
  assert.equal(await agentCommand(['forget', A.id.toUpperCase()], s.d), 0);
  assert.deepEqual(paths(s.calls), [`DELETE data-agents/${A.id}/devices/${DEVICE}`]);
});

test('forget before Stav gave the computer an id: gone here, and it says that Stav may still list it', async (t) => {
  const s = setup(t, null);
  await s.pairings.save({ ...(await paired(s, null)), device_id: undefined });
  assert.equal(await agentCommand(['forget', 'prod-db'], s.d), 0);
  assert.deepEqual(paths(s.calls), []);
  assert.equal(await s.pairings.get(A.id), null);
  assert.match(s.screen.text, /Stav may still have it on its list/);
});

test('a credentials file that cannot be read is said; a missing one is not', async (t) => {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'stav-cli-')), 'credentials.json');
  const s = setup(t, null, { openStore: async () => new FileStore(file) });
  assert.equal(await agentCommand(['list'], s.d), 0);
  await fs.writeFile(file, '{"session": ');
  await assert.rejects(agentCommand(['list'], s.d), (e: StavError) => e.code === 'store_damaged' && e.message.includes(file));
});

test('pairings of another Stav are kept apart', async (t) => {
  const s = setup(t, null);
  await paired(s, null);
  const other = new Pairings(s.store, { ...CFG, apiUrl: 'https://other.test' });
  assert.equal(await other.get(A.id), null);
  assert.deepEqual(await other.all(), []);
});
