/**
 * The screen view of `stav agent watch` (WATCH.md § 5 "The screen"): which
 * view is on top, the keys, the `screen_on` / `screen_off` / `screen_read`
 * frames, and the step-view text that comes while the screen is shown.
 *
 * The step view stays the default. Tab switches; `q` goes back too. The arrow
 * keys and Page Up / Page Down move the screen view here only: nothing is
 * sent for them. An open question always brings the step view back at once.
 *
 * What the person sees of the screen is drawn from the grid only at the end
 * of a batch, and never written anywhere else: no file, no log.
 */

import type { Channel, Frame } from './relay.js';
import { ScreenGrid } from './screen.js';
import { clampView, enter, leave, render, scroll, type ScreenState as Shown, type ScrollKey, type Term, type View as Offsets } from './screen-render.js';

/** `screen_read` goes at least once for each this many screen bytes (WATCH.md § 5). */
export const SCREEN_ACK = 32 * 1024;

/**
 * Step-view text kept while the screen view is up, in characters. The steps
 * are still shown to the printer and still called read, so the connector
 * never holds them back; only what this terminal shows later is cut.
 */
export const MAX_BACKLOG = 1024 * 1024;

const LEFT_OUT = '● Some steps were left out here: more came while the screen was shown than this terminal keeps.\n';

export interface ScreenViewDeps {
  /** Writes to the terminal; resolves when it is out. */
  write(text: string): Promise<void>;
  columns(): number;
  rows(): number;
  onResize(fn: () => void): () => void;
  keys(fn: (key: string) => void): () => void;
  /** The same as Ctrl-C as a signal. */
  interrupt(): void;
  /** What the step view still has to write before another screen covers it (StepPrinter.close()). */
  closeLine(): string;
  /** How long a connector has to answer `screen_on` before "This agent has no screen". */
  noScreenMs: number;
  /** The least time between two switches the keys make (default SWITCH_MS); 0 switches at once. */
  switchMs?: number;
}

/**
 * Keys switch the view at most this often. Each switch sends `screen_on` or
 * `screen_off`, which the relay counts as at least 64 bytes against the
 * viewer's 64 KiB/s (WATCH.md § 7): a paste with thousands of Tabs must not
 * close the channel. A later key only moves the view the switch will go to.
 */
export const SWITCH_MS = 150;

const KEYS: [RegExp, ScrollKey][] = [
  [/^\u001b[[O]A/, 'up'],
  [/^\u001b[[O]B/, 'down'],
  [/^\u001b[[O]C/, 'right'],
  [/^\u001b[[O]D/, 'left'],
  [/^\u001b\[5~/, 'pageUp'],
  [/^\u001b\[6~/, 'pageDown'],
];
/** Any other CSI, which is skipped whole. */
const OTHER_CSI = /^\u001b\[[0-?]{0,256}[ -/]{0,16}[@-~]/;

export class ScreenView {
  readonly grid = new ScreenGrid();
  /** The agent's name, for the fixed row. */
  name = '';
  /** The screen view is on top (the alternate screen is in use). */
  private up = false;
  private over = false;
  private channel: Channel | null = null;
  /** The channel `screen_on` was sent on and not taken back by `screen_off`. */
  private onFor: Channel | null = null;
  /** Bytes of `screen` and `screen_none` frames since `open` on this channel, and what `screen_read` said. */
  private received = 0;
  private acked = 0;
  /** A batch ended (or the screen went away) since `screen_on`: what the grid holds is worth drawing. */
  private fresh = false;
  /** No answer to `screen_on` in time: an older connector. */
  private noScreen = false;
  /** A screen frame came since the last `screen_on`. */
  private heard = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private offsets: Offsets = { top: 0, left: 0 };
  private backlog: string[] = [];
  private backlogSize = 0;
  private cut = false;
  private stopKeys: (() => void) | null = null;
  private paused = 0;
  private readonly stopResize: () => void;
  /** The view the keys asked for and not switched to yet: true is the screen view. */
  private want: boolean | null = null;
  private lastSwitch = -Infinity;
  private switchTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly d: ScreenViewDeps) {
    this.stopResize = d.onResize(() => {
      if (this.up) void this.draw().catch(() => undefined);
    });
  }

  get shown(): boolean {
    return this.up;
  }

  /** Takes the keys (raw mode). Again after a question, unless the view is over. */
  startKeys() {
    if (this.over || this.stopKeys || this.paused) return;
    this.stopKeys = this.d.keys((k) => this.keys(k));
  }

  /** Gives the terminal's input back, for a question. */
  pauseKeys() {
    this.paused++;
    this.stopKeys?.();
    this.stopKeys = null;
  }

  resumeKeys() {
    this.paused = Math.max(0, this.paused - 1);
    this.startKeys();
  }

  /**
   * A new channel, after `open` or a resume: the connector starts the screen
   * again from nothing on it, so the grid and the count start again too.
   */
  connected(ch: Channel) {
    this.channel = ch;
    this.onFor = null;
    this.grid.reset();
    this.received = 0;
    this.acked = 0;
    this.fresh = false;
    this.noScreen = false;
    this.clearTimer();
    if (!this.up) return;
    this.sendOn();
    void this.draw().catch(() => undefined);
  }

  /** A `screen` or `screen_none` frame of `size` bytes. A frame that breaks the contract throws ChannelEnd. */
  async frame(f: Frame, size: number): Promise<void> {
    this.received += size;
    const { draw } = this.grid.apply(f);
    this.clearTimer();
    this.noScreen = false;
    this.heard = true;
    // Drawn or not, and also after screen_off: the connector sends nothing more once 256 KiB are not counted.
    if (draw || this.received - this.acked >= SCREEN_ACK) {
      if (this.send({ t: 'screen_read', n: this.received })) this.acked = this.received;
    }
    if (!draw) return;
    this.fresh = true;
    if (this.up) await this.draw();
  }

  /**
   * Text for the step view: written now, or kept while the screen is on top
   * and written when the step view comes back. When more is kept than
   * MAX_BACKLOG, the oldest goes, and what is left starts after a line feed,
   * so every line of an agent's text still starts with the mark (steps.ts).
   */
  out(text: string): Promise<void> {
    if (!this.up || !text) return this.d.write(text);
    this.backlog.push(text);
    this.backlogSize += text.length;
    while (this.backlogSize > MAX_BACKLOG && this.backlog.length > 1) {
      this.backlogSize -= this.backlog.shift()!.length;
      this.cut = true;
    }
    return Promise.resolve();
  }

  /** The step view on top again, at once (an open question). The screen stops being sent. */
  toSteps(): Promise<void> {
    this.cancelSwitch();
    return this.steps();
  }

  /** The screen view on top, at once. The connector is asked for the screen. */
  toScreen(): Promise<void> {
    this.cancelSwitch();
    return this.screen();
  }

  private steps(): Promise<void> {
    if (!this.up) return Promise.resolve();
    this.lastSwitch = performance.now();
    this.up = false;
    if (this.onFor && this.onFor === this.channel) this.send({ t: 'screen_off' });
    this.onFor = null;
    this.clearTimer();
    return this.d.write(leave() + this.takeBacklog());
  }

  private screen(): Promise<void> {
    if (this.up || this.over) return Promise.resolve();
    this.lastSwitch = performance.now();
    // The step view ends at the start of a line: the text kept meanwhile goes on from there.
    const closing = this.d.closeLine();
    this.up = true;
    // What the grid held before is old: wait for the snapshot screen_on brings.
    this.fresh = false;
    this.noScreen = false;
    this.offsets = { top: 0, left: 0 };
    this.sendOn();
    const term = this.term();
    return this.d.write(closing + enter(term) + this.picture(term));
  }

  /**
   * The view is over: no keys, no timer, the normal screen back, and what the
   * step view kept is written. Once only; everything after it does nothing.
   */
  stop(): Promise<void> {
    if (this.over) return Promise.resolve();
    this.over = true;
    this.stopKeys?.();
    this.stopKeys = null;
    this.stopResize();
    this.clearTimer();
    this.cancelSwitch();
    if (!this.up) return Promise.resolve();
    this.up = false;
    return this.d.write(leave() + this.takeBacklog());
  }

  /** Keys as they came from the terminal in raw mode. Nothing typed is ever written back. */
  keys(chunk: string) {
    if (this.over) return;
    // Ctrl-C anywhere in a chunk is the interrupt, at once, whatever came before it
    // (an ESC from Alt+Ctrl-C included): raw mode sends no SIGINT, so this is the only way.
    if (chunk.includes('\u0003')) {
      this.d.interrupt();
      return;
    }
    // The view the keys of this chunk lead to: Tabs and q only move the target, and
    // the view switches once at the end (merged, and no more often than switchMs).
    let target = this.want ?? this.up;
    for (let i = 0; i < chunk.length; ) {
      const rest = chunk.slice(i, i + 32);
      const c = chunk[i];
      if (c === '\t') {
        target = !target;
        i++;
        continue;
      }
      if (c === 'q') {
        target = false;
        i++;
        continue;
      }
      if (c === '\u001b') {
        const move = KEYS.find(([re]) => re.test(rest));
        if (move) {
          if (this.up) this.scroll(move[1]);
          i += move[0].exec(rest)![0].length;
          continue;
        }
        // Against the whole rest of the chunk: a long report must be skipped whole, not cut.
        const other = OTHER_CSI.exec(chunk.slice(i, i + 300));
        // Alt+key is ESC and the key: skipped whole, unless the key is a control,
        // which is then read on its own.
        const next = rest.charCodeAt(1);
        i += other ? other[0].length : next >= 0x20 && next !== 0x7f ? 2 : 1;
        continue;
      }
      // Ctrl-Z and every other key: nothing.
      i++;
    }
    this.want = target;
    this.settle();
  }

  /** Switches to the view the keys want, when the last switch is old enough; else later. */
  private settle() {
    if (this.over || this.want === null || this.switchTimer) return;
    if (this.want === this.up) {
      this.want = null;
      return;
    }
    const wait = this.lastSwitch + (this.d.switchMs ?? SWITCH_MS) - performance.now();
    if (wait > 0) {
      this.switchTimer = setTimeout(() => {
        this.switchTimer = null;
        this.settle();
      }, wait);
      this.switchTimer.unref?.();
      return;
    }
    const to = this.want;
    this.want = null;
    void (to ? this.screen() : this.steps()).catch(() => undefined);
  }

  private cancelSwitch() {
    this.want = null;
    if (this.switchTimer) clearTimeout(this.switchTimer);
    this.switchTimer = null;
  }

  private scroll(key: ScrollKey) {
    const grid = this.gridShown();
    if (!grid) return;
    this.offsets = scroll(this.offsets, key, grid, this.term());
    void this.draw().catch(() => undefined);
  }

  private term(): Term {
    return { cols: this.d.columns(), rows: this.d.rows() };
  }

  /** The grid when it may be drawn: a whole batch came since screen_on, and none is half applied. */
  private gridShown(): ScreenGrid | null {
    return this.fresh && !this.grid.inBatch && this.grid.state === 'shown' ? this.grid : null;
  }

  private picture(term: Term): string {
    const grid = this.gridShown();
    let source: ScreenGrid | Shown;
    if (grid) source = grid;
    else if (this.fresh && this.grid.state === 'none') source = 'none';
    else source = this.noScreen ? 'noScreen' : 'waiting';
    this.offsets = clampView(this.offsets, grid, term);
    return render(source, this.offsets, term, this.name);
  }

  /**
   * Draws the screen view again. A batch that is half applied is never drawn:
   * its end draws it (WATCH.md § 5: "the viewer draws then, never before").
   */
  private draw(): Promise<void> {
    if (!this.up || this.over) return Promise.resolve();
    if (this.fresh && this.grid.inBatch) return Promise.resolve();
    return this.d.write(this.picture(this.term()));
  }

  private sendOn() {
    if (!this.channel || this.onFor === this.channel) return;
    if (!this.send({ t: 'screen_on' })) return;
    this.onFor = this.channel;
    this.heard = false;
    this.clearTimer();
    // A connector of 0.3.0 skips screen_on and never answers.
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.heard) return;
      this.noScreen = true;
      void this.draw().catch(() => undefined);
    }, this.d.noScreenMs);
    this.timer.unref?.();
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** False when the connection has ended: what comes next says why. */
  private send(f: Frame): boolean {
    try {
      this.channel?.send(f);
      return this.channel !== null;
    } catch {
      return false;
    }
  }

  private takeBacklog(): string {
    let text = this.backlog.join('');
    if (this.cut) {
      const nl = text.indexOf('\n');
      text = LEFT_OUT + (nl < 0 ? '' : text.slice(nl + 1));
    }
    this.backlog = [];
    this.backlogSize = 0;
    this.cut = false;
    return text;
  }
}
