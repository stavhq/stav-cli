/**
 * The steps of a task as lines in the terminal.
 *
 * The text of a step comes from an agent that reads other people's text, so
 * none of it may look like a line of ours. Every line of it starts with
 * `MARK`: control characters are gone (terminalText), a line feed starts a new
 * marked line, and a long line is broken here, because a line the terminal
 * breaks itself would go on at the left edge. Only our own fixed words start
 * a line without the mark.
 */

import { terminalText } from '../terminal-text.js';
import type { Frame } from './relay.js';

export const MARK = '│ ';

/** At most this many columns: only ASCII is sure to take one, a terminal may show § or ø in two. */
const width = (char: string) => (char.codePointAt(0)! < 0x7f ? 1 : 2);

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isText = (v: unknown): v is string => typeof v === 'string';

/** A code the connector or the relay sent, or `unknown`. It goes on lines of ours. */
export const word = (v: unknown) => (isText(v) && /^[a-z0-9_]{1,64}$/.test(v) ? v : 'unknown');

const QUESTIONS: Record<string, string> = {
  needs_approval: '● The agent asks for your approval',
  needs_login: '● The agent asks you to sign in where its data is',
  needs_access: '● The agent asks for access',
};

const END_STATES: Record<string, string> = { done: 'done', cannot: 'the agent could not do it', failed: 'failed' };

export class StepPrinter {
  /** The text that goes on: which one, and how many columns its last line has. Null at the start of a line. */
  private open: { key: string; column: number } | null = null;

  constructor(private readonly columns: () => number) {}

  /** What to write before a line of ours. */
  close(): string {
    const out = this.open?.column ? '\n' : '';
    this.open = null;
    return out;
  }

  private line(text: string): string {
    return `${this.close()}${text}\n`;
  }

  /** `first` and then `rest` start the lines. */
  private marked(text: string, first = MARK, rest = MARK): string {
    const limit = Math.max(8, this.columns() - 1);
    let mark = first;
    let out = '';
    for (const char of terminalText(text.replace(/\r\n/g, '\n')).replace(/\t/g, ' ')) {
      if (char === '\n') {
        out += this.open!.column ? '\n' : `${MARK}\n`;
        this.open!.column = 0;
        continue;
      }
      if (this.open!.column + width(char) > limit && this.open!.column > mark.length) {
        out += '\n';
        this.open!.column = 0;
      }
      if (!this.open!.column) {
        out += mark;
        this.open!.column = mark.length;
        mark = rest;
      }
      out += char;
      this.open!.column += width(char);
    }
    return out;
  }

  /** A text under a heading of ours. With `more` the next step of the same text goes on where it ended. */
  private text(key: string, heading: string, text: string, more: boolean): string {
    let out = '';
    if (this.open?.key !== key) {
      out = this.line(heading);
      this.open = { key, column: 0 };
    }
    out += this.marked(text);
    return more ? out : out + this.close();
  }

  /**
   * A question. A choice's number stands left of the mark, where no text of
   * the agent can come: not from the question, not from a long choice.
   */
  question(reason: string, text: string, choices: string[]): string {
    let out = this.text('question', QUESTIONS[reason] ?? '● The agent has a question', text, false);
    if (choices.length) out += this.line('● You can answer');
    for (const [i, choice] of choices.entries()) {
      this.open = { key: 'choice', column: 0 };
      out += this.marked(terminalText(choice).replace(/\s+/g, ' ').trim() || ' ', `${i + 1} ${MARK}`, `  ${MARK}`) + this.close();
    }
    return out;
  }

  /** The step as it goes to the terminal. Empty for a kind this version does not know. */
  step(f: Frame): string {
    const key = [f.task, f.call, f.kind, f.id, f.reasoning].join(' ');
    const text = isText(f.text) ? f.text : '';
    const more = f.more === true;
    switch (f.kind) {
      case 'start':
        return this.line(`● A task started at ${isNumber(f.at) ? clock(f.at) : 'an unknown time'}.`);
      case 'prompt':
        return this.text(key, '● To the model', text, more);
      case 'text':
        return this.text(key, f.reasoning === true ? '● The model thinks' : '● The model', text, more);
      case 'tool_call':
        // The name comes from the agent too: it gets a marked line of its own.
        return this.text(key, '● The model calls a tool', this.open?.key === key ? text : `${isText(f.name) ? f.name : ''}\n${text}`, more);
      case 'tool_result':
        return this.text(key, f.error === true ? '● The tool gave an error' : '● The tool gave', text, more);
      case 'refused':
        return this.text(key, '● A model call was refused', text, more);
      case 'usage': {
        const parts = [];
        if (isNumber(f.input_tokens)) parts.push(`${f.input_tokens} tokens in`);
        if (isNumber(f.output_tokens)) parts.push(`${f.output_tokens} tokens out`);
        if (isText(f.cost) && /^\d{1,12}(\.\d{1,12})?$/.test(f.cost)) parts.push(`cost ${f.cost}${isText(f.currency) && /^[A-Z]{3}$/.test(f.currency) ? ` ${f.currency}` : ''}`);
        return parts.length ? this.line(`● Used: ${parts.join(', ')}.`) : '';
      }
      case 'end':
        return this.line(`● The task ended: ${END_STATES[word(f.state)] ?? word(f.state)}${f.reason ? ` (${word(f.reason)})` : ''}.`);
      case 'gap':
        return this.line(`● ${isNumber(f.lines) ? f.lines : 'Some'} steps were left out here: they came faster than this terminal could show them.`);
      default:
        return '';
    }
  }
}

/** Epoch seconds as a local time. */
export function clock(at: number): string {
  return new Date(at * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}
