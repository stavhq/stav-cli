/** Questions in the terminal. Never asked when there is no terminal. */

import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

import { StavError } from './errors.js';
import { terminalText } from './terminal-text.js';

export interface Prompter {
  readonly interactive: boolean;
  ask(question: string): Promise<string>;
}

export const terminal: Prompter = {
  interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  async ask(question) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return (await rl.question(terminalText(question))).trim();
    } finally {
      rl.close();
    }
  },
};

export async function confirm(p: Prompter, question: string): Promise<boolean> {
  const answer = (await p.ask(`${question} [y/N] `)).toLowerCase();
  return answer === 'y' || answer === 'yes';
}

/** After a line, this long without a key means that it was not the first of a paste. */
const PASTE_MS = 100;

/**
 * A question on stdout, for what must not go to a stderr that is sent
 * elsewhere. `hidden` shows nothing of what is typed. `signal` takes the
 * question back. `freshMs` throws away what is typed until no key came for so
 * long: it was meant for something else. `oneLine` refuses a paste of more
 * lines, of which only the first would be the answer, and asks again.
 */
export function askHere(
  question: string,
  o: { hidden?: boolean; signal?: AbortSignal; freshMs?: number; oneLine?: boolean; pasteMs?: number } = {},
  io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream & { columns?: number } } = { input: process.stdin, output: process.stdout },
): Promise<string> {
  let muted = o.freshMs !== undefined;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) io.output.write(chunk as Buffer);
      done();
    },
  });
  // Without the width, an answer over more than one row is drawn wrong.
  Object.defineProperty(output, 'columns', { get: () => io.output.columns });
  const resized = () => output.emit('resize');
  io.output.on('resize', resized);
  const rl = createInterface({ input: io.input, output, terminal: true, historySize: 0 });
  let answered = false;
  /** Waits until no key came for `ms`. */
  const quiet = (ms: number) => new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      io.input.off('keypress', key);
      o.signal?.removeEventListener('abort', aborted);
    };
    const over = () => {
      stop();
      resolve();
    };
    const aborted = () => {
      stop();
      reject(o.signal!.reason as Error);
    };
    let timer = setTimeout(over, ms);
    const key = () => {
      clearTimeout(timer);
      timer = setTimeout(over, ms);
    };
    io.input.on('keypress', key);
    if (o.signal?.aborted) aborted();
    else o.signal?.addEventListener('abort', aborted, { once: true });
  });
  /** Takes away a half line. Whole ones went to nobody. */
  const clear = () => {
    rl.write(null, { ctrl: true, name: 'e' });
    rl.write(null, { ctrl: true, name: 'u' });
  };
  return new Promise<string>((resolve, reject) => {
    // Raw mode takes Ctrl-C as a key: give it back as the signal it would be.
    // Whoever handles that ends the program, so the question never ends.
    let interrupted = false;
    rl.once('SIGINT', () => {
      interrupted = true;
      rl.close();
      io.output.write('\n');
      // A handler is called at once: the signal itself could come after the last thing to wait for.
      if (!process.emit('SIGINT', 'SIGINT')) process.kill(process.pid, 'SIGINT');
    });
    const fail = () => {
      if (!interrupted) reject(o.signal?.aborted ? o.signal.reason : new StavError('Cancelled.', 'cancelled'));
    };
    rl.once('close', fail);
    const ask = async () => {
      if (o.freshMs !== undefined) {
        await quiet(o.freshMs);
        clear();
        muted = false;
      }
      for (;;) {
        const pending = rl.question(terminalText(question), { signal: o.signal });
        muted = o.hidden === true;
        let lines = 0;
        const count = () => {
          lines++;
          if (o.oneLine) muted = true; // the rest of a paste
        };
        rl.on('line', count);
        try {
          const answer = await pending;
          if (!o.oneLine) return answer;
          muted = true;
          await quiet(o.pasteMs ?? PASTE_MS);
          const more = lines > 0 || rl.line !== '';
          clear();
          muted = false;
          if (!more) return answer;
        } finally {
          rl.off('line', count);
        }
        io.output.write('An answer is one line, and that was more. Nothing was sent.\n');
      }
    };
    ask().then((answer) => {
      answered = true;
      resolve(answer.trim());
    }, fail);
  }).finally(() => {
    io.output.off('resize', resized);
    rl.close();
    if (muted || !answered) io.output.write('\n');
  });
}

/** What `rawKeys` needs of stdin. */
export interface KeyInput {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: 'data', fn: (chunk: Buffer | string) => void): unknown;
  off(event: 'data', fn: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/**
 * The keys as they are typed, in raw mode, until the returned function is
 * called. Raw mode sends no signal for Ctrl-C or Ctrl-Z: they come as keys
 * ("\u0003", "\u001a"), and whoever reads them decides. Stopping gives the
 * input back whole: no listener of ours, raw mode off, paused, so a question
 * (askHere) can take it, and `rawKeys` can take it again after.
 */
export function rawKeys(input: KeyInput, fn: (key: string) => void): () => void {
  const data = (chunk: Buffer | string) => fn(typeof chunk === 'string' ? chunk : chunk.toString('latin1'));
  if (input.isTTY) input.setRawMode?.(true);
  input.on('data', data);
  input.resume();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    input.off('data', data);
    if (input.isTTY) input.setRawMode?.(false);
    input.pause();
  };
}
