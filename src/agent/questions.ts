/**
 * A question of the agent in an open view (WATCH.md § 6), and the prompt for
 * its answer.
 *
 * Only the loop that reads the connection calls `connected`, `frame` and
 * `stop`. The prompt runs beside it, because the connection must be read while
 * a person types. Nothing else may write to the terminal while `asking`.
 * What is typed is in memory only, and only until it is sent.
 */

import { ChannelEnd, type Channel, type Frame } from './relay.js';
import { clock, word, type StepPrinter } from './steps.js';

const ID = /^[0-9a-f]{32}$/;
const MAX_ANSWER = 4000;
/** What is typed before the keys were still for this long was meant for something else. */
const FRESH_MS = 1000;

export interface Ask {
  id: string;
  reason: string;
  text: string;
  /** Missing when the person writes text. */
  choices?: string[];
  /** Epoch seconds. */
  endsAt: number;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** The question in an `ask` frame. Null for a wrong shape. */
export function readAsk(f: Frame): Ask | null {
  const choices = f.choices;
  if (!isText(f.id) || !ID.test(f.id) || !isText(f.text) || !Number.isSafeInteger(f.ends_at)) return null;
  if (choices !== undefined && !(Array.isArray(choices) && choices.length >= 1 && choices.length <= 8 && choices.every(isText))) return null;
  return { id: f.id, reason: word(f.reason), text: f.text, choices, endsAt: f.ends_at as number };
}

/** The open question an `open` frame names: undefined when there is none, null for a wrong shape. */
export function questionOf(f: Frame): string | undefined | null {
  if (f.question === undefined) return undefined;
  return isText(f.question) && ID.test(f.question) ? f.question : null;
}

/** The `answer` frame for what was typed, or what is wrong with it. */
export function readAnswer(q: Ask, typed: string): Frame | string {
  const text = typed.trim();
  if (q.choices) {
    const n = /^[0-9]{1,2}$/.test(text) ? Number(text) : 0;
    if (n < 1 || n > q.choices.length) return `Type the number of a choice: ${range(q.choices.length)}.`;
    return { t: 'answer', id: q.id, choice: n - 1 };
  }
  const length = [...text].length;
  if (!length) return 'Type an answer. It cannot be empty.';
  if (length > MAX_ANSWER) return `That is too long: ${length} characters. An answer has at most ${MAX_ANSWER}.`;
  return { t: 'answer', id: q.id, text };
}

const range = (n: number) => (n === 1 ? '1' : `1 to ${n}`);

const OVER: Record<string, string> = {
  no_answer: 'Nobody answered in time. The question is over.',
  ended: 'The task ended before there was an answer. The question is over.',
};

function overText(f: Frame): string {
  if (f.state === 'answered') return f.you === true ? 'Your answer was taken.' : 'Somebody else answered. The question is over.';
  return OVER[word(f.state)] ?? `The question is over (${word(f.state)}).`;
}

interface Open {
  ask: Ask;
  /**
   * `shown`: no prompt, only the question. `asking`: the prompt is open.
   * `unsent`: answered while the connection was away. `sent`: the connector
   * has not said yet what came of the answer.
   */
  state: 'shown' | 'asking' | 'unsent' | 'sent';
  answer?: Frame;
  prompt?: { stop: AbortController; done: Promise<void> };
}

/** What became of an answer when the view ends, or ''. */
function last(q: Open): string {
  if (q.state === 'unsent') return 'Your answer was not sent.';
  return q.state === 'sent' ? 'It is not known if your answer was taken.' : '';
}

export interface QuestionDeps {
  ask(question: string, o: { signal: AbortSignal; freshMs?: number; oneLine: true }): Promise<string>;
  write(text: string): Promise<void>;
  /** A line of ours. */
  say(line: string): Promise<void>;
  /** Why this computer may not answer, and who can change that. */
  mayNot: string;
}

export class Questions {
  private now: Open | null = null;
  private channel: Channel | null = null;
  private may = false;

  constructor(private readonly d: QuestionDeps, private readonly printer: StepPrinter) {}

  get asking(): boolean {
    return this.now?.state === 'asking';
  }

  /** Steps wait while a person answers, and until it is clear what came of the answer. */
  get hold(): boolean {
    return this.now !== null && this.now.state !== 'shown';
  }

  /** After each `open`. `question` is the one that is open now. */
  async connected(channel: Channel, may: boolean, question: string | undefined) {
    this.channel = channel;
    this.may = may;
    const q = this.now;
    if (!q) return;
    if (q.ask.id !== question) {
      await this.gone();
    } else if (q.state === 'unsent') {
      this.send(q);
    } else if (q.state === 'sent') {
      // Never sent twice by itself: the person may want another answer by now.
      await this.d.say('The connection broke before your answer was taken, and the question is still open. Answer again.');
      this.prompt(q);
    }
  }

  /** One inner frame. Other kinds than the three of a question are skipped. */
  async frame(f: Frame) {
    if (!['ask', 'ask_over', 'answer_refused'].includes(f.t)) return;
    if (!isText(f.id) || !ID.test(f.id)) throw new ChannelEnd('bad_message');
    const q = this.now;
    if (f.t === 'ask') {
      const ask = readAsk(f);
      if (!ask) throw new ChannelEnd('bad_message');
      // It comes again after a resume.
      if (q?.ask.id === ask.id) return;
      if (q) await this.gone();
      await this.show(ask);
    } else if (q?.ask.id !== f.id) {
      // Of a question that is over here.
    } else if (f.t === 'ask_over') {
      await this.over(overText(f));
    } else if (q.state !== 'sent') {
      // A refusal of an answer this view did not send.
    } else if (f.code === 'over') {
      await this.over('Your answer came too late: the question is over.');
    } else if (f.code === 'bad_answer') {
      await this.d.say('The Agent Connector did not take that answer: it does not fit the question. Answer again.');
      this.prompt(q);
    } else {
      q.state = 'shown';
      await this.d.say(f.code === 'not_allowed' ? `Your answer was not taken. ${this.d.mayNot}` : `Your answer was not taken (${word(f.code)}).`);
    }
  }

  /** The view is over. */
  async stop() {
    const q = this.now;
    if (!q) return;
    await this.stopPrompt(q);
    this.now = null;
    if (last(q)) await this.d.say(last(q));
  }

  /** Ctrl-C: takes the prompt away and waits for nothing. Returns what there is to say about an answer, or ''. */
  abort(): string {
    this.now?.prompt?.stop.abort();
    return this.now ? last(this.now) : '';
  }

  private async show(ask: Ask) {
    const q: Open = { ask, state: 'shown' };
    this.now = q;
    await this.d.write(this.printer.question(ask.reason, ask.text, ask.choices ?? []));
    await this.d.say(`The agent wrote this text, not Stav, and it may repeat what others wrote. It waits until ${clock(ask.endsAt)}.`);
    if (!this.may) {
      await this.d.say(this.d.mayNot);
      return;
    }
    if (!ask.choices) await this.d.say('Your answer goes to the agent and its model. Never type a password.');
    this.prompt(q);
  }

  private async over(text: string) {
    if (this.now) await this.stopPrompt(this.now);
    this.now = null;
    await this.d.say(text);
  }

  /** The end of the question was not heard. */
  private gone() {
    return this.over(this.now?.state === 'sent'
      ? 'The question is over. It is not known if your answer was the one that was taken.'
      : 'The question is over: it was answered, or it ended, without you.');
  }

  private async stopPrompt(q: Open) {
    q.prompt?.stop.abort();
    await q.prompt?.done;
  }

  private prompt(q: Open) {
    q.state = 'asking';
    const stop = new AbortController();
    const done = this.run(q, stop.signal);
    // Also when nobody waits for it.
    done.catch(() => undefined);
    q.prompt = { stop, done };
  }

  private async run(q: Open, signal: AbortSignal) {
    const line = q.ask.choices ? `Your answer (${range(q.ask.choices.length)}): ` : 'Your answer: ';
    for (let freshMs: number | undefined = FRESH_MS; ; freshMs = undefined) {
      let typed: string;
      try {
        typed = await this.d.ask(line, { signal, freshMs, oneLine: true });
      } catch {
        if (signal.aborted) return;
        // Ctrl-D. The steps go on with the next frame.
        q.state = 'shown';
        await this.d.say('You sent no answer. To answer, run stav agent watch again while the agent waits.');
        return;
      }
      if (signal.aborted) return;
      const answer = readAnswer(q.ask, typed);
      if (typeof answer === 'string') {
        await this.d.say(answer);
        continue;
      }
      q.answer = answer;
      if (!this.send(q)) await this.d.say('The connection is away. Your answer is sent when it is back.');
      return;
    }
  }

  /** False when the connection has ended: then nothing left this computer. */
  private send(q: Open): boolean {
    try {
      this.channel!.send(q.answer!);
    } catch {
      q.state = 'unsent';
      return false;
    }
    q.state = 'sent';
    q.answer = undefined;
    return true;
  }
}
