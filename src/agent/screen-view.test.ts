import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findUnsafe } from './output-guard.js';
import type { Channel, Frame } from './relay.js';
import { MAX_BACKLOG, ScreenView, type ScreenViewDeps } from './screen-view.js';
import { MARK } from './steps.js';

function rig(over: Partial<ScreenViewDeps> = {}) {
  const out: string[] = [];
  const sent: Frame[] = [];
  let interrupts = 0;
  let keyFn: ((k: string) => void) | null = null;
  const view = new ScreenView({
    write: async (text) => {
      out.push(text);
    },
    columns: () => 80,
    rows: () => 24,
    onResize: () => () => undefined,
    keys: (fn) => {
      keyFn = fn;
      return () => {
        keyFn = null;
      };
    },
    interrupt: () => interrupts++,
    closeLine: () => '',
    noScreenMs: 60_000,
    switchMs: 0,
    ...over,
  });
  const channel = { send: (f: Frame) => sent.push(f) } as unknown as Channel;
  view.connected(channel);
  view.startKeys();
  return { view, out, sent, interrupts: () => interrupts, press: (k: string) => keyFn!(k), keys: () => keyFn };
}

test('screen view: random keys send nothing but screen_on and screen_off, and nothing typed is written', () => {
  const r = rig();
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const pool = ['\t', 'q', '\u001b', '[', ']', 'O', 'A', '5', '~', ';', '\u0007', '\u009b', '\u001a', 'Z', '\u0000', 'ÿ', 'k'];
  for (let i = 0; i < 3000; i++) {
    let chunk = '';
    for (let j = rand() % 12; j >= 0; j--) chunk += pool[rand() % pool.length];
    r.press(chunk);
  }
  assert.ok(r.sent.length > 10);
  assert.deepEqual([...new Set(r.sent.map((f) => f.t))].sort(), ['screen_off', 'screen_on']);
  // On and off take turns: never two screen_on without a screen_off between.
  r.sent.forEach((f, i) => assert.equal(f.t, i % 2 ? 'screen_off' : 'screen_on'));
  assert.equal(r.interrupts(), 0);
  const text = r.out.join('');
  assert.deepEqual(findUnsafe(text), []);
  assert.ok(!/[Zk]/.test(text.replace(/Screen of|Waiting for the screen|step view|view only|Answer questions|Tab or q/g, '')), 'no key is echoed');
  // Ctrl-C anywhere in a chunk is the interrupt, at once.
  r.press('xx\u0003\t');
  assert.equal(r.interrupts(), 1);
});

test('screen view: Ctrl-C right after an ESC is still the interrupt', () => {
  for (const chunk of ['\u001b\u0003', 'q\u001b\u0003', '\u001b[\u0003', '\t\u001b\u0003', '\u001b[1;\u0003']) {
    const r = rig();
    r.press(chunk);
    assert.equal(r.interrupts(), 1, JSON.stringify(chunk));
  }
});

test('screen view: a lone ESC before a Tab does not eat the Tab', () => {
  const r = rig();
  r.press('\u001b\t');
  assert.deepEqual(r.sent.map((f) => f.t), ['screen_on']);
});

test('screen view: a paste with thousands of Tabs switches at most once per chunk', () => {
  const r = rig();
  r.press('a\tb\tc\t'.repeat(3000));
  assert.ok(r.sent.length <= 1, `${r.sent.length} frames`);
  const written = r.out.join('').length;
  assert.ok(written < 20_000, `${written} characters written`);
  // An even number of Tabs ends where it began: nothing is sent.
  const r2 = rig();
  r2.press('\t\t'.repeat(5000));
  assert.deepEqual(r2.sent, []);
});

test('screen view: switches from many chunks are limited in time, and the last one wins', async () => {
  const r = rig({ switchMs: 40 });
  for (let i = 0; i < 2001; i++) r.press('\t');
  // The first goes at once; the rest only move the view a later switch goes to.
  assert.deepEqual(r.sent.map((f) => f.t), ['screen_on']);
  assert.equal(r.view.shown, true);
  // Within the time: q, Tab, q end in the step view, and it waits for the time to pass.
  r.press('q');
  r.press('\t');
  r.press('q');
  assert.deepEqual(r.sent.map((f) => f.t), ['screen_on']);
  await new Promise((done) => setTimeout(done, 80));
  assert.deepEqual(r.sent.map((f) => f.t), ['screen_on', 'screen_off']);
  assert.equal(r.view.shown, false);
  // An open question goes to the step view at once, and a switch the keys left waiting is dropped.
  await r.view.toScreen();
  r.press('q');
  r.press('\t');
  await r.view.toSteps();
  await new Promise((done) => setTimeout(done, 80));
  assert.equal(r.view.shown, false);
  assert.deepEqual(r.sent.map((f) => f.t), ['screen_on', 'screen_off', 'screen_on', 'screen_off']);
});

test('screen view: what the step view keeps is bounded, and starts at a line of ours or a marked line', async () => {
  const r = rig();
  r.press('\t');
  assert.ok(r.view.shown);
  const line = `${MARK}${'y'.repeat(99)}\n`;
  for (let i = 0; i < (MAX_BACKLOG / line.length) * 3; i++) await r.view.out(i === 0 ? 'continued from before\n' : line);
  r.out.length = 0;
  r.press('q');
  const text = r.out.join('');
  const after = text.slice(text.indexOf('\u001b[?1049l') + '\u001b[?1049l'.length);
  assert.ok(after.length <= MAX_BACKLOG + 200, `${after.length}`);
  assert.ok(after.startsWith('● Some steps were left out here'));
  for (const l of after.split('\n').slice(1, -1)) assert.ok(l.startsWith(MARK), JSON.stringify(l.slice(0, 20)));
  assert.ok(!after.includes('continued from before'));
});

test('screen view: after stop nothing draws, no key is taken, and the timer is gone', async () => {
  let resizeFn: (() => void) | null = null;
  const r = rig({ onResize: (fn) => {
    resizeFn = fn;
    return () => {
      resizeFn = null;
    };
  }, noScreenMs: 5 });
  r.press('\t');
  await r.view.stop();
  assert.equal(r.keys(), null);
  assert.equal(resizeFn, null);
  const n = r.out.length;
  assert.ok(r.out.at(-1)!.startsWith('\u001b[0m\u001b[?25h\u001b[?1049l'));
  await new Promise((x) => setTimeout(x, 20));
  r.view.startKeys();
  r.view.resumeKeys();
  await r.view.toScreen();
  await r.view.stop();
  assert.equal(r.keys(), null);
  assert.equal(r.out.length, n, 'nothing more was written');
});

test('screen view: nothing is drawn while a batch is half applied, a resize included; its end draws it', async () => {
  let resizeFn: () => void = () => undefined;
  let rows = 10;
  const r = rig({ rows: () => rows, onResize: (fn) => {
    resizeFn = fn;
    return () => undefined;
  } });
  r.press('\t');
  await r.view.frame({ t: 'screen', snap: true, cols: 30, rows: 20, runs: [{ y: 19, x: 0, w: 1, t: ['e', 'n', 'd'] }], cur: { x: 0, y: 0, v: false } }, 100);
  assert.ok(!r.out.join('').includes('end'), 'cropped to the terminal');
  r.out.length = 0;
  await r.view.frame({ t: 'screen', runs: [{ y: 0, x: 0, w: 1, t: ['h', 'a', 'l', 'f'] }] }, 100);
  rows = 30;
  resizeFn();
  r.press('\u001b[B');
  assert.equal(r.out.join(''), '', 'not drawn mid-batch');
  await r.view.frame({ t: 'screen', runs: [], cur: { x: 0, y: 0, v: false } }, 100);
  const text = r.out.join('');
  assert.ok(text.includes('half') && text.includes('\u001b[21;1H\u001b[0mend'));
  // Acks: at the end of each batch, with every byte so far.
  assert.deepEqual(r.sent.filter((f) => f.t === 'screen_read').map((f) => f.n), [100, 300]);
});

test('a key report longer than 32 characters is skipped whole', async () => {
  const sent: Frame[] = [];
  let ints = 0;
  const v = new ScreenView({
    write: async () => undefined, columns: () => 80, rows: () => 24, onResize: () => () => undefined,
    keys: () => () => undefined, interrupt: () => { ints++; }, closeLine: () => '', noScreenMs: 1000, switchMs: 0,
  });
  v.connected({ send: (f: Frame) => sent.push(f) } as unknown as Channel);
  v.keys('\t');
  await new Promise((r) => setTimeout(r, 5));
  // Ends in q: cut at 32 characters, the q would take the person back to the step view.
  v.keys(`\u001b[${'1;'.repeat(40)}q`);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent, [{ t: 'screen_on' }]);
  assert.equal(v.shown, true);
  assert.equal(ints, 0);
  await v.stop();
});
