/** Questions in the terminal. Never asked when there is no terminal. */

import { createInterface } from 'node:readline/promises';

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
