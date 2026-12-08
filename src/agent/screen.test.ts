import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { ChannelEnd, type Frame } from './relay.js';
import { cellText, ScreenGrid, type ListedCell } from './screen.js';

interface Listed {
  cols: number;
  rows: number;
  cursor: { x: number; y: number; v: boolean };
  cells: ListedCell[];
}
interface Vectors {
  screens: {
    parse: { name: string; frames: { body?: string }[]; closes: string; screen: Listed | null }[];
    batches: { name: string; before: Listed | null; inner: string[]; after: Listed | null }[];
  };
}
const V = JSON.parse(readFileSync(new URL('../../testdata/watch.json', import.meta.url), 'utf8')) as Vectors;

const frame = (o: Record<string, unknown>) => o as Frame;

/** A grid holding `s`, built from one snapshot of its cells. */
function gridOf(s: Listed): ScreenGrid {
  const g = new ScreenGrid();
  const runs = s.cells.map(({ y, x, t, w, ...style }) => ({ y, x, w, t: [t], ...style }));
  assert.deepEqual(g.apply(frame({ t: 'screen', snap: true, cols: s.cols, rows: s.rows, runs, cur: s.cursor })), { draw: true });
  return g;
}

function assertShows(g: ScreenGrid, s: Listed) {
  assert.equal(g.state, 'shown');
  assert.equal(g.inBatch, false);
  assert.equal(g.cols, s.cols);
  assert.equal(g.rows, s.rows);
  assert.deepEqual(g.cursor, s.cursor);
  assert.deepEqual(g.listing(), s.cells);
}

const isBad = (e: unknown) => e instanceof ChannelEnd && e.code === 'bad_message';

// Clause 3: every batch vector, from `before`, frame by frame.
for (const b of V.screens.batches) {
  test(`screen batch vector: ${b.name}`, () => {
    const g = b.before ? gridOf(b.before) : new ScreenGrid();
    if (b.before) assertShows(g, b.before);
    const draws = b.inner.map((inner) => g.apply(JSON.parse(inner) as Frame).draw);
    // Drawn only at the end of the batch.
    assert.deepEqual(draws, b.inner.map((_, i) => i === b.inner.length - 1));
    if (b.after) assertShows(g, b.after);
    else {
      assert.equal(g.state, 'none');
      assert.equal(g.cursor, null);
      assert.deepEqual(g.listing(), []);
    }
  });
}

// Clause 1: the launcher vectors, as the connector forwards them to a viewer,
// give the same grid in the CLI. Left out, with the reason:
const DIFFERENT_IN_THE_CLI: Record<string, string> = {
  zwj_between_letters: 'the CLI does not count grapheme clusters (ICU differs between Node versions)',
  wide_cell_in_last_column: 'the connector fixes it; a run past the row is a bad frame for the CLI',
  cursor_clamped: 'the connector moves the cursor onto the grid; off the grid is a bad frame for the CLI',
  invalid_utf8: 'a viewer gets JSON text, never raw bytes',
};

function asViewerFrame(body: string): Frame | null {
  const o = JSON.parse(body) as Record<string, unknown>;
  if (o.t === 'snap') return frame({ ...o, t: 'screen', snap: true });
  if (o.t === 'upd') return frame({ ...o, t: 'screen' });
  return null;
}

for (const p of V.screens.parse) {
  if (p.closes !== '' || p.name in DIFFERENT_IN_THE_CLI) continue;
  test(`screen parse vector in the CLI: ${p.name}`, () => {
    const g = new ScreenGrid();
    for (const f of p.frames) {
      const viewer = f.body === undefined ? null : asViewerFrame(f.body);
      if (viewer) g.apply(viewer);
    }
    if (p.screen) assertShows(g, p.screen);
    else {
      assert.notEqual(g.state, 'shown');
      assert.equal(g.inBatch, true);
    }
  });
}

test('the cell rule', () => {
  assert.equal(cellText('a'), 'a');
  assert.equal(cellText(''), null);
  assert.equal(cellText('\u001b]52;c;aGVsbG8=\u0007'), null);
  assert.equal(cellText('\t'), null);
  assert.equal(cellText('\n'), null);
  assert.equal(cellText('\u0085'), null);
  assert.equal(cellText('a‮b'), null);
  assert.equal(cellText('⁦'), null);
  assert.equal(cellText(' '), null);
  assert.equal(cellText('\ud800'), null);
  assert.equal(cellText('\udc00x'), null);
  // ZWJ is allowed: emoji sequences stay.
  assert.equal(cellText('👨‍👩‍👧'), '👨‍👩‍👧');
  // 8 code points stay, 9 do not.
  assert.equal(cellText(`e${'́'.repeat(7)}`), `e${'́'.repeat(7)}`);
  assert.equal(cellText(`e${'́'.repeat(8)}`), '�');
  // 32 UTF-8 bytes stay (8 code points of 4 bytes is the most there can be).
  assert.equal(cellText('😀'.repeat(8)), '😀'.repeat(8));
  assert.equal(cellText('😀'.repeat(9)), '�');
  // Unsafe wins over too long: spaces, not U+FFFD.
  assert.equal(cellText(`${'x'.repeat(40)}\u001b`), null);
});

test('an unsafe or empty wide cell becomes two blanks of width 1 with its style', () => {
  const g = new ScreenGrid();
  g.apply(frame({ t: 'screen', snap: true, cols: 10, rows: 2, runs: [
    { y: 0, x: 0, w: 2, fg: 2, t: ['\u001b', ''] },
  ], cur: { x: 0, y: 0, v: true } }));
  assert.deepEqual(g.listing(), [0, 1, 2, 3].map((x) => ({ y: 0, x, t: ' ', w: 1, fg: 2 })));
});

test('writing over one half of a wide cell blanks the other half', () => {
  const g = new ScreenGrid();
  const cur = { x: 0, y: 0, v: true };
  g.apply(frame({ t: 'screen', snap: true, cols: 10, rows: 1, runs: [{ y: 0, x: 0, w: 2, t: ['日', '本', '語'] }], cur }));
  // Over the left half of 日 and the right half of 本.
  g.apply(frame({ t: 'screen', runs: [{ y: 0, x: 0, w: 1, t: ['a'] }, { y: 0, x: 3, w: 1, t: ['b'] }], cur }));
  assert.deepEqual(g.listing(), [
    { y: 0, x: 0, t: 'a', w: 1 },
    { y: 0, x: 3, t: 'b', w: 1 },
    { y: 0, x: 4, t: '語', w: 2 },
  ]);
  assert.equal(g.cell(1, 0).t, ' ');
  assert.equal(g.cell(2, 0).w, 1);
  // A wide cell that starts on the right half of 語 cuts it, and covers the next column.
  g.apply(frame({ t: 'screen', runs: [{ y: 0, x: 5, w: 2, t: ['字'] }], cur }));
  assert.deepEqual(g.listing().slice(2), [{ y: 0, x: 5, t: '字', w: 2 }]);
  assert.equal(g.cell(6, 0).w, 0);
  // A wide cell over the start of another wide cell blanks that one's right half.
  g.apply(frame({ t: 'screen', runs: [{ y: 0, x: 4, w: 2, t: ['九'] }], cur }));
  assert.deepEqual(g.listing().slice(2), [{ y: 0, x: 4, t: '九', w: 2 }]);
  assert.equal(g.cell(6, 0).w, 1);
});

test('a colour or flag that is not one is dropped, not the frame', () => {
  const g = new ScreenGrid();
  g.apply(frame({ t: 'screen', snap: true, cols: 10, rows: 1, runs: [
    { y: 0, x: 0, w: 1, fg: 256, bg: '1;5', b: 1, u: 'yes', r: true, t: ['a'] },
    { y: 0, x: 1, w: 1, fg: -1, bg: 3.5, t: ['b'] },
    { y: 0, x: 2, w: 1, fg: null, bg: 255, t: ['c'] },
  ], cur: { x: 0, y: 0, v: true } }));
  assert.deepEqual(g.listing(), [
    { y: 0, x: 0, t: 'a', w: 1, r: true },
    { y: 0, x: 1, t: 'b', w: 1 },
    { y: 0, x: 2, t: 'c', w: 1, bg: 255 },
  ]);
});

test('bad frames end the channel and leave the grid as it was', () => {
  const cur = { x: 0, y: 0, v: true };
  const snap = { t: 'screen', snap: true, cols: 20, rows: 5, cur };
  const run = { y: 0, x: 0, w: 1, t: ['a'] };
  const BAD: [string, Record<string, unknown>][] = [
    ['snap not true', { ...snap, snap: false }],
    ['no cols', { t: 'screen', snap: true, rows: 5, cur }],
    ['huge cols', { ...snap, cols: 1001 }],
    ['huge rows', { ...snap, rows: 501 }],
    ['zero cols', { ...snap, cols: 0 }],
    ['fraction rows', { ...snap, rows: 2.5 }],
    ['cols as text', { ...snap, cols: '20' }],
    ['runs not a list', { ...snap, runs: {} }],
    ['run not an object', { ...snap, runs: [[]] }],
    ['row off the grid', { ...snap, runs: [{ ...run, y: 5 }] }],
    ['negative row', { ...snap, runs: [{ ...run, y: -1 }] }],
    ['negative column', { ...snap, runs: [{ ...run, x: -1 }] }],
    ['column as text', { ...snap, runs: [{ ...run, x: '0' }] }],
    ['w 3', { ...snap, runs: [{ ...run, w: 3 }] }],
    ['w 0', { ...snap, runs: [{ ...run, w: 0 }] }],
    ['no w', { ...snap, runs: [{ y: 0, x: 0, t: ['a'] }] }],
    ['past the row', { ...snap, runs: [{ ...run, x: 18, t: ['a', 'b', 'c'] }] }],
    ['wide past the row', { ...snap, runs: [{ ...run, x: 19, w: 2 }] }],
    ['empty run', { ...snap, runs: [{ ...run, t: [] }] }],
    ['65 cells', { ...snap, cols: 100, runs: [{ ...run, t: new Array(65).fill('a') }] }],
    ['cell not text', { ...snap, runs: [{ ...run, t: [1] }] }],
    ['t not a list', { ...snap, runs: [{ ...run, t: 'a' }] }],
    ['cursor off the grid', { ...snap, cur: { x: 20, y: 0, v: true } }],
    ['cursor above the grid', { ...snap, cur: { x: 0, y: -1, v: true } }],
    ['cursor without v', { ...snap, cur: { x: 0, y: 0 } }],
    ['cursor not an object', { ...snap, cur: true }],
    ['another kind', { t: 'paste', runs: [] }],
  ];
  for (const [name, f] of BAD) {
    const g = new ScreenGrid();
    g.apply(frame({ ...snap, runs: [{ ...run, t: ['z'] }] }));
    assert.throws(() => g.apply(frame(f)), isBad, name);
    assert.deepEqual(g.listing(), [{ y: 0, x: 0, t: 'z', w: 1 }], name);
    assert.equal(g.cols, 20, name);
    assert.equal(g.state, 'shown', name);
  }
  // A bad run later in a frame: none of the frame is written.
  const g = new ScreenGrid();
  g.apply(frame({ ...snap, runs: [run] }));
  assert.throws(() => g.apply(frame({ t: 'screen', runs: [{ ...run, x: 1, t: ['b'] }, { ...run, y: 9 }], cur })), isBad);
  assert.deepEqual(g.listing(), [{ y: 0, x: 0, t: 'a', w: 1 }]);
});

test('an update before any snapshot, or after screen_none, is a bad frame', () => {
  const g = new ScreenGrid();
  const upd = frame({ t: 'screen', runs: [], cur: { x: 0, y: 0, v: true } });
  assert.throws(() => g.apply(upd), isBad);
  assert.equal(g.state, 'waiting');
  g.apply(frame({ t: 'screen', snap: true, cols: 20, rows: 5, cur: { x: 0, y: 0, v: true } }));
  g.apply(upd);
  assert.deepEqual(g.apply(frame({ t: 'screen_none' })), { draw: true });
  assert.equal(g.state, 'none');
  assert.throws(() => g.apply(upd), isBad);
  // A later snapshot replaces it.
  g.apply(frame({ t: 'screen', snap: true, cols: 30, rows: 6, runs: [{ y: 5, x: 29, w: 1, t: ['b'] }], cur: { x: 1, y: 2, v: false } }));
  assert.equal(g.state, 'shown');
  assert.deepEqual(g.listing(), [{ y: 5, x: 29, t: 'b', w: 1 }]);
  g.reset();
  assert.equal(g.state, 'waiting');
  assert.equal(g.cursor, null);
  assert.throws(() => g.apply(upd), isBad);
});

test('a batch over several frames is drawn only at its end', () => {
  const g = new ScreenGrid();
  assert.deepEqual(g.apply(frame({ t: 'screen', snap: true, cols: 20, rows: 5, runs: [{ y: 0, x: 0, w: 1, t: ['a'] }] })), { draw: false });
  assert.equal(g.inBatch, true);
  assert.equal(g.state, 'waiting');
  assert.deepEqual(g.apply(frame({ t: 'screen', runs: [{ y: 0, x: 1, w: 1, t: ['b'] }] })), { draw: false });
  assert.deepEqual(g.apply(frame({ t: 'screen', cur: { x: 2, y: 0, v: true } })), { draw: true });
  assert.equal(g.inBatch, false);
  assertShows(g, { cols: 20, rows: 5, cursor: { x: 2, y: 0, v: true }, cells: [{ y: 0, x: 0, t: 'a', w: 1 }, { y: 0, x: 1, t: 'b', w: 1 }] });
});

test('the largest grid is allocated, and a cell outside it reads as a blank', () => {
  const g = new ScreenGrid();
  g.apply(frame({ t: 'screen', snap: true, cols: 1000, rows: 500, runs: [{ y: 499, x: 936, w: 1, t: new Array(64).fill('q') }], cur: { x: 999, y: 499, v: true } }));
  assert.equal(g.listing().length, 64);
  assert.equal(g.cell(1000, 0).t, ' ');
  assert.equal(g.cell(-1, -1).w, 1);
});
