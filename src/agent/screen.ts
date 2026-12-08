/**
 * The harness's terminal screen as a grid of cells (WATCH.md § 5 "The screen").
 *
 * There is no terminal emulator here: the connector sends cells, and this file
 * keeps them. Every cell's text passes the cell character rule again
 * (WATCH.md § 7a) before it enters the grid, whatever the connector did, and
 * every run is checked against the grid. A frame that does not fit is not from
 * a connector that keeps the contract: it ends the channel with `bad_message`.
 *
 * The grid is kept in memory only. Nothing of it goes to a file or a log.
 */

import { UNSAFE_CHAR } from '../terminal-text.js';
import { ChannelEnd, type Frame } from './relay.js';

/** The largest grid we allocate. The connector sends at most 200 × 60. */
export const MAX_COLS = 1000;
export const MAX_ROWS = 500;

/** One cell. `w` 0 is the right half of the wide cell to its left. */
export interface Cell {
  readonly t: string;
  readonly w: 0 | 1 | 2;
  readonly fg?: number;
  readonly bg?: number;
  readonly b: boolean;
  readonly u: boolean;
  readonly r: boolean;
}

export interface Cursor {
  readonly x: number;
  readonly y: number;
  readonly v: boolean;
}

/** A cell as the test vectors list it: only what is set. */
export interface ListedCell {
  y: number;
  x: number;
  t: string;
  w: 1 | 2;
  fg?: number;
  bg?: number;
  b?: boolean;
  u?: boolean;
  r?: boolean;
}

/** `waiting`: nothing shown yet. `none`: no harness screen. `shown`: a whole batch was applied. */
export type ScreenState = 'waiting' | 'none' | 'shown';

export const BLANK: Cell = Object.freeze({ t: ' ', w: 1, b: false, u: false, r: false });
const RIGHT_HALF: Cell = Object.freeze({ t: '', w: 0, b: false, u: false, r: false });

const MAX_CELL_BYTES = 32;
const MAX_CELL_CODE_POINTS = 8;
const MAX_RUN_CELLS = 64;

/**
 * The cell character rule of WATCH.md § 7a, as the CLI applies it.
 *
 * Returns the text to keep, or null when the cell becomes spaces of its width:
 * it is empty, holds a code point of the terminal-text set or a line feed or
 * tab, or is not valid text (a lone surrogate). A cell over 32 UTF-8 bytes or
 * 8 code points becomes U+FFFD. ZWJ (U+200D) is allowed.
 *
 * The CLI does not count grapheme clusters: Intl.Segmenter follows the ICU of
 * the Node it runs on, and a cell must not change with the Node version. The
 * connector has checked that already; this check keeps the terminal safe.
 */
export function cellText(text: string): string | null {
  if (text === '') return null;
  let points = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) return null;
    if (ch === '\t' || ch === '\n' || UNSAFE_CHAR.test(ch)) return null;
    points++;
  }
  if (points > MAX_CELL_CODE_POINTS || Buffer.byteLength(text, 'utf8') > MAX_CELL_BYTES) return '�';
  return text;
}

const bad = (): never => {
  throw new ChannelEnd('bad_message');
};

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const colour = (v: unknown): number | undefined => (isInt(v) && v >= 0 && v <= 255 ? v : undefined);
const flag = (v: unknown): boolean => v === true;

interface Run {
  y: number;
  x: number;
  w: 1 | 2;
  style: { fg?: number; bg?: number; b: boolean; u: boolean; r: boolean };
  t: string[];
}

/** Checks one run against a grid of `cols` × `rows`. */
function readRun(v: unknown, cols: number, rows: number): Run {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return bad();
  const o = v as Record<string, unknown>;
  const { y, x, w, t } = o;
  if (!isInt(y) || y < 0 || y >= rows) return bad();
  if (!isInt(x) || x < 0) return bad();
  if (w !== 1 && w !== 2) return bad();
  if (!Array.isArray(t) || t.length < 1 || t.length > MAX_RUN_CELLS) return bad();
  if (!t.every((s) => typeof s === 'string')) return bad();
  if (x + w * t.length > cols) return bad();
  // A colour or flag that is not one is dropped, not the frame: it can only change a style.
  const style: Run['style'] = { b: flag(o.b), u: flag(o.u), r: flag(o.r) };
  const fg = colour(o.fg);
  const bg = colour(o.bg);
  if (fg !== undefined) style.fg = fg;
  if (bg !== undefined) style.bg = bg;
  return { y, x, w, style, t: t as string[] };
}

function readCursor(v: unknown, cols: number, rows: number): Cursor {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return bad();
  const { x, y, v: shown } = v as Record<string, unknown>;
  if (!isInt(x) || x < 0 || x >= cols) return bad();
  if (!isInt(y) || y < 0 || y >= rows) return bad();
  if (typeof shown !== 'boolean') return bad();
  return { x, y, v: shown };
}

export class ScreenGrid {
  private grid: Cell[] = [];
  private _cols = 0;
  private _rows = 0;
  private _cursor: Cursor | null = null;
  private _state: ScreenState = 'waiting';
  /** True from the first frame of a batch until the frame with `cur`. */
  private _inBatch = false;
  /** True once a snapshot started a grid; false after `screen_none` and `reset()`. */
  private hasGrid = false;

  get cols(): number {
    return this._cols;
  }

  get rows(): number {
    return this._rows;
  }

  /** Where the cursor was at the end of the last batch; null before one. */
  get cursor(): Cursor | null {
    return this._cursor;
  }

  get state(): ScreenState {
    return this._state;
  }

  /** A batch is half applied: draw nothing from the grid until it ends. */
  get inBatch(): boolean {
    return this._inBatch;
  }

  /** Back to the start, as on a new channel: no grid, nothing shown. */
  reset(): void {
    this.grid = [];
    this._cols = 0;
    this._rows = 0;
    this._cursor = null;
    this._state = 'waiting';
    this._inBatch = false;
    this.hasGrid = false;
  }

  /** The cell at column `x` of row `y`. Outside the grid: a blank. */
  cell(x: number, y: number): Cell {
    if (x < 0 || y < 0 || x >= this._cols || y >= this._rows) return BLANK;
    return this.grid[y * this._cols + x];
  }

  /**
   * Applies a `screen` or `screen_none` frame. `draw` is true when a batch
   * ended (or the screen went away) and the view should be drawn again.
   * Throws ChannelEnd('bad_message') on a frame that breaks the contract; the
   * grid is then as it was before the frame.
   */
  apply(frame: Frame): { draw: boolean } {
    if (frame.t === 'screen_none') {
      this.reset();
      this._state = 'none';
      return { draw: true };
    }
    if (frame.t !== 'screen') return bad();

    let cols = this._cols;
    let rows = this._rows;
    const snap = frame.snap !== undefined;
    if (snap) {
      if (frame.snap !== true) return bad();
      if (!isInt(frame.cols) || frame.cols < 1 || frame.cols > MAX_COLS) return bad();
      if (!isInt(frame.rows) || frame.rows < 1 || frame.rows > MAX_ROWS) return bad();
      cols = frame.cols;
      rows = frame.rows;
    } else if (!this.hasGrid) {
      return bad();
    }

    // Check everything before anything is written.
    let runs: Run[] = [];
    if (frame.runs !== undefined) {
      if (!Array.isArray(frame.runs)) return bad();
      runs = frame.runs.map((r) => readRun(r, cols, rows));
    }
    const cursor = frame.cur === undefined ? null : readCursor(frame.cur, cols, rows);

    if (snap) {
      this._cols = cols;
      this._rows = rows;
      this.grid = new Array<Cell>(cols * rows).fill(BLANK);
      this.hasGrid = true;
    }
    for (const run of runs) this.writeRun(run);

    if (!cursor) {
      this._inBatch = true;
      return { draw: false };
    }
    this._cursor = cursor;
    this._inBatch = false;
    this._state = 'shown';
    return { draw: true };
  }

  private writeRun(run: Run): void {
    let x = run.x;
    for (const raw of run.t) {
      const text = cellText(raw);
      if (text === null) {
        // Spaces of its width, each of width 1, with its style.
        for (let i = 0; i < run.w; i++) this.put(x + i, run.y, { ...run.style, t: ' ', w: 1 });
      } else {
        this.put(x, run.y, { ...run.style, t: text, w: run.w });
      }
      x += run.w;
    }
  }

  /** Writes a cell of width 1 or 2; a wide cell it cuts in half leaves a blank. */
  private put(x: number, y: number, cell: Cell): void {
    const row = y * this._cols;
    for (let i = 0; i < cell.w; i++) this.free(row, x + i);
    this.grid[row + x] = cell;
    if (cell.w === 2) this.grid[row + x + 1] = RIGHT_HALF;
  }

  /** Makes column `x` of a row a blank on its own: no wide cell covers it any more. */
  private free(row: number, x: number): void {
    const here = this.grid[row + x];
    if (here.w === 0) this.grid[row + x - 1] = BLANK;
    else if (here.w === 2) this.grid[row + x + 1] = BLANK;
    this.grid[row + x] = BLANK;
  }

  /** Every cell that is not a blank, row by row, as the test vectors list them. */
  listing(): ListedCell[] {
    const out: ListedCell[] = [];
    for (let y = 0; y < this._rows; y++) {
      for (let x = 0; x < this._cols; x++) {
        const c = this.grid[y * this._cols + x];
        if (c.w === 0 || isBlank(c)) continue;
        const l: ListedCell = { y, x, t: c.t, w: c.w };
        if (c.fg !== undefined) l.fg = c.fg;
        if (c.bg !== undefined) l.bg = c.bg;
        if (c.b) l.b = true;
        if (c.u) l.u = true;
        if (c.r) l.r = true;
        out.push(l);
      }
    }
    return out;
  }
}

/** A space of width 1 with no colour, bold, underline or reverse. */
export function isBlank(c: Cell): boolean {
  return c.t === ' ' && c.w === 1 && c.fg === undefined && c.bg === undefined && !c.b && !c.u && !c.r;
}
