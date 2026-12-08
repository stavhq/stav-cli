/**
 * The output check of "stav agent watch" (P4c-3).
 *
 * While the screen view can be drawn, everything the CLI writes to the
 * terminal passes through here: stdout, stderr and the Writable that
 * readline draws the question in. The renderer only ever writes cell text
 * that passed the cell character rule, so this is the second wall: should a
 * cell, a step or a message ever carry an escape sequence, the terminal never
 * runs it.
 *
 * What passes:
 * - text without a character of the `terminalText()` unsafe set (ZWJ is not
 *   in it, so emoji ZWJ sequences pass), line feed and tab;
 * - carriage return, only directly before a line feed (readline ends a line
 *   with "\r\n"); a lone one could draw over a line;
 * - the escape sequences in `isAllowedEscape()`: what the screen renderer
 *   writes and what readline writes for a question (measured in the tests,
 *   on typing, delete, the arrow keys, Home/End, Ctrl-L and a wrapped line).
 *
 * Everything else is replaced with U+FFFD, never thrown. For an escape
 * sequence that is not on the list only the ESC is replaced, and what came
 * after it goes on as text and is checked as text. It never waits for an OSC
 * or DCS terminator, so an unterminated string cannot eat later output.
 *
 * The check keeps state between writes: a sequence or a UTF-8 character split
 * over two writes is checked whole. Each stream has its own guard.
 *
 * "Never ED" is a rule of the renderer; readline clears with ED 0 (ESC[0J),
 * so the guard lets ED 0 pass, and no other ED.
 */

import { StringDecoder } from 'node:string_decoder';

import { UNSAFE_CHAR } from '../terminal-text.js';

const ESC = '\u001b';
const REPLACEMENT = '�';
/** A partial sequence longer than this is refused. */
const MAX_PENDING = 32;

/** One number of a parameter: at most 4 digits, so no huge move. */
const N = '\\d{0,4}';
const MOVES = new RegExp(`^${N}[ABCDG]$`); // CUU CUD CUF CUB CHA
const CUP = new RegExp(`^(?:${N}(?:;${N})?)?H$`);
const EL = /^[012]?K$/;
const ED = /^0?J$/;
const MODES = /^\?(?:25|1049)[hl]$/;
const SGR = /^[\d;]{0,40}m$/;

function sgrAllowed(params: string): boolean {
  const ps = params === '' ? ['0'] : params.split(';');
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i];
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number(p);
    if (n === 38 || n === 48) {
      const n5 = ps[i + 1];
      const c = ps[i + 2];
      if (n5 !== '5' || c === undefined || !/^\d{1,3}$/.test(c) || Number(c) > 255) return false;
      i += 2;
      continue;
    }
    if (n === 0 || n === 1 || n === 4 || n === 7) continue;
    if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) continue;
    if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) continue;
    return false;
  }
  return true;
}

/**
 * Whether one whole escape sequence (starting with ESC) may reach the
 * terminal. The list: CUP, CHA, CUU/CUD/CUF/CUB, EL 0/1/2, ED 0, SGR from the
 * renderer's table (0, 1, 4, 7, 30–37, 90–97, 38;5;n, 40–47, 100–107,
 * 48;5;n), ?25h/l and ?1049h/l.
 */
export function isAllowedEscape(seq: string): boolean {
  if (!seq.startsWith(`${ESC}[`)) return false;
  const body = seq.slice(2);
  if (MOVES.test(body) || CUP.test(body) || EL.test(body) || ED.test(body) || MODES.test(body)) return true;
  if (SGR.test(body)) return sgrAllowed(body.slice(0, -1));
  return false;
}

/** A whole CSI at the start of `text`, or null. */
const CSI_AT = /^\u001b\[[0-?]*[ -/]*[@-~]/;

/**
 * Everything in `text` a guarded terminal must never get: escape sequences
 * that are not allowed (a lone ESC, OSC, DCS, a CSI off the list), unsafe
 * characters, and a carriage return not before a line feed. Empty when the
 * text is clean. For tests (the byte scan of a whole session).
 */
export function findUnsafe(text: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    if (ch === ESC) {
      const m = CSI_AT.exec(text.slice(i, i + 64));
      if (m && isAllowedEscape(m[0])) {
        i += m[0].length;
        continue;
      }
      found.push(m ? m[0] : text.slice(i, i + 8));
      i += 1;
      continue;
    }
    if (ch === '\r') {
      if (text[i + 1] !== '\n') found.push(ch);
      i += 1;
      continue;
    }
    if (UNSAFE_CHAR.test(ch)) found.push(ch);
    i += ch.length;
  }
  return found;
}

export type WriteFn = (chunk: unknown, encoding?: unknown, cb?: unknown) => boolean;

export interface OutputGuard {
  /** Checks one chunk; returns what may be written now. Never throws. */
  filter(chunk: string | Uint8Array, encoding?: BufferEncoding): string;
  /** What was held back (a partial sequence or character), made safe. */
  flush(): string;
  /** A `write` with the same forms as `stream.write`, that checks first. */
  wrap(write: WriteFn): WriteFn;
}

export function makeGuard(): OutputGuard {
  const decoder = new StringDecoder('utf8');
  /** A partial escape sequence, or a carriage return waiting for its line feed. */
  let pending = '';

  const run = (input: string): string => {
    let out = '';
    const s = pending + input;
    pending = '';
    let i = 0;
    /** Refuses the ESC at `i`: it becomes U+FFFD, and what follows is read on as text. */
    const refuse = () => {
      out += REPLACEMENT;
      i += 1;
    };
    while (i < s.length) {
      const ch = String.fromCodePoint(s.codePointAt(i)!);
      if (ch === '\r') {
        if (i + 1 >= s.length) {
          pending = '\r';
          i += 1;
          break;
        }
        if (s[i + 1] === '\n') {
          out += '\r\n';
          i += 2;
        } else {
          out += REPLACEMENT;
          i += 1;
        }
        continue;
      }
      if (ch === ESC) {
        // Collect the sequence: ESC [ params intermediates final.
        let j = i + 1;
        if (j >= s.length) {
          pending = s.slice(i);
          i = s.length;
          break;
        }
        if (s[j] !== '[') {
          refuse();
          continue;
        }
        j++;
        while (j < s.length && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f && j - i < MAX_PENDING) j++;
        while (j < s.length && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f && j - i < MAX_PENDING) j++;
        if (j - i >= MAX_PENDING) {
          refuse();
          continue;
        }
        if (j >= s.length) {
          pending = s.slice(i);
          i = s.length;
          break;
        }
        const final = s.charCodeAt(j);
        const seq = s.slice(i, j + 1);
        if (final >= 0x40 && final <= 0x7e && isAllowedEscape(seq)) {
          out += seq;
          i = j + 1;
          continue;
        }
        // Not on the list, or broken by another character: only the ESC goes.
        refuse();
        continue;
      }
      out += UNSAFE_CHAR.test(ch) ? REPLACEMENT : ch;
      i += ch.length;
    }
    return out;
  };

  const filter = (chunk: string | Uint8Array, encoding?: BufferEncoding): string => {
    try {
      let text: string;
      if (typeof chunk === 'string') {
        if (encoding && encoding !== 'utf8' && encoding !== 'utf-8') {
          text = decoder.write(Buffer.from(chunk, encoding));
        } else {
          // A half character held from bytes before cannot be finished by a string.
          text = decoder.end() + chunk;
        }
      } else {
        text = decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
      return run(text);
    } catch {
      // Never throw, and never pass what could not be checked.
      pending = '';
      return REPLACEMENT;
    }
  };

  const flush = (): string => {
    try {
      const rest = run(decoder.end());
      const held = pending;
      pending = '';
      if (held === '') return rest;
      // Nothing more comes: the held part can never become a whole sequence.
      // After its ESC (or CR) it holds only printable ASCII.
      return rest + REPLACEMENT + run(held.slice(1));
    } catch {
      pending = '';
      return '';
    }
  };

  const wrap = (write: WriteFn): WriteFn => (chunk, encoding, cb) => {
    let enc: BufferEncoding | undefined;
    let done = cb;
    if (typeof encoding === 'function') {
      done = encoding;
    } else if (typeof encoding === 'string') {
      enc = encoding as BufferEncoding;
    }
    const safe = typeof chunk === 'string' || chunk instanceof Uint8Array ? filter(chunk, enc) : filter(String(chunk));
    return done === undefined ? write(safe, 'utf8') : write(safe, 'utf8', done);
  };

  return { filter, flush, wrap };
}

/**
 * Puts a guard on `stream.write` until the returned function is called. That
 * function writes what the guard still held (made safe) and gives the stream
 * its own `write` back. Calling it twice does nothing more.
 */
export function installGuard(stream: NodeJS.WritableStream): () => void {
  const guard = makeGuard();
  const s = stream as unknown as { write: WriteFn };
  const hadOwn = Object.prototype.hasOwnProperty.call(stream, 'write');
  const own = s.write;
  const original: WriteFn = own.bind(stream);
  const guarded = guard.wrap(original);
  s.write = guarded;
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    if (s.write === guarded) {
      if (hadOwn) s.write = own;
      else delete (s as { write?: WriteFn }).write;
    }
    const rest = guard.flush();
    if (rest !== '') original(rest, 'utf8');
  };
}
