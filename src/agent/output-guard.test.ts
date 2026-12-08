import assert from 'node:assert/strict';
import { createInterface, clearLine, clearScreenDown, cursorTo, moveCursor } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';

import { askHere } from '../prompt.js';
import { findUnsafe, installGuard, isAllowedEscape, makeGuard } from './output-guard.js';

const ESC = '\u001b';
const FFFD = '�';

/** Every escape sequence in `text` (whole CSIs, and a lone ESC with the next character). */
function escapes(text: string): string[] {
  return text.match(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b[^[]?/g) ?? [];
}

function once(text: string): string {
  const g = makeGuard();
  return g.filter(text) + g.flush();
}

/** A terminal for readline: records what is written. */
function fakeTty(columns = 20) {
  let out = '';
  const output = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  }) as Writable & { columns: number; rows: number; isTTY: boolean };
  output.columns = columns;
  output.rows = 10;
  output.isTTY = true;
  const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void };
  input.isTTY = true;
  input.setRawMode = () => {};
  return { input, output, text: () => out };
}

const tick = () => new Promise((r) => setTimeout(r, 2));

/** Keys a person may press in a question: typing past the width, delete, arrows, Home/End, Ctrl-L, Tab, … */
const KEYS = [
  'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH',
  '\x7f', '\x7f',
  '\x1b[D', '\x1b[D', 'X', '\x1b[C',
  '\x1b[H', '\x1b[F', '\x01', '\x05',
  '\x1b[1;5D', '\x1b[1;5C', '\x1bb', '\x1bf',
  '\x1b[A', '\x1b[B',
  '\x0c',
  '\t',
  ' wide 日本語 é 👨‍👩‍👧',
  '\x1b[D', '\x17', '\x0b', '\x15',
  'more text that wraps over two rows of twenty',
  '\x1b[H', '\x1b[3~', '\x0c',
  '\r',
];

async function measureAskHere(hidden: boolean): Promise<string> {
  const t = fakeTty();
  const pending = askHere('Answer the question: ', { hidden }, { input: t.input, output: t.output });
  for (const k of KEYS) {
    t.input.write(k);
    await tick();
  }
  await pending;
  return t.text();
}

async function measureReadline(): Promise<string> {
  const t = fakeTty(16);
  const rl = createInterface({ input: t.input, output: t.output, terminal: true, historySize: 0 });
  const answer = rl.question.bind(rl);
  const got = new Promise<string>((resolve) => answer('Q> ', resolve));
  for (const k of KEYS) {
    t.input.write(k);
    await tick();
  }
  await got;
  rl.close();
  // The helpers readline draws with, in every form.
  cursorTo(t.output, 3);
  cursorTo(t.output, 3, 4);
  moveCursor(t.output, -2, -3);
  moveCursor(t.output, 2, 3);
  clearLine(t.output, -1);
  clearLine(t.output, 0);
  clearLine(t.output, 1);
  clearScreenDown(t.output);
  return t.text();
}

test('readline: every escape it writes for a question is on the list', async () => {
  const seen = new Set<string>();
  for (const out of [await measureAskHere(false), await measureAskHere(true), await measureReadline()]) {
    for (const e of escapes(out)) seen.add(e);
    assert.deepEqual(findUnsafe(out), [], JSON.stringify(out));
    assert.equal(once(out), out, 'the guard changes nothing readline writes');
  }
  for (const e of seen) assert.ok(isAllowedEscape(e), JSON.stringify(e));
  // At least the ones the plan names: CHA and the erases, and the moves of a wrapped line.
  for (const e of [`${ESC}[1G`, `${ESC}[0J`, `${ESC}[1A`, `${ESC}[1D`, `${ESC}[1C`, `${ESC}[1;1H`]) assert.ok(seen.has(e), e);
});

test('askHere through an installed guard looks the same', async () => {
  const t = fakeTty();
  const remove = installGuard(t.output);
  try {
    const pending = askHere('Answer: ', {}, { input: t.input, output: t.output });
    for (const k of KEYS) {
      t.input.write(k);
      await tick();
    }
    await pending;
  } finally {
    remove();
  }
  assert.deepEqual(findUnsafe(t.text()), []);
  assert.ok(t.text().includes('Answer: '));
});

test('the renderer sequences pass', () => {
  for (const e of [
    '[H', '[1;1H', '[40;120H', '[K', '[0K', '[2K', '[1K', '[J', '[0J', '[5G', '[3A', '[B', '[12C', '[2D',
    '[?1049h', '[?1049l', '[?25l', '[?25h',
    '[m', '[0m', '[1m', '[4m', '[7m', '[0;1;4;7m', '[31m', '[97m', '[38;5;196m', '[48;5;0m', '[42m', '[107m',
    '[0;1;38;5;196;48;5;255m', '[1;38;5;0;100m',
  ]) {
    assert.ok(isAllowedEscape(ESC + e), e);
    assert.equal(once(`a${ESC}${e}b`), `a${ESC}${e}b`, e);
  }
});

test('other sequences do not pass', () => {
  for (const e of [
    '[2J', '[3J', '[1J', '[38;5;256m', '[38;2;1;2;3m', '[38;5m', '[22m', '[5m', '[9m', '[99999H', '[?2004h',
    '[?1000h', '[6n', '[c', '[>c', '[21t', '[8;1;1t', '[1;2r', '[S', '[T', '[L', '[M', '[P', '[@', '[X',
    '[ q', '[!p', '[s', '[u', '[0c', '[18t', '[?47h', '[?1h', '[=1h', 'c', '7', '8', 'M', 'D', 'E', '=', '>',
    ']0;title\x07', ']52;c;ZXZpbA==\x07', ']8;;https://example.test\x1b\\', 'P1$qm\x1b\\', '_apc\x1b\\', '^pm\x1b\\',
    'X sos\x1b\\',
  ]) {
    assert.equal(isAllowedEscape(ESC + e), false, e);
    const out = once(`a${ESC}${e}b`);
    assert.deepEqual(findUnsafe(out), [], `${JSON.stringify(e)} -> ${JSON.stringify(out)}`);
    assert.ok(out.startsWith(`a${FFFD}`), JSON.stringify(out));
  }
});

test('OSC 52, OSC 8 and a title are neutralised and leave no ESC ]', () => {
  const text = `x${ESC}]52;c;ZXZpbA==\x07y${ESC}]8;;https://x.test${ESC}\\link${ESC}]8;;${ESC}\\${ESC}]0;pwned\x07z\x9d0;t\x9c`;
  const out = once(text);
  assert.ok(!out.includes(ESC), JSON.stringify(out));
  assert.ok(!out.includes('\x07'));
  assert.ok(!/[\x80-\x9f]/.test(out));
  assert.deepEqual(findUnsafe(out), []);
});

test('C0, C1, DEL and bidi marks are replaced; ZWJ, tab and line feed pass', () => {
  const bad = ['\x00', '\x07', '\x08', '\x0b', '\x0c', '\x0e', '\x1f', '\x7f', '\x85', '\x9b', '\x9d', '؜', '‎', '‏', ' ', ' ', '‪', '‮', '⁦', '⁩'];
  for (const c of bad) assert.equal(once(`a${c}b`), `a${FFFD}b`, JSON.stringify(c));
  const family = '👨‍👩‍👧';
  assert.equal(once(`${family}\tæøå 日本\n`), `${family}\tæøå 日本\n`);
});

test('a carriage return passes only before a line feed', () => {
  assert.equal(once('a\r\nb'), 'a\r\nb');
  assert.equal(once('a\rb'), `a${FFFD}b`);
  assert.equal(once('a\r'), `a${FFFD}`);
  const g = makeGuard();
  assert.equal(g.filter('a\r'), 'a');
  assert.equal(g.filter('\nb'), '\r\nb');
});

test('a sequence or a character split over writes is checked whole', () => {
  const g = makeGuard();
  assert.equal(g.filter(`a${ESC}`), 'a');
  assert.equal(g.filter('[3'), '');
  assert.equal(g.filter('8;5;19'), '');
  assert.equal(g.filter('6mb'), `${ESC}[38;5;196mb`);
  assert.equal(g.filter(`${ESC}]`), FFFD + ']');
  assert.equal(g.filter(`${ESC}`), '');
  assert.equal(g.filter(']52;c;x\x07'), `${FFFD}]52;c;x${FFFD}`);

  const bytes = Buffer.from('é日👨‍👩');
  const h = makeGuard();
  let out = '';
  for (const b of bytes) out += h.filter(Uint8Array.of(b));
  assert.equal(out + h.flush(), 'é日👨‍👩');

  // C1 as raw bytes: not valid UTF-8, so U+FFFD.
  assert.equal(once(Buffer.from([0x61, 0x9b, 0x62]).toString('latin1')), `a${FFFD}b`);
  const k = makeGuard();
  assert.equal(k.filter(Buffer.from([0x61, 0x9b, 0x32, 0x4a])) + k.flush(), `a${FFFD}2J`);
});

test('a held sequence is made safe at flush, and a long one is refused', () => {
  const g = makeGuard();
  assert.equal(g.filter(`a${ESC}[12`), 'a');
  assert.equal(g.flush(), `${FFFD}[12`);
  const long = `${ESC}[${'1;'.repeat(40)}m`;
  const out = once(long);
  assert.ok(out.startsWith(FFFD));
  assert.deepEqual(findUnsafe(out), []);
});

test('installGuard wraps write in its forms and gives it back', async () => {
  let got = '';
  const calls: number[] = [];
  const w = new Writable({
    write(chunk, _e, done) {
      got += String(chunk);
      done();
    },
  });
  const before = w.write;
  const remove = installGuard(w);
  assert.notEqual(w.write, before);
  w.write(`a${ESC}]0;t\x07`);
  w.write(Buffer.from('b'), () => calls.push(1));
  w.write('c', 'utf8', () => calls.push(2));
  w.write('64', 'hex');
  w.write(`${ESC}[`);
  remove();
  remove();
  assert.equal(w.write, before);
  await new Promise((r) => setImmediate(r));
  assert.equal(got, `a${FFFD}]0;t${FFFD}bcd${FFFD}[`);
  assert.deepEqual(calls, [1, 2]);
});

test('fuzz: never throws, output is clean, splits do not matter, and it is idempotent', () => {
  let seed = 0x5eed;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    return seed % n;
  };
  const alphabet = [
    ESC, ESC, ESC, '[', '[', ']', ';', ';', '?', '0', '1', '2', '5', '9', '3', '8', '4', 'm', 'H', 'K', 'J', 'G',
    'A', 'h', 'l', 'P', '_', '^', '\\', 'q', ' ', '\x07', '\r', '\n', '\t', '\x00', '\x7f', '\x85', '\x9b', '\x9c',
    '‮', '⁦', '‍', '​', 'é', '日', '👨', '\ud800', 'a', 'z',
  ];
  for (let n = 0; n < 2000; n++) {
    const len = rand(60);
    let text = '';
    for (let i = 0; i < len; i++) text += n % 4 === 0 ? String.fromCharCode(rand(0x110)) : alphabet[rand(alphabet.length)];
    const whole = once(text);
    assert.deepEqual(findUnsafe(whole), [], JSON.stringify(text));
    for (const e of escapes(whole)) assert.ok(isAllowedEscape(e), JSON.stringify(e));
    assert.equal(once(whole), whole, 'idempotent');

    // The same text cut at random places, as strings and as bytes.
    const g = makeGuard();
    let split = '';
    for (let i = 0; i < text.length; ) {
      const step = 1 + rand(8);
      split += g.filter(text.slice(i, i + step));
      i += step;
    }
    assert.equal(split + g.flush(), whole, JSON.stringify(text));

    const bytes = Buffer.from(text);
    const b = makeGuard();
    let fromBytes = '';
    for (let i = 0; i < bytes.length; ) {
      const step = 1 + rand(8);
      fromBytes += b.filter(bytes.subarray(i, i + step));
      i += step;
    }
    fromBytes += b.flush();
    assert.deepEqual(findUnsafe(fromBytes), []);
  }
});
