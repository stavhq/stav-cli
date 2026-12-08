import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FIXED_ROW_END,
  FIXED_ROW_START,
  RENDER_ESCAPES,
  STATE_TEXT,
  clampView,
  enter,
  fixedRow,
  leave,
  render,
  scroll,
  sgr,
  type RenderCell,
  type RenderGrid,
  type Term,
} from './screen-render.js';
import { UNSAFE_CHAR } from '../terminal-text.js';

const ESC = '\u001b';
const BLANK: RenderCell = { t: ' ', w: 1 };

/** A small grid for the tests. Each row is a list of cells; a wide cell is followed by its right half. */
class FakeGrid implements RenderGrid {
  cells: RenderCell[][];
  cursor = { x: 0, y: 0, v: false };
  constructor(
    readonly cols: number,
    readonly rows: number,
  ) {
    this.cells = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ({ ...BLANK })));
  }
  cell(x: number, y: number): RenderCell {
    assert.ok(x >= 0 && x < this.cols && y >= 0 && y < this.rows, `cell(${x}, ${y}) outside the grid`);
    return this.cells[y][x];
  }
  /** Write cells from (x, y): each string is a cell, `w` 2 for those in `wide`. */
  put(x: number, y: number, texts: string[], style: Partial<RenderCell> = {}, wide = false) {
    for (const t of texts) {
      if (wide) {
        this.cells[y][x] = { ...style, t, w: 2 };
        this.cells[y][x + 1] = { t: '', w: 0 };
        x += 2;
      } else {
        this.cells[y][x] = { ...style, t, w: 1 };
        x += 1;
      }
    }
  }
}

type Token = { kind: 'esc'; text: string } | { kind: 'text'; text: string };

/** Split the output into escape sequences and runs of text. Any ESC must start a CSI ending in a final byte. */
function tokens(out: string): Token[] {
  const list: Token[] = [];
  let i = 0;
  while (i < out.length) {
    if (out[i] === ESC) {
      const m = /^\u001b\[[0-9;?]*[@-~]/.exec(out.slice(i));
      assert.ok(m, `an escape that is not a CSI: ${JSON.stringify(out.slice(i, i + 12))}`);
      list.push({ kind: 'esc', text: m[0] });
      i += m[0].length;
    } else {
      let j = i;
      while (j < out.length && out[j] !== ESC) j++;
      list.push({ kind: 'text', text: out.slice(i, j) });
      i = j;
    }
  }
  return list;
}

const isAscii = (t: string) => /^[\x20-\x7e]*$/.test(t);

/**
 * A small terminal: follows CUP and the cells written, and checks the rules
 * the renderer promises. `wideText` says which non-ASCII cell texts take two
 * columns (as the grid said); every other one takes one.
 */
function play(out: string, term: Term, wideText: Set<string> = new Set()) {
  const screen = new Map<string, string>();
  let row = 1;
  let col = 1;
  let cursorShown = true;
  let cursorAt: [number, number] | null = null;
  const list = tokens(out);
  list.forEach((tok, n) => {
    if (tok.kind === 'esc') {
      assert.ok(
        RENDER_ESCAPES.some((re) => re.test(tok.text)),
        `escape outside the list: ${JSON.stringify(tok.text)}`,
      );
      assert.ok(!/J$/.test(tok.text), 'no ED');
      const cup = /^\u001b\[(\d+);(\d+)H$/.exec(tok.text);
      if (cup) {
        row = Number(cup[1]);
        col = Number(cup[2]);
        assert.ok(row >= 1 && row <= term.rows && col >= 1 && col <= term.cols, `CUP outside: ${tok.text}`);
      }
      if (tok.text === `${ESC}[?25h`) {
        cursorShown = true;
        cursorAt = [row, col];
      }
      if (tok.text === `${ESC}[?25l`) cursorShown = false;
      return;
    }
    // Text: ASCII cells of one column; a run with anything else ends in one non-ASCII cell, then a CUP.
    const text = tok.text;
    let cells: [string, number][];
    if (isAscii(text)) {
      cells = [...text].map((c) => [c, 1]);
    } else {
      const next = list[n + 1];
      assert.ok(
        next === undefined || (next.kind === 'esc' && /H$|2K$/.test(next.text)) || row === 1,
        `no CUP after a non-ASCII cell: ${JSON.stringify(text)} then ${JSON.stringify(next?.text)}`,
      );
      const m = /^([\x20-\x7e]*)(.*)$/su.exec(text)!;
      cells = [...m[1]].map((c) => [c, 1] as [string, number]);
      cells.push([m[2], wideText.has(m[2]) ? 2 : 1]);
    }
    for (const [c, w] of cells) {
      for (let k = 0; k < w; k++) {
        const at = col + k;
        assert.ok(at <= term.cols, `written past the right edge at row ${row}`);
        assert.ok(!(row === term.rows && at === term.cols), 'wrote the bottom-right cell');
        screen.set(`${row},${at}`, k === 0 ? c : '');
      }
      col += w;
    }
  });
  return { screen, cursorShown, cursorAt, rowText: (r: number) => rowText(screen, r, term.cols) };
}

function rowText(screen: Map<string, string>, r: number, cols: number) {
  let s = '';
  for (let c = 1; c <= cols; c++) s += screen.get(`${r},${c}`) ?? ' ';
  return s.replace(/ +$/, '');
}

const sampleGrid = () => {
  const g = new FakeGrid(30, 12);
  g.put(0, 0, [...'hello world'], { fg: 2, b: true });
  g.put(0, 1, ['a', 'é', 'b']);
  g.put(0, 2, ['中', '文'], { bg: 4 }, true);
  g.put(4, 2, [...'xyz'], { fg: 200, bg: 17, u: true, r: true });
  g.put(0, 3, ['👩‍💻'], {}, true); // ZWJ sequence, one wide cell
  g.put(2, 3, ['o', 'k']);
  for (let y = 4; y < 12; y++) g.put(0, y, [...`row ${y} `.padEnd(30, '.')]);
  g.cursor = { x: 5, y: 2, v: true };
  return g;
};
const WIDE = new Set(['中', '文', '👩‍💻']);

test('every escape is from the list and the bottom-right cell is never written, at many sizes and offsets', () => {
  const g = sampleGrid();
  for (const cols of [1, 2, 3, 5, 9, 10, 29, 30, 31, 80]) {
    for (const rows of [1, 2, 3, 5, 12, 13, 40]) {
      for (const top of [0, 1, 3, 20]) {
        for (const left of [0, 1, 2, 5, 40]) {
          const term = { cols, rows };
          const out = render(g, { top, left }, term, 'ops-agent');
          play(out, term, WIDE);
        }
      }
    }
  }
});

test('the grid is drawn below the fixed row, cropped to the terminal', () => {
  const g = sampleGrid();
  const term = { cols: 8, rows: 4 };
  assert.equal(play(render(g, { top: 0, left: 0 }, { cols: 6, rows: 4 }, 'a'), { cols: 6, rows: 4 }, WIDE).rowText(4), '中文x');
  const { rowText: row } = play(render(g, { top: 0, left: 0 }, term, 'a'), term, WIDE);
  assert.equal(row(2), 'hello wo');
  assert.equal(row(3), 'aéb');
  assert.equal(row(4), '中文xyz'); // bottom row: 7 columns at most
});

test('a CUP follows every non-ASCII and every wide cell', () => {
  const g = sampleGrid();
  const out = render(g, { top: 0, left: 0 }, { cols: 30, rows: 6 }, 'a');
  assert.ok(out.includes(`é${ESC}[3;3Hb`), 'CUP after é');
  assert.ok(out.includes(`中${ESC}[4;3H`), 'CUP after a wide cell');
  assert.ok(out.includes(`文${ESC}[4;5H`));
  assert.ok(out.includes(`👩‍💻${ESC}[5;3Hok`), 'the cursor is right after a ZWJ cell');
  // An ambiguous-width cell (one column in the grid, maybe two in a terminal).
  const h = new FakeGrid(5, 1);
  h.put(0, 0, ['§', 'x', '✓', 'y']);
  const o2 = render(h, { top: 0, left: 0 }, { cols: 5, rows: 3 }, 'a');
  assert.ok(o2.includes(`§${ESC}[2;2Hx✓${ESC}[2;4Hy`));
});

test('a combining mark stays in its cell, and the next cell is placed by CUP', () => {
  const g = new FakeGrid(4, 1);
  g.put(0, 0, ['é', 'z']);
  const out = render(g, { top: 0, left: 0 }, { cols: 4, rows: 3 }, 'a');
  assert.ok(out.includes(`é${ESC}[2;2Hz`));
});

test('a wide cell cut by either edge is drawn as a blank', () => {
  const g = new FakeGrid(6, 1);
  g.put(0, 0, ['a', 'b', 'c']);
  g.put(3, 0, ['中'], {}, true);
  g.put(5, 0, ['d']);
  // Right edge at column 4: the wide cell would take columns 4 and 5.
  let term = { cols: 4, rows: 3 };
  let p = play(render(g, { top: 0, left: 0 }, term, 'a'), term, WIDE);
  assert.equal(p.rowText(2), 'abc');
  assert.ok(!render(g, { top: 0, left: 0 }, term, 'a').includes('中'));
  // Left edge inside the wide cell: its right half shows as a blank.
  term = { cols: 2, rows: 3 };
  const out = render(g, { top: 0, left: 4 }, term, 'a');
  p = play(out, term, WIDE);
  assert.equal(p.rowText(2), ' d');
  assert.ok(!out.includes('中'));
  // On the bottom row the last column is never written, so a wide cell at cols-1 is a blank too.
  term = { cols: 5, rows: 2 };
  p = play(render(g, { top: 0, left: 0 }, term, 'a'), term, WIDE);
  assert.equal(p.rowText(2), 'abc');
});

test('SGR comes only from the table, one code per sequence', () => {
  assert.equal(sgr({}), `${ESC}[0m`);
  assert.equal(sgr({ b: true, u: true, r: true }), `${ESC}[0m${ESC}[1m${ESC}[4m${ESC}[7m`);
  assert.equal(sgr({ fg: 0 }), `${ESC}[0m${ESC}[30m`);
  assert.equal(sgr({ fg: 7 }), `${ESC}[0m${ESC}[37m`);
  assert.equal(sgr({ fg: 8 }), `${ESC}[0m${ESC}[90m`);
  assert.equal(sgr({ fg: 15 }), `${ESC}[0m${ESC}[97m`);
  assert.equal(sgr({ fg: 16 }), `${ESC}[0m${ESC}[38;5;16m`);
  assert.equal(sgr({ fg: 255 }), `${ESC}[0m${ESC}[38;5;255m`);
  assert.equal(sgr({ bg: 1 }), `${ESC}[0m${ESC}[41m`);
  assert.equal(sgr({ bg: 12 }), `${ESC}[0m${ESC}[104m`);
  assert.equal(sgr({ bg: 100 }), `${ESC}[0m${ESC}[48;5;100m`);
  for (const bad of [256, -1, 1.5, NaN, Infinity, '3', null, true, {}]) {
    assert.equal(sgr({ fg: bad as never, bg: bad as never }), `${ESC}[0m`, `dropped: ${String(bad)}`);
  }
  // Truthy values that are not `true` are not styles.
  assert.equal(sgr({ b: 1 as never, u: 'yes' as never }), `${ESC}[0m`);
  for (const n of [0, 7, 8, 15, 16, 200, 255]) {
    for (const s of tokens(sgr({ fg: n, bg: n, b: true }))) {
      assert.ok(RENDER_ESCAPES.some((re) => re.test(s.text)));
    }
  }
});

test('cell text that holds a control, bidi or separator code point is drawn as spaces; no OSC gets out', () => {
  const g = new FakeGrid(20, 1);
  const hostile = [
    `${ESC}]52;c;aGVsbG8=\u0007`, // OSC 52
    `${ESC}]8;;https://x\u001b\\`, // OSC 8
    `${ESC}]0;title\u0007`, // window title
    '\u009b31m', // C1 CSI
    '\u202e', // bidi override
    '\u2066', // isolate
    '\u061c',
    '\u2028',
    '\n',
    '\t',
    '\u007f',
  ];
  g.put(0, 0, hostile);
  g.put(11, 0, ['中'], {}, true);
  g.cells[0][11].t = `${ESC}]0;x\u0007`; // a wide cell with an OSC: two spaces
  const term = { cols: 20, rows: 3 };
  const out = render(g, { top: 0, left: 0 }, term, 'a');
  assert.ok(!out.includes(`${ESC}]`), 'no OSC');
  assert.ok(!UNSAFE_CHAR.test(out.replace(/\u001b\[[0-9;?]*[@-~]/g, '')), 'no unsafe code point outside our own escapes');
  assert.ok(!/[\t\n]/.test(out));
  const p = play(out, term);
  assert.equal(p.rowText(2), '');
});

test('the fixed row says exactly whose screen it is, and the name cannot break it', () => {
  const term = { cols: 120, rows: 5 };
  let p = play(render('waiting', { top: 0, left: 0 }, term, 'ops-agent'), term);
  assert.equal(p.rowText(1), 'Screen of ops-agent — view only. Answer questions in the step view.  Tab or q: step view');
  assert.equal(fixedRow('ops-agent', 68), // the em dash counts as two columns
    'Screen of ops-agent — view only. Answer questions in the step view.');

  // A hostile name: escapes, line feeds and tabs become spaces.
  const name = `x${ESC}]52;c;Zm9v\u0007\n\t\u202ey`;
  const out = render('waiting', { top: 0, left: 0 }, term, name);
  assert.ok(!out.includes(`${ESC}]`));
  p = play(out, term);
  assert.ok(p.rowText(1).startsWith(`${FIXED_ROW_START}x ]52;c;Zm9v    y${FIXED_ROW_END}`));

  // A long name is shortened so the sentence still fits; the sentence is never split by the name.
  for (const cols of [20, 40, 60, 70, 80]) {
    const t = { cols, rows: 3 };
    const row = play(render('none', { top: 0, left: 0 }, t, 'n'.repeat(200)), t).rowText(1);
    const width = [...row].reduce((s, c) => s + (c.codePointAt(0)! < 0x7f ? 1 : 2), 0);
    assert.ok(width <= cols, `fits in ${cols}`);
    assert.ok(row.startsWith(FIXED_ROW_START));
    if (cols >= 70) assert.ok(row.endsWith(`…${FIXED_ROW_END}`), row);
  }
  // The fixed row is the same whatever the grid holds.
  const g = sampleGrid();
  const a = play(render(g, { top: 0, left: 0 }, term, 'ops-agent'), term, WIDE).rowText(1);
  const b = play(render(g, { top: 3, left: 2 }, term, 'ops-agent'), term, WIDE).rowText(1);
  assert.equal(a, b);
  assert.ok(a.startsWith(`${FIXED_ROW_START}ops-agent${FIXED_ROW_END}`));
});

test('the cursor is shown only when visible and inside the view', () => {
  const g = sampleGrid(); // cursor at (5, 2), visible
  const term = { cols: 10, rows: 5 };
  let p = play(render(g, { top: 0, left: 0 }, term, 'a'), term, WIDE);
  assert.equal(p.cursorShown, true);
  assert.deepEqual(p.cursorAt, [4, 6]);
  p = play(render(g, { top: 1, left: 2 }, term, 'a'), term, WIDE);
  assert.deepEqual(p.cursorAt, [3, 4]);
  // Scrolled past it: hidden.
  p = play(render(g, { top: 3, left: 0 }, term, 'a'), term, WIDE);
  assert.equal(p.cursorShown, false);
  // Off to the right of a narrow terminal: hidden.
  p = play(render(g, { top: 0, left: 0 }, { cols: 5, rows: 5 }, 'a'), { cols: 5, rows: 5 }, WIDE);
  assert.equal(p.cursorShown, false);
  // Below a short terminal: hidden.
  p = play(render(g, { top: 0, left: 0 }, { cols: 10, rows: 3 }, 'a'), { cols: 10, rows: 3 }, WIDE);
  assert.equal(p.cursorShown, false);
  // Not visible: hidden.
  g.cursor = { x: 1, y: 1, v: false };
  p = play(render(g, { top: 0, left: 0 }, term, 'a'), term, WIDE);
  assert.equal(p.cursorShown, false);
});

test('the states show their sentence on the row below the fixed row', () => {
  const term = { cols: 80, rows: 4 };
  for (const state of ['waiting', 'none', 'noScreen'] as const) {
    const p = play(render(state, { top: 0, left: 0 }, term, 'a'), term);
    assert.equal(p.rowText(2), STATE_TEXT[state]);
    assert.equal(p.rowText(3), '');
    assert.equal(p.cursorShown, false);
  }
  assert.equal(STATE_TEXT.waiting, 'Waiting for the screen…');
  assert.equal(STATE_TEXT.none, 'No harness screen now: no task runs, or the agent is not under run-harness.');
  assert.equal(STATE_TEXT.noScreen, 'This agent has no screen.');
});

test('rows are cleared with EL, never ED, and a row is not cleared after its last column is written', () => {
  const g = sampleGrid();
  const out = render(g, { top: 0, left: 0 }, { cols: 30, rows: 8 }, 'a');
  assert.ok(!/\u001b\[[0-9]*J/.test(out));
  // Row 6 of the terminal is grid row 4, full width: the next row's CUP comes right after its last cell, no EL.
  assert.ok(out.includes(`row 4 ${'.'.repeat(24)}${ESC}[7;1H`));
  // A row below the grid is only cleared.
  const o2 = render(g, { top: 0, left: 0 }, { cols: 30, rows: 14 }, 'a');
  assert.ok(o2.includes(`${ESC}[14;1H${ESC}[0m${ESC}[K`));
  // A grid narrower than the terminal: the rest of the row is cleared after the style is reset.
  const h = new FakeGrid(3, 1);
  h.put(0, 0, ['a', 'b', 'c'], { bg: 2 });
  assert.ok(render(h, { top: 0, left: 0 }, { cols: 10, rows: 3 }, 'a').includes(`abc${ESC}[0m${ESC}[K`));
});

test('enter and leave', () => {
  const e = enter({ cols: 10, rows: 3 });
  assert.equal(e, `${ESC}[?1049h${ESC}[?25l${ESC}[0m${ESC}[1;1H${ESC}[2K${ESC}[2;1H${ESC}[2K${ESC}[3;1H${ESC}[2K`);
  assert.equal(leave(), `${ESC}[0m${ESC}[?25h${ESC}[?1049l`);
  for (const t of tokens(e + leave())) if (t.kind === 'esc') assert.ok(RENDER_ESCAPES.some((re) => re.test(t.text)));
  assert.equal(enter({ cols: NaN, rows: NaN }), `${ESC}[?1049h${ESC}[?25l${ESC}[0m`);
});

test('clampView and scroll keep the view on the grid', () => {
  const grid = { cols: 30, rows: 12 };
  const term = { cols: 10, rows: 5 }; // 4 grid rows shown
  assert.deepEqual(clampView({ top: -3, left: -1 }, grid, term), { top: 0, left: 0 });
  assert.deepEqual(clampView({ top: 100, left: 100 }, grid, term), { top: 8, left: 20 });
  assert.deepEqual(clampView({ top: NaN, left: 2.7 }, grid, term), { top: 0, left: 2 });
  assert.deepEqual(clampView({ top: 5, left: 5 }, null, term), { top: 0, left: 0 });
  // A terminal larger than the grid: nothing to scroll.
  assert.deepEqual(clampView({ top: 3, left: 3 }, grid, { cols: 80, rows: 40 }), { top: 0, left: 0 });
  let v = { top: 0, left: 0 };
  v = scroll(v, 'down', grid, term);
  assert.deepEqual(v, { top: 1, left: 0 });
  v = scroll(v, 'right', grid, term);
  assert.deepEqual(v, { top: 1, left: 1 });
  v = scroll(v, 'pageDown', grid, term);
  assert.deepEqual(v, { top: 4, left: 1 });
  v = scroll(v, 'pageDown', grid, term);
  assert.deepEqual(v, { top: 7, left: 1 });
  v = scroll(v, 'pageDown', grid, term);
  assert.deepEqual(v, { top: 8, left: 1 });
  v = scroll(v, 'pageUp', grid, term);
  assert.deepEqual(v, { top: 5, left: 1 });
  v = scroll(scroll(v, 'left', grid, term), 'left', grid, term);
  assert.deepEqual(v, { top: 5, left: 0 });
  v = scroll(v, 'up', grid, term);
  assert.deepEqual(v, { top: 4, left: 0 });
});

test('odd terminal and view sizes never throw', () => {
  const g = sampleGrid();
  for (const cols of [0, 1, NaN, -5, 2.5, Infinity]) {
    for (const rows of [0, 1, NaN, -1, 2.5]) {
      const term = { cols, rows };
      assert.doesNotThrow(() => render(g, { top: NaN, left: -4 }, term, 'a'));
      assert.doesNotThrow(() => render('waiting', { top: 0, left: 0 }, term, 'a'));
      assert.doesNotThrow(() => enter(term));
      assert.doesNotThrow(() => clampView({ top: 1, left: 1 }, g, term));
    }
  }
  assert.equal(render(g, { top: 0, left: 0 }, { cols: 0, rows: 0 }, 'a'), `${ESC}[?25l${ESC}[0m`);
});

test('a cell of several ASCII characters is not one grapheme: drawn as U+FFFD, then a CUP', () => {
  const g = new FakeGrid(4, 1);
  g.put(0, 0, ['ok', 'z']);
  const out = render(g, { top: 0, left: 0 }, { cols: 4, rows: 3 }, 'a');
  assert.ok(out.includes(`�${ESC}[2;2Hz`));
  assert.ok(!out.includes('ok'));
});

test('on the bottom row a cell of several code points is drawn only where two columns each still fit', () => {
  const g = new FakeGrid(10, 1);
  for (let x = 0; x < 10; x += 2) g.put(x, 0, ['👩‍💻'], {}, true);
  for (const cols of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    const term = { cols, rows: 2 };
    const out = render(g, { top: 0, left: 0 }, term, 'a');
    // A pessimistic terminal: every code point of a cell takes two columns.
    let col = 1;
    let row = 1;
    for (const tok of tokens(out)) {
      if (tok.kind === 'esc') {
        const cup = /^\u001b\[(\d+);(\d+)H$/.exec(tok.text);
        if (cup) [row, col] = [Number(cup[1]), Number(cup[2])];
        continue;
      }
      if (row !== 2) continue;
      for (const c of tok.text) col += c.codePointAt(0)! < 0x7f ? 1 : 2;
      assert.ok(col - 1 <= cols, `past the right edge at ${cols} columns`);
    }
    if (cols >= 10) assert.ok(out.includes('👩‍💻'));
  }
});
