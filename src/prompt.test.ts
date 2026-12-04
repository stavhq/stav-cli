import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { askHere } from './prompt.js';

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
