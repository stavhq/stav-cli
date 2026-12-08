/**
 * The screen view of `stav agent watch`, drawn as a string for the terminal.
 *
 * The cells come from the harness's terminal, through the connector, and hold
 * other people's text. None of it may reach the terminal as anything but a
 * character in a cell. So this file writes only:
 *
 * - cell text, one cell at a time; a cell whose text still holds a control,
 *   bidi or separator code point (WATCH.md § 7a) is drawn as spaces;
 * - SGR, one number group per sequence, built from the table below and never
 *   from a value as it came: `ESC[0m`, `ESC[1m`, `ESC[4m`, `ESC[7m`,
 *   `ESC[30m`–`ESC[37m`, `ESC[90m`–`ESC[97m`, `ESC[38;5;<n>m`,
 *   `ESC[40m`–`ESC[47m`, `ESC[100m`–`ESC[107m`, `ESC[48;5;<n>m`;
 * - CUP with both numbers, `ESC[<row>;<col>H`;
 * - EL, `ESC[K` and `ESC[2K` only, never ED;
 * - `ESC[?1049h` / `ESC[?1049l` and `ESC[?25l` / `ESC[?25h`.
 *
 * `RENDER_ESCAPES` lists exactly these, for the output guard and its tests.
 *
 * After a cell that is not one ASCII character, or is wide, the next cell starts with a CUP:
 * the viewer's terminal may give the cell another width than the harness's did,
 * and that must not shift the rest of the row. The bottom-right cell of the
 * terminal is never written, so the terminal never scrolls.
 *
 * Nothing here keeps or logs a cell; it only returns the string to write.
 */

import { UNSAFE_CHAR, terminalText } from '../terminal-text.js';

const ESC = '\u001b';

/** One cell as the grid gives it. `w` 0 is the right half of a wide cell. A blank cell is `{t: ' ', w: 1}`. */
export interface RenderCell {
  t: string;
  w: 0 | 1 | 2;
  fg?: number;
  bg?: number;
  b?: boolean;
  u?: boolean;
  r?: boolean;
}

/**
 * What the renderer reads of the grid (src/agent/screen.ts). `cell(x, y)` is
 * called only for 0 ≤ x < cols, 0 ≤ y < rows. A null cursor is not shown.
 */
export interface RenderGrid {
  readonly cols: number;
  readonly rows: number;
  cell(x: number, y: number): RenderCell;
  readonly cursor: { x: number; y: number; v: boolean } | null;
}

/** The screen view when there is no grid to draw. */
export type ScreenState = 'waiting' | 'none' | 'noScreen';

export interface View {
  top: number;
  left: number;
}

export interface Term {
  cols: number;
  rows: number;
}

/** Every escape sequence this file writes, as anchored patterns. */
export const RENDER_ESCAPES: readonly RegExp[] = [
  /^\u001b\[[0-9]{1,4};[0-9]{1,4}H$/, // CUP
  /^\u001b\[(?:0|1|4|7|3[0-7]|9[0-7]|4[0-7]|10[0-7])m$/, // SGR, one code
  /^\u001b\[(?:38|48);5;(?:[0-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])m$/, // SGR, 256 colours
  /^\u001b\[2?K$/, // EL
  /^\u001b\[\?1049[hl]$/,
  /^\u001b\[\?25[hl]$/,
];

export const FIXED_ROW_START = 'Screen of ';
export const FIXED_ROW_END = ' — view only. Answer questions in the step view.';
const HINT = '  Tab or q: step view';

export const STATE_TEXT: Record<ScreenState, string> = {
  waiting: 'Waiting for the screen…',
  none: 'No harness screen now: no task runs, or the agent is not under run-harness.',
  noScreen: 'This agent has no screen.',
};

const RESET = `${ESC}[0m`;
const EL = `${ESC}[K`;
const EL_ROW = `${ESC}[2K`;
const HIDE = `${ESC}[?25l`;
const SHOW = `${ESC}[?25h`;

const cup = (row: number, col: number) => `${ESC}[${row};${col}H`;

/** A whole number of at least 0 (and at most `max`); anything else is 0. */
const count = (v: unknown, max = 9999) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), max) : 0;

const isColour = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255;

/** Columns a character of ours may take: only ASCII is sure to take one (as in steps.ts). */
const width = (char: string) => (char.codePointAt(0)! < 0x7f ? 1 : 2);

/**
 * Text of ours (an agent name, a fixed sentence) for one row: no control,
 * bidi or separator code point (LF and TAB too, which terminalText keeps),
 * and at most `columns` columns.
 */
function lineText(text: string, columns: number): string {
  const clean = terminalText(text).replace(/[\t\n]/g, ' ');
  let out = '';
  let used = 0;
  for (const char of clean) {
    const w = width(char);
    if (used + w > columns) break;
    out += char;
    used += w;
  }
  return out;
}

const textWidth = (text: string) => {
  let used = 0;
  for (const char of text) used += width(char);
  return used;
};

/** The fixed top row for a row of `columns` columns: the sentence, the agent's name shortened to fit, then a hint if there is room. */
export function fixedRow(agentName: string, columns: number): string {
  const cols = count(columns);
  const name = terminalText(agentName).replace(/[\t\n]/g, ' ');
  const room = cols - textWidth(FIXED_ROW_START) - textWidth(FIXED_ROW_END);
  let line: string;
  if (textWidth(name) <= room) {
    line = FIXED_ROW_START + name + FIXED_ROW_END;
  } else if (room >= 2) {
    line = FIXED_ROW_START + lineText(name, room - 2) + '…' + FIXED_ROW_END;
  } else {
    line = FIXED_ROW_START + '…' + FIXED_ROW_END;
  }
  if (textWidth(line) + textWidth(HINT) <= cols) line += HINT;
  return lineText(line, cols);
}

/**
 * The SGR sequences for a cell's style, each one from the table. Starts with
 * `ESC[0m`, so a style never carries over from the cell before.
 */
export function sgr(cell: Pick<RenderCell, 'fg' | 'bg' | 'b' | 'u' | 'r'>): string {
  let out = RESET;
  if (cell.b === true) out += `${ESC}[1m`;
  if (cell.u === true) out += `${ESC}[4m`;
  if (cell.r === true) out += `${ESC}[7m`;
  if (isColour(cell.fg)) {
    const n = cell.fg;
    out += n < 8 ? `${ESC}[${30 + n}m` : n < 16 ? `${ESC}[${90 + n - 8}m` : `${ESC}[38;5;${n}m`;
  }
  if (isColour(cell.bg)) {
    const n = cell.bg;
    out += n < 8 ? `${ESC}[${40 + n}m` : n < 16 ? `${ESC}[${100 + n - 8}m` : `${ESC}[48;5;${n}m`;
  }
  return out;
}

/**
 * The text of a cell as it may be written: one grid cell's own text, or
 * spaces of its width when it holds a code point of the cell rule's set
 * (WATCH.md § 7a; LF and TAB included). The grid checked it already; this is
 * the second check, so the renderer stays safe whatever the grid lets through.
 */
function cellText(cell: RenderCell, w: 1 | 2): string {
  const t = typeof cell.t === 'string' ? cell.t : '';
  if (t === '' || /[\t\n]/.test(t) || UNSAFE_CHAR.test(t)) return ' '.repeat(w);
  // Two or more ASCII characters are never one grapheme: the connector would
  // not send it (§ 7a), and drawn as it is it would push the row along.
  if (t.length > 1 && isAscii(t)) return '\ufffd';
  return t;
}

const isAscii = (t: string) => /^[\x20-\x7e]*$/.test(t);

/** Enter the screen view: the alternate screen, no cursor, every row cleared. */
export function enter(term: Term): string {
  const rows = count(term.rows);
  let out = `${ESC}[?1049h${HIDE}${RESET}`;
  for (let r = 1; r <= rows; r++) out += cup(r, 1) + EL_ROW;
  return out;
}

/** Leave the screen view: plain style, the cursor back, the normal screen back. */
export function leave(): string {
  return `${RESET}${SHOW}${ESC}[?1049l`;
}

/** Rows of the grid the terminal shows: all but the fixed row. */
const shownRows = (term: Term) => Math.max(0, count(term.rows) - 1);

/** Keep the view inside the grid: `top` and `left` from 0 to as far as the grid goes past the terminal. */
export function clampView(view: View, grid: { cols: number; rows: number } | null, term: Term): View {
  if (!grid) return { top: 0, left: 0 };
  const maxTop = Math.max(0, count(grid.rows) - shownRows(term));
  const maxLeft = Math.max(0, count(grid.cols) - count(term.cols));
  const clamp = (v: number, max: number) => Math.min(Math.max(0, Number.isFinite(v) ? Math.floor(v) : 0), max);
  return { top: clamp(view.top, maxTop), left: clamp(view.left, maxLeft) };
}

export type ScrollKey = 'up' | 'down' | 'left' | 'right' | 'pageUp' | 'pageDown';

/** Move the view for a key. Nothing is sent anywhere: the view is the CLI's own. */
export function scroll(view: View, key: ScrollKey, grid: { cols: number; rows: number } | null, term: Term): View {
  const page = Math.max(1, shownRows(term) - 1);
  const step = { up: [-1, 0], down: [1, 0], left: [0, -1], right: [0, 1], pageUp: [-page, 0], pageDown: [page, 0] }[key];
  return clampView({ top: view.top + step[0], left: view.left + step[1] }, grid, term);
}

/**
 * The whole screen view as one string: the fixed row, then the grid (or the
 * state's sentence) cropped to the terminal from `view`, then the cursor.
 */
export function render(source: RenderGrid | ScreenState, view: View, term: Term, agentName: string): string {
  const cols = count(term.cols);
  const rows = count(term.rows);
  const out: string[] = [HIDE, RESET];
  if (rows === 0 || cols === 0) return out.join('');

  /** Columns that may be written on terminal row `r` (1-based): never the bottom-right cell. */
  const room = (r: number) => (r === rows ? cols - 1 : cols);

  // The fixed row: our own text, with non-ASCII in it, so clear the row first.
  out.push(cup(1, 1), EL_ROW, lineText(fixedRow(agentName, cols), room(1)));

  if (typeof source === 'string') {
    const text = STATE_TEXT[source] ?? STATE_TEXT.waiting;
    for (let r = 2; r <= rows; r++) {
      out.push(cup(r, 1), EL_ROW);
      if (r === 2) out.push(lineText(text, room(r)));
    }
    return out.join('');
  }

  const grid = source;
  const gridCols = count(grid.cols, 1000);
  const gridRows = count(grid.rows, 500);
  const v = clampView(view, { cols: gridCols, rows: gridRows }, term);

  for (let r = 2; r <= rows; r++) {
    const gy = v.top + r - 2;
    const avail = room(r);
    out.push(cup(r, 1), RESET);
    if (gy >= gridRows || avail <= 0) {
      out.push(EL);
      continue;
    }
    let style = RESET;
    let used = 0; // columns written on this row; the cursor is at used + 1
    let gx = v.left;
    while (used < avail && gx < gridCols) {
      const cell = grid.cell(gx, gy);
      const w: 1 | 2 = cell.w === 2 ? 2 : 1;
      let text: string;
      let take: number;
      let cellStyle: string;
      if (cell.w === 0) {
        // The right half of a wide cell whose left half is cut off at the left edge.
        text = ' ';
        take = 1;
        cellStyle = RESET;
      } else if (w === 2 && used + 2 > avail) {
        // A wide cell that would go past the right edge (or into the bottom-right cell).
        text = ' ';
        take = 1;
        cellStyle = RESET;
      } else {
        text = cellText(cell, w);
        take = w;
        cellStyle = sgr(cell);
        // On the bottom row a cell of several code points (an emoji sequence a
        // terminal may not join) could take up to two columns each, wrap and
        // scroll the screen. Draw it only where even that ends inside the row.
        const points = [...text].length;
        if (r === rows && points > 1 && used + 2 * points > cols - 1 && text.trim() !== '') text = ' '.repeat(w);
      }
      if (cellStyle !== style) {
        out.push(cellStyle);
        style = cellStyle;
      }
      out.push(text);
      used += take;
      gx += take;
      if ((take === 2 || text.length !== 1 || !isAscii(text)) && used < cols) out.push(cup(r, used + 1));
    }
    if (used < avail || (r === rows && used < cols)) {
      if (style !== RESET) out.push(RESET);
      out.push(EL);
    }
  }

  const { x, y, v: visible } = grid.cursor ?? { x: 0, y: 0, v: false };
  const cx = typeof x === 'number' ? x - v.left : -1;
  const cy = typeof y === 'number' ? y - v.top : -1;
  if (visible === true && Number.isInteger(cx) && Number.isInteger(cy) && cx >= 0 && cx < cols && cy >= 0 && cy < rows - 1) {
    out.push(RESET, cup(cy + 2, cx + 1), SHOW);
  }
  return out.join('');
}
