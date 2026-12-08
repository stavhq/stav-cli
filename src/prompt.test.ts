import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { askHere, rawKeys } from './prompt.js';

function rig() {
  const input = new PassThrough();
  const output = Object.assign(new PassThrough(), { columns: 40 });
  let text = '';
  output.on('data', (b: Buffer) => { text += b.toString(); });
  return { io: { input, output }, type: (s: string) => input.write(s), shown: () => text, after: () => [input.listenerCount('keypress'), output.listenerCount('resize')] };
}

/** Waits for the prompt to be there for the n-th time. */
async function prompted(r: ReturnType<typeof rig>, n: number) {
  for (const until = Date.now() + 20_000; r.shown().split('Answer: ').length <= n; await sleep(5)) {
    assert.ok(Date.now() < until, `no prompt: ${JSON.stringify(r.shown())}`);
  }
}

test('a paste of more lines is refused and asked again, whole or in pieces', async () => {
  for (const [paste, rest] of [['one\rtwo\rthree', ''], ['one\ntwo\n', ''], ['one\r', 'two\r'], ['one\r', 'half']]) {
    const r = rig();
    const got = askHere('Answer: ', { oneLine: true, pasteMs: 1000 }, r.io);
    await prompted(r, 1);
    r.type(paste);
    if (rest) {
      await sleep(30);
      r.type(rest);
    }
    await prompted(r, 2);
    assert.match(r.shown(), /Nothing was sent/);
    r.type('all in one\r');
    assert.equal(await got, 'all in one');
  }
});

test('one line is the answer', async () => {
  const r = rig();
  const got = askHere('Answer: ', { oneLine: true }, r.io);
  await prompted(r, 1);
  r.type('Oslo\r');
  assert.equal(await got, 'Oslo');
  assert.equal(r.shown().split('Answer: ').length, 2);
  assert.equal(r.after()[1], 0);
});

test('what is typed on from before the question goes nowhere, however long it takes', async () => {
  const r = rig();
  const got = askHere('Answer: ', { freshMs: 500, oneLine: true }, r.io);
  for (const c of 'and drop the rest\rof it') {
    r.type(c);
    await sleep(15);
  }
  assert.equal(r.shown(), '');
  await prompted(r, 1);
  r.type('yes\r');
  assert.equal(await got, 'yes');
});

test('a question that is taken back ends at once, also while it waits for quiet', async () => {
  for (const o of [{ freshMs: 10_000 }, { oneLine: true }]) {
    const r = rig();
    const stop = new AbortController();
    const got = askHere('Answer: ', { ...o, signal: stop.signal }, r.io);
    await sleep(20);
    stop.abort();
    await assert.rejects(got);
  }
});

test('the width of the terminal is known, also after it changes', async () => {
  const r = rig();
  const got = askHere('Answer: ', { oneLine: true }, r.io);
  await prompted(r, 1);
  r.type('a'.repeat(60));
  r.type('\x7f');
  await sleep(20);
  // 8 + 59 characters: the cursor is in column 28 of the second row of 40.
  assert.ok(r.shown().endsWith('\x1b[28G'), JSON.stringify(r.shown()));
  r.io.output.columns = 60;
  r.io.output.emit('resize');
  await sleep(20);
  assert.ok(r.shown().endsWith('\x1b[8G'), JSON.stringify(r.shown()));
  r.type('\r');
  assert.equal(await got, 'a'.repeat(59));
});

test('rawKeys: raw mode and the input only while it runs, given back whole for a question, and taken again after', async () => {
  const modes: boolean[] = [];
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (on: boolean) => modes.push(on) });
  const output = Object.assign(new PassThrough(), { columns: 40 });
  output.resume();
  const keys: string[] = [];
  const own = () => input.listeners('data').length;
  const before = own();

  let stop = rawKeys(input, (k) => keys.push(k));
  assert.deepEqual(modes, [true]);
  input.write('\t\u0003\u001b[A');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(keys, ['\t\u0003\u001b[A'], 'Ctrl-C is a key in raw mode, never a signal here');
  stop();
  stop();
  assert.deepEqual(modes, [true, false]);
  assert.equal(own(), before, 'no listener of ours is left');
  assert.ok(input.isPaused());

  // A question in between gets every key; rawKeys none of them.
  const got = askHere('Answer: ', {}, { input, output });
  input.write('yes\r');
  assert.equal(await got, 'yes');
  assert.deepEqual(keys, ['\t\u0003\u001b[A']);

  stop = rawKeys(input, (k) => keys.push(k));
  assert.equal(modes.at(-1), true);
  input.write('q');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(keys.at(-1), 'q');
  stop();
  assert.equal(modes.at(-1), false);
});
