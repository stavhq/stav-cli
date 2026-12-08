/**
 * stav agent — pair this computer with a Sovereign Data Agent and watch it.
 * The wire contract is WATCH.md of the Stav Agent Connector.
 *
 *   stav agent list | pair <agent> | watch [<agent>] | forget <agent>
 *
 * Not in --help while the feature is not open to everybody.
 */

import os from 'node:os';

import type { Config } from '../config.js';
import { StavError } from '../errors.js';
import { request, type Fetch } from '../http.js';
import { keyPair } from '../noise.js';
import type { Store } from '../store/index.js';
import { terminalText } from '../terminal-text.js';
import { Pairings, type Pairing } from './pairings.js';
import { passkeyPage, type PasskeyAnswer } from './passkey.js';
import { questionOf, Questions } from './questions.js';
import { Channel, ChannelEnd, watchUrl, type Frame } from './relay.js';
import { ScreenView } from './screen-view.js';
import { clock, StepPrinter, word } from './steps.js';
import { challenge, decode, fingerprint, pskOf, readCode, readFingerprint } from './wire.js';

const USAGE = `Usage:
  stav agent list            The Sovereign Data Agents you may watch
  stav agent pair <agent>    Pair this computer with an agent
  stav agent watch [<agent>] Watch an agent's work, live
  stav agent forget <agent>  Remove this computer from an agent`;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** What coding agents set in the shells they run. */
const AGENT_MARKERS = ['AI_AGENT', 'AGENT', 'CLAUDECODE', 'CODEX_CI', 'CODEX_THREAD_ID', 'GEMINI_CLI', 'OPENCODE', 'CURSOR_AGENT', 'COPILOT_CLI'];

export const TIMES = {
  /** One answer of the relay or the connector. The relay itself gives up after 10 s. */
  answer: 30_000,
  page: 5 * 60_000,
  /** The connector sends something every 30 s. */
  silent: 90_000,
  /** A view can be taken up again for this long. */
  resume: 10 * 60_000,
  firstRetry: 1_000,
  /** At most 60 tickets an hour: a whole break of 10 minutes uses about 20. */
  lastRetry: 30_000,
  /** A connector that does not answer `screen_on` in this time has no screen (0.3.0). */
  screen: 5_000,
};

export interface AgentDeps {
  cfg: Config;
  env: NodeJS.ProcessEnv;
  /** stdin and stdout are both a terminal. */
  isTerminal: boolean;
  openStore(): Promise<Store>;
  fetchFn: Fetch;
  token(store: Store): Promise<string | null>;
  /** The chosen workspace's id. */
  workspace(store: Store): Promise<string | undefined>;
  ask(question: string, o?: { hidden?: boolean; signal?: AbortSignal; freshMs?: number; oneLine?: boolean }): Promise<string>;
  openBrowser(url: string): void;
  /** Writes to stdout as it is; resolves when it is out. */
  write(text: string): Promise<void>;
  columns(): number;
  /** The terminal's rows, for the screen view. */
  rows(): number;
  /** Calls `fn` when the terminal's size changed; returns the way to stop that. */
  onResize(fn: () => void): () => void;
  /**
   * The keys as they are typed, in raw mode, until the returned function is
   * called; that gives the terminal's input back whole (raw mode off). Ctrl-C
   * comes as "\u0003": raw mode sends no signal for it.
   */
  keys(fn: (key: string) => void): () => void;
  /** Calls `fn` on Ctrl-C (and on SIGTERM); returns the way to stop that. */
  onInterrupt(fn: () => void): () => void;
  /** `screen` may be left out: then 5 s. */
  times: Omit<typeof TIMES, 'screen'> & { screen?: number };
}

interface Agent {
  id: string;
  team_id: string;
  slug: string;
  name: string;
  online: boolean;
  may_answer: boolean;
  /** Why a task of this person waits for them. Missing on an older server. */
  waiting?: string | null;
}

const WAITS: Record<string, string> = {
  needs_approval: 'it waits for your approval',
  needs_login: 'it waits for you to sign in where its data is',
  needs_answer: 'it waits for your answer',
  needs_access: 'it waits for you to give it access',
};

/** In our own words, after the agent's line. */
const waits = (a: Agent) => (a.waiting ? `, ${WAITS[a.waiting] ?? 'it waits for you'}` : '');

interface Ticket {
  ticket: string;
  team_id: string;
  user_id: string;
}

/**
 * A program the person did not start can read what this terminal shows. This
 * stops it only from doing so by accident; what it cannot stop is in
 * WATCH.md § 9.
 */
function guard(command: string, d: AgentDeps) {
  if (AGENT_MARKERS.some((m) => d.env[m])) {
    throw new StavError(`stav agent ${command} does not run inside a coding agent: it would see what the data agent sees. Open a separate terminal and run it there.`, 'coding_agent');
  }
  if (!d.isTerminal) {
    throw new StavError(`stav agent ${command} needs a terminal: its input and output cannot be a pipe or a file. Open a separate terminal and run it there.`, 'no_terminal');
  }
}

export async function agentCommand(args: string[], d: AgentDeps): Promise<number> {
  const [command, name, ...more] = args;
  const takes = { list: 0, pair: 1, watch: 1, forget: 1 }[command ?? ''];
  if (takes === undefined || (name ? 1 : 0) + more.length > takes || (!name && (command === 'pair' || command === 'forget'))) {
    // Never repeat what was typed: it may be a pairing code.
    await d.write(`${USAGE}\n`);
    return 1;
  }
  if (command === 'pair' || command === 'watch') guard(command, d);
  const url = command === 'pair' || command === 'watch' ? watchUrl(d.cfg.relayUrl) : '';
  const store = await d.openStore();
  const pairings = new Pairings(store, d.cfg);
  await pairings.check();
  const run = new Run(d, store, pairings, url);
  switch (command) {
    case 'list':
      return run.list();
    case 'pair':
      return run.pair(name);
    case 'watch':
      return run.watch(name);
    default:
      return run.forget(name);
  }
}

/** One agent by its id, slug or name. */
function pick<T extends { id: string; slug: string; name: string }>(all: T[], typed: string): T | null {
  const low = typed.toLowerCase();
  for (const key of ['id', 'slug', 'name'] as const) {
    const found = all.filter((a) => a[key].toLowerCase() === low);
    if (found.length > 1) throw new StavError(`More than one agent is called "${typed}". Use the id: ${found.map((a) => a.id).join(', ')}.`, 'ambiguous');
    if (found.length) return found[0];
  }
  return null;
}

/** A name on one line, as the page and the connector take it. */
function plainName(text: string, max: number, fallback: string): string {
  const clean = terminalText(text).replace(/[\s\p{Cs}]+/gu, ' ').trim();
  return [...clean].slice(0, max).join('').trim() || fallback;
}

/** The passkey in `client_data` was used for this handshake (and this number). */
function isFor(answer: PasskeyAnswer, want: Buffer): boolean {
  try {
    return (JSON.parse(decode(answer.client_data, 'base64url')!.toString()) as { challenge?: unknown }).challenge === want.toString('base64url');
  } catch {
    return false;
  }
}

/** The connector has at most 1 MiB unread for a viewer, so an honest one never sends this much. */
const MAX_HELD = 2 * 1024 * 1024;

/** Why this computer may not answer, and who can change that. */
const mayNot = (p: Pairing) => (p.can_answer
  ? `This computer may not answer ${p.name} now: you need the right at Stav, and the data side must allow this computer. Ask an owner or admin of the workspace.`
  : `This computer may only watch ${p.name}. To answer too, pair it again: run stav agent forget ${p.agent_id}, let somebody run stav-agent-connector pair --can-answer where the data is, then run stav agent pair ${p.slug}.`);

/** Codes after which the same view can be taken up again. */
const RETRY = ['lost', 'silent', 'slow', 'agent_offline', 'internal', 'no_answer', 'ticket_invalid'];

const ENDS: Record<string, string> = {
  lost: 'The connection to Stav\'s relay was lost, or could not be made.',
  silent: 'Nothing came for too long.',
  bad_message: 'Something came that is not from the paired connector. The view was closed.',
  replaced: 'This computer opened a newer view of the agent, so this one was closed.',
  protocol: 'Stav\'s relay closed the view because of a wrong message. A newer Stav CLI may help.',
  not_enabled: 'Sovereign Data Agents are switched off for this workspace.',
  ticket_invalid: 'Stav\'s relay did not take the ticket. Try again.',
  too_many: 'Three other computers watch this agent already. Try again when one of them has stopped.',
  ended: 'Stav closed the view: a right, your sign-in, this computer or the agent was changed.',
  slow: 'This terminal was too slow to take what came.',
  timeout: 'The passkey was not used within 2 minutes. Run the command again.',
  agent_offline: 'The Agent Connector\'s connection ended.',
  internal: 'Something failed at Stav. Try again later.',
};

function endText(e: ChannelEnd): string {
  if (e.code === 'closed') return `The Agent Connector closed the connection (${word(e.reason)}).`;
  return ENDS[e.code] ?? `Stav's relay closed the connection (${word(e.code)}).`;
}

const REFUSED: Record<string, string> = {
  passkey_refused: 'The Agent Connector did not accept the passkey.',
  resume_refused: 'The view cannot be taken up again. Run stav agent watch again and use your passkey.',
  too_many: 'The Agent Connector has 50 paired computers already. One of them must be removed there first.',
};

const refusedText = (f: Frame) => REFUSED[String(f.code)] ?? `The Agent Connector refused (${word(f.code)}).`;

const removedAtStav = (p: Pairing) =>
  new StavError(`This computer, or the agent, was removed at Stav, or you may no longer watch ${p.name}. To pair again, run stav agent forget ${p.agent_id}, then stav agent pair ${p.slug}.`, 'device_removed');

const byeText = (f: Frame) => (f.code === 'removed' ? 'This computer was removed from the agent\'s list, so the view ended.' : `The Agent Connector ended the view (${word(f.code)}).`);

class Run {
  /** The person pressed Ctrl-C. */
  private over = false;
  private questions: Questions | null = null;
  private screen: ScreenView | null = null;

  constructor(private readonly d: AgentDeps, private readonly store: Store, private readonly pairings: Pairings, private readonly relay: string) {}

  private say(line = ''): Promise<void> {
    return this.d.write(`${terminalText(line)}\n`);
  }

  private async token(): Promise<string> {
    const t = await this.d.token(this.store);
    if (!t) throw new StavError('You are not signed in. Run stav login.', 'not_signed_in');
    return t;
  }

  private async call<T>(path: string, teamId: string | undefined, o: { method?: 'DELETE'; body?: unknown; nullOn?: number[] } = {}): Promise<T | null> {
    return request<T>(this.d.fetchFn, `${this.d.cfg.apiUrl}${path}`, { token: await this.token(), teamId, ...o });
  }

  /** The agents the person may watch. Null when the workspace has no such agents at all. */
  private async watchable(): Promise<Agent[] | null> {
    const answer = await this.call<{ agents: Agent[] }>('/api/agents/watchable', await this.d.workspace(this.store), { nullOn: [404] });
    return answer && (answer.agents ?? [])
      .map((a) => ({ ...a, slug: plainName(a.slug, 64, a.id), name: plainName(a.name, 128, a.id) }))
      .sort((a, b) => Number(Boolean(b.waiting)) - Number(Boolean(a.waiting)));
  }

  private async noAgents(): Promise<number> {
    await this.say('This workspace has no Sovereign Data Agents.');
    return 1;
  }

  private find(all: Agent[], typed: string): Agent {
    const a = pick(all, typed);
    // Without what was typed: it may be a pairing code.
    if (!a) throw new StavError('You may watch no agent of that name in this workspace. Run stav agent list to see them, or stav workspace to change the workspace.', 'no_such_agent');
    return a;
  }

  async list(): Promise<number> {
    const all = await this.watchable();
    if (!all) return this.noAgents();
    if (!all.length) await this.say('You may watch no agent in this workspace.');
    for (const a of all) {
      const paired = await this.pairings.get(a.id).then((p) => (p ? 'paired with this computer' : 'not paired'), () => 'the stored pairing cannot be read');
      await this.say(`${a.slug.padEnd(20)} ${a.name.padEnd(24)} ${a.online ? 'online ' : 'offline'}  ${paired}${waits(a)}`);
    }
    return 0;
  }

  private ticket(a: { id: string; team_id: string }, path: string, body: unknown = {}): Promise<Ticket | null> {
    return this.call<Ticket>(`/api/agents/${encodeURIComponent(a.id)}/${path}`, a.team_id, { body });
  }

  /** Opens the passkey page. The address is shown too: a browser may be on another screen. */
  private async page(o: Parameters<typeof passkeyPage>[0]) {
    const page = await passkeyPage(o);
    await this.say('Opening your browser. If it does not open, visit:');
    await this.say(page.url);
    this.d.openBrowser(page.url);
    return page;
  }

  private portal(): string {
    return new URL(this.d.cfg.apiUrl).origin;
  }

  // ---- pair ----

  async pair(typed: string): Promise<number> {
    const all = await this.watchable();
    if (!all) return this.noAgents();
    const a = this.find(all, typed);
    if (await this.pairings.get(a.id)) {
      throw new StavError(`This computer is paired with ${a.name} already. To pair it again, run stav agent forget ${a.id} first.`, 'already_paired');
    }
    await this.say('Where the data is, run: stav-agent-connector pair');
    let code: string | null = null;
    for (let i = 0; !code; i++) {
      code = readCode(await this.d.ask('Type the pairing code it shows (it stays hidden): ', { hidden: true }));
      if (!code && i === 2) throw new StavError('That is not a pairing code.', 'bad_code');
      if (!code) await this.say('That is not a pairing code: it has 26 letters and digits.');
    }
    const computer = plainName(os.hostname().replace(/\.local$/, ''), 64, 'computer');
    const own = keyPair();
    const t = await this.ticket(a, 'pairing-ticket');
    if (!t) throw new StavError('Stav made no ticket.', 'empty');
    const names = { agent_id: a.id, team_id: t.team_id, user_id: t.user_id, device_id: '' };

    let ch: Channel;
    try {
      ch = await Channel.open({ url: this.relay, ticket: t.ticket, kind: 'pair', names, own, psk: pskOf(code), timeoutMs: this.d.times.answer });
    } catch (e) {
      if (!(e instanceof ChannelEnd)) throw e;
      if (e.code === 'no_answer') throw new StavError('No answer. The code is wrong, used or older than 10 minutes, or the Agent Connector is off. Ask for a new code.', 'no_answer');
      throw new StavError(endText(e), e.code);
    }
    let passkey: PasskeyAnswer;
    let sent = false;
    let done: Frame;
    const page = await this.page({ portal: this.portal(), h: ch.hash, agent: a.name, mode: 'pair', computer, signal: ch.connection.ended, timeoutMs: this.d.times.page })
      .catch((e: unknown) => {
        ch.close();
        throw e;
      });
    try {
      passkey = await this.checkedPasskey(page.answer, ch);
      ch.send({ t: 'passkey', computer, ...passkey });
      sent = true;
      done = await ch.wait(this.d.times.answer, 'paired', 'refused');
    } catch (e) {
      const used = 'The pairing code is used up: ask for a new one.';
      if (e instanceof ChannelEnd) {
        throw new StavError(`${endText(e)} ${sent ? 'The Agent Connector may have this computer on its list already. ' : ''}${used}`, e.code);
      }
      throw e instanceof StavError ? new StavError(`${e.message} ${used}`, e.code) : e;
    } finally {
      page.close();
      ch.close();
    }
    if (done.t === 'refused') throw new StavError(`${refusedText(done)} Ask for a new code.`, word(done.code));

    const p: Pairing = {
      v: 1, agent_id: a.id, team_id: t.team_id, user_id: t.user_id, slug: a.slug, name: a.name, computer,
      private_key: own.private.toString('base64'), connector_key: ch.connectorKey.toString('base64'),
      passkey_id: passkey.id, can_answer: done.can_answer === true,
    };
    await this.pairings.save(p);
    await this.say(`This computer is paired with ${a.name}, as "${computer}".`);
    try {
      await this.tellStav(p);
    } catch (e) {
      await this.say(`Stav does not know this computer yet: ${e instanceof Error ? e.message : String(e)} The next stav agent watch tries again.`);
      return 1;
    }
    await this.say(`Watch it with: stav agent watch ${p.slug}`);
    return 0;
  }

  /**
   * The passkey from the page, only when the person typed the fingerprint of
   * that same key. The page shows it before it sends the key, so the question
   * comes first.
   */
  private async checkedPasskey(answer: Promise<PasskeyAnswer>, ch: Channel): Promise<PasskeyAnswer> {
    // Cancelled in the browser: take the question back.
    const gone = new AbortController();
    answer.catch((e: unknown) => gone.abort(e));
    let typed: string | null = null;
    for (let i = 0; !typed; i++) {
      typed = readFingerprint(await this.d.ask('Type the fingerprint the page shows: ', { signal: gone.signal }));
      if (!typed && i === 4) throw new StavError('That is not a fingerprint.', 'bad_fingerprint');
      if (!typed) await this.say('A fingerprint has 10 letters and digits.');
    }
    await this.say('Now press the button on the page.');
    const passkey = await answer;
    if (typed !== fingerprint(decode(passkey.public_key, 'base64url')!) || !isFor(passkey, challenge('pair', ch.hash))) {
      throw new StavError(
        'Stopped, and nothing was paired. The passkey that came back is not the one the page showed. If you typed the fingerprint right, another program on this computer may have answered: find out which one before you try again.',
        'fingerprint_mismatch',
      );
    }
    return passkey;
  }

  /** Puts this computer on Stav's list, and stores the id it gets there. */
  private async tellStav(p: Pairing): Promise<Pairing & { device_id: string }> {
    const device = await this.call<{ id: string }>(`/api/agents/${encodeURIComponent(p.agent_id)}/devices`, p.team_id, {
      body: { device_public_key: keyPair(decode(p.private_key, 'base64', 32)!).public.toString('base64'), name: p.computer, can_answer: p.can_answer },
    }).catch((e: unknown) => {
      throw e instanceof StavError && e.code === 'device_removed' ? removedAtStav(p) : e;
    });
    if (typeof device?.id !== 'string' || !device.id) throw new StavError('Stav gave this computer no id.', 'empty');
    const next = { ...p, device_id: device.id };
    await this.pairings.save(next);
    return next;
  }

  // ---- watch ----

  async watch(typed: string | undefined): Promise<number> {
    let channel: Channel | null = null;
    const printer = new StepPrinter(this.d.columns);
    let stop!: () => void;
    let interrupt!: () => void;
    const interrupted = new Promise<'interrupted'>((resolve) => {
      interrupt = () => resolve('interrupted');
      stop = this.d.onInterrupt(interrupt);
    });
    const screen = new ScreenView({
      write: this.d.write, columns: this.d.columns, rows: this.d.rows, onResize: this.d.onResize, keys: this.d.keys,
      interrupt, closeLine: () => printer.close(), noScreenMs: this.d.times.screen ?? 5_000,
    });
    this.screen = screen;
    const view = this.view(typed, printer, (ch) => {
      channel = ch;
      if (this.over) ch.close();
    });
    try {
      const code = await Promise.race([view, interrupted]);
      if (code !== 'interrupted') return code;
      this.over = true;
      const answer = this.questions?.abort();
      view.catch(() => undefined);
      // The normal screen back first, or the last line would go to the screen view.
      await screen.stop();
      await this.d.write(`${printer.close()}${answer ? `${answer} ` : ''}Stopped watching.\n`);
      return 0;
    } finally {
      stop();
      // On every way out: raw mode off, the keys and the screen given back, what the step view kept shown.
      await screen.stop();
      (channel as Channel | null)?.close();
    }
  }

  /** Text for the step view; kept while the screen view is on top. */
  private out(text: string): Promise<void> {
    return this.screen ? this.screen.out(text) : this.d.write(text);
  }

  /**
   * The person's prompt. A question always brings the step view back, and
   * the terminal's input is given back whole to the prompt while it is open.
   */
  private readonly askHere: AgentDeps['ask'] = async (question, o) => {
    const screen = this.screen;
    if (!screen) return this.d.ask(question, o);
    // Keys first: a Tab between the two would bring the screen back over the prompt.
    screen.pauseKeys();
    try {
      await screen.toSteps();
      return await this.d.ask(question, o);
    } finally {
      screen.resumeKeys();
    }
  };

  private async choose(typed: string | undefined): Promise<{ agent: Agent; pairing: Pairing } | null> {
    const all = await this.watchable();
    if (!all) return null;
    if (typed) {
      const agent = this.find(all, typed);
      const pairing = await this.pairings.get(agent.id);
      if (!pairing) throw new StavError(`This computer is not paired with ${agent.name}. Run stav agent pair ${agent.slug}.`, 'not_paired');
      return { agent, pairing };
    }
    const paired: { agent: Agent; pairing: Pairing }[] = [];
    for (const agent of all) {
      const pairing = await this.pairings.get(agent.id);
      if (pairing) paired.push({ agent, pairing });
    }
    if (!paired.length) throw new StavError('This computer is paired with no agent you may watch in this workspace. Run stav agent list, then stav agent pair <agent>.', 'not_paired');
    if (paired.length === 1) return paired[0];
    for (const [i, { agent }] of paired.entries()) await this.say(`${i + 1}  ${agent.name} (${agent.slug})${waits(agent)}`);
    const answer = await this.d.ask('Which one? ');
    const chosen = /^\d{1,4}$/.test(answer) ? paired[Number(answer) - 1] : undefined;
    if (chosen) return chosen;
    const agent = pick(paired.map((p) => p.agent), answer);
    if (!agent) throw new StavError('There is no such agent in the list.', 'no_such_agent');
    return paired.find((p) => p.agent === agent)!;
  }

  private async connect(p: Pairing & { device_id: string }): Promise<Channel> {
    const t = await this.ticket({ id: p.agent_id, team_id: p.team_id }, 'watch-ticket', { device_id: p.device_id }).catch((e: unknown) => {
      throw e instanceof StavError && (e.status === 404 || e.code === 'device_removed') ? removedAtStav(p) : e;
    });
    if (!t) throw new StavError('Stav made no ticket.', 'empty');
    if (t.user_id !== p.user_id || t.team_id !== p.team_id) {
      throw new StavError(`Another person, or another workspace, paired this computer with ${p.name}. Sign in as that person, or run stav agent forget ${p.agent_id} and pair it again.`, 'other_person');
    }
    return Channel.open({
      url: this.relay, ticket: t.ticket, kind: 'watch', own: keyPair(decode(p.private_key, 'base64', 32)!), connectorKey: decode(p.connector_key, 'base64', 32)!,
      names: { agent_id: p.agent_id, team_id: p.team_id, user_id: p.user_id, device_id: p.device_id }, timeoutMs: this.d.times.answer,
    });
  }

  private async view(typed: string | undefined, printer: StepPrinter, onChannel: (ch: Channel) => void): Promise<number> {
    const chosen = await this.choose(typed);
    if (!chosen) return this.noAgents();
    const { agent } = chosen;
    const { name } = agent;
    const p = chosen.pairing.device_id ? (chosen.pairing as Pairing & { device_id: string }) : await this.tellStav(chosen.pairing);

    const ours = (line: string) => this.out(`${printer.close()}${terminalText(line)}\n`);
    let ch: Channel;
    let view: View;
    try {
      ch = await this.connect(p);
      onChannel(ch);
      view = await this.prove(ch, name, p);
    } catch (e) {
      if (!(e instanceof ChannelEnd)) throw e;
      if (e.code !== 'no_answer') throw new StavError(endText(e), e.code);
      // The relay says the same when the connector is off and when it closed the door.
      const online = (await this.watchable().catch(() => null))?.find((a) => a.id === agent.id)?.online;
      const state = online === undefined ? '' : ` Stav last showed the agent as ${online ? 'online' : 'offline'}.`;
      throw new StavError(`No answer from ${name}.${state} Its Agent Connector may be off, or this computer is no longer paired there: then run stav agent forget ${p.agent_id} and pair it again.`, 'no_answer');
    }
    const screen = this.screen!;
    screen.name = name;
    screen.connected(ch);
    await ours(`You are watching ${name}, until ${clock(view.endsAt)}. Press Ctrl-C to stop, or Tab to switch to the agent's screen.`);
    await ours('You see what the agent sent to its model and got back. Steps of calls that ran at the same time are mixed.');
    screen.startKeys();

    const questions = new Questions({ ask: this.askHere, write: (text) => this.out(text), say: ours, mayNot: mayNot(p) }, printer);
    this.questions = questions;
    await questions.connected(ch, view.canAnswer, view.question);
    const shown: Shown = { view, printer, questions, held: [], heldBytes: 0, unread: 0 };
    try {
      for (;;) {
        let end: ChannelEnd;
        try {
          const bye = await this.stream(ch, shown);
          if (bye.code !== 'time') throw new StavError(byeText(bye), word(bye.code));
          await this.settle(ch, shown);
          await ours('The 8 hours of this view are over. Run stav agent watch again to go on.');
          return 0;
        } catch (e) {
          if (!(e instanceof ChannelEnd)) throw e;
          end = e;
        }
        if (this.over || !RETRY.includes(end.code)) throw new StavError(endText(end), end.code);
        // Not into a line the person is typing.
        if (!questions.asking) await ours(`${endText(end)} Connecting again…`);
        ch = await this.resume(p, view, onChannel);
        // The connector starts the screen again on the new channel.
        screen.connected(ch);
        if (!questions.asking) await ours('Connected again.');
        // The connector sends them again: the resume named the last step that was shown.
        shown.held = [];
        shown.heldBytes = 0;
        await questions.connected(ch, view.canAnswer, view.question);
      }
    } catch (e) {
      await this.settle(ch, shown);
      throw e;
    }
  }

  /** The view is over: no prompt, and what came before the end is shown. */
  private async settle(ch: Channel, s: Shown) {
    if (this.over) return;
    await s.questions.stop();
    await this.flush(ch, s);
    await this.out(s.printer.close());
  }

  /** Shows the number, gets the passkey, and waits for `open`. */
  private async prove(ch: Channel, agent: string, p: Pairing): Promise<View> {
    const { number } = await ch.wait(this.d.times.answer, 'number');
    if (typeof number !== 'string' || !/^[0-9]{6}$/.test(number)) throw new ChannelEnd('bad_message');
    await this.say(`Type this number into the page, and use your passkey: ${number.slice(0, 3)} ${number.slice(3)}`);
    const page = await this.page({ portal: this.portal(), h: ch.hash, agent, mode: 'watch', id: p.passkey_id, signal: ch.connection.ended, timeoutMs: this.d.times.page });
    try {
      const passkey = await page.answer;
      if (!isFor(passkey, challenge('watch', ch.hash, number))) {
        throw new StavError('The number typed into the page was not the one shown here. Run stav agent watch again.', 'wrong_number');
      }
      ch.send({ t: 'passkey', ...passkey });
      return opened(await ch.wait(this.d.times.answer, 'open', 'refused', 'bye'));
    } finally {
      page.close();
    }
  }

  /** Shows what comes until `bye`. A ChannelEnd when the connection ended. */
  private async stream(ch: Channel, s: Shown): Promise<Frame> {
    for (;;) {
      const { frame, size } = await ch.next(this.d.times.silent);
      if (frame.t === 'bye') return frame;
      if (frame.t === 'screen' || frame.t === 'screen_none') {
        await this.screen!.frame(frame, size);
        continue;
      }
      if (frame.t === 'step') {
        s.held.push({ frame, size });
        s.heldBytes += size;
        if (s.heldBytes > MAX_HELD) throw new ChannelEnd('bad_message');
      } else {
        // A question is answered in the step view: it comes back at once.
        if (frame.t === 'ask') await this.screen!.toSteps();
        await s.questions.frame(frame);
      }
      if (!s.questions.hold) await this.flush(ch, s);
    }
  }

  /** Shows the steps that came, and tells the connector. */
  private async flush(ch: Channel, s: Shown) {
    const { held } = s;
    s.held = [];
    s.heldBytes = 0;
    for (const { frame, size } of held) {
      // In the screen view too: the steps go on to the printer and are called
      // read, so the connector never holds them; what they print is kept by
      // the screen view (bounded) and shown when the step view is back.
      const text = s.printer.step(frame);
      if (text) await this.out(text);
      if (Number.isSafeInteger(frame.n) && (frame.n as number) > s.view.after) s.view.after = frame.n as number;
      // A frame has at most 60,000 bytes, so this tells the connector at least every 64 KiB.
      s.unread += size;
      if (s.unread < 4096) continue;
      s.unread = 0;
      try {
        ch.send({ t: 'read', n: s.view.after });
      } catch {
        // The connection ended. What came before that is still shown, and next() says why.
      }
    }
  }

  /** A new connection for the same view, without the passkey. */
  private async resume(p: Pairing & { device_id: string }, view: View, onChannel: (ch: Channel) => void): Promise<Channel> {
    const until = Math.min(Date.now() + this.d.times.resume, view.endsAt * 1000);
    for (let wait = this.d.times.firstRetry; ; wait = Math.min(wait * 2, this.d.times.lastRetry)) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (this.over || Date.now() >= until) break;
      try {
        const ch = await this.connect(p);
        onChannel(ch);
        // The number is for the passkey; a resume has its own secret.
        ch.send({ t: 'resume', secret: view.secret, after: view.after });
        const { secret, canAnswer, question } = opened(await ch.wait(this.d.times.answer, 'open', 'refused', 'bye'));
        // As the relay does when it sees the change first.
        if (canAnswer !== view.canAnswer) throw new StavError(ENDS.ended, 'ended');
        Object.assign(view, { secret, question });
        return ch;
      } catch (e) {
        const again = e instanceof ChannelEnd ? RETRY.includes(e.code)
          : e instanceof StavError && (e.code === 'network' || e.status === 429 || (e.status ?? 0) >= 500);
        if (again) continue;
        throw e instanceof ChannelEnd ? new StavError(endText(e), e.code) : e;
      }
    }
    throw new StavError('The connection did not come back in time. Run stav agent watch again and use your passkey.', 'lost');
  }

  // ---- forget ----

  async forget(typed: string): Promise<number> {
    const all = await this.pairings.all().catch(() => []);
    const readable = all.flatMap(({ pairing }) => (pairing ? [{ ...pairing, id: pairing.agent_id }] : []));
    const found = pick(readable, typed);
    if (!found) {
      // By its id, also when what is stored cannot be read or the list is gone.
      const id = typed.toLowerCase();
      const p = await this.pairings.get(id).catch((e: unknown) => {
        // Another word than an id gets the message: it says to use the id.
        if (e instanceof StavError && e.code === 'pairing_damaged' && UUID.test(id)) return 'damaged' as const;
        throw e;
      });
      if (!p) throw new StavError('This computer is paired with no agent of that name.', 'not_paired');
      if (p === 'damaged') {
        await this.pairings.remove(id);
        await this.say('The pairing is removed from this computer. It could not be read, so Stav was not told: ask an owner or admin of the workspace to remove this computer there.');
        return 0;
      }
      return this.forgetPairing(p);
    }
    return this.forgetPairing(found);
  }

  private async forgetPairing(p: Pairing): Promise<number> {
    if (p.device_id) {
      try {
        await this.call(`/api/data-agents/${encodeURIComponent(p.agent_id)}/devices/${encodeURIComponent(p.device_id)}`, p.team_id, { method: 'DELETE', nullOn: [404] });
      } catch (e) {
        if (!(e instanceof StavError)) throw e;
        throw new StavError(`Stav could not remove this computer: ${e.message} The pairing is still stored here; try again later.`, e.code, e.status);
      }
    }
    await this.pairings.remove(p.agent_id);
    const left = p.device_id ? '' : ' Stav may still have it on its list: an owner or admin of the workspace can remove it there.';
    await this.say(`This computer is no longer paired with ${p.name}.${left}`);
    return 0;
  }
}

interface View {
  /** Works once. In memory only. */
  secret: string;
  /** The last step that was shown. */
  after: number;
  /** Epoch seconds. */
  endsAt: number;
  /** Stav and the data side both say yes. */
  canAnswer: boolean;
  /** The id of the open question. */
  question: string | undefined;
}

/** What is on the screen, and the steps that wait for a question to be answered. */
interface Shown {
  view: View;
  printer: StepPrinter;
  questions: Questions;
  held: { frame: Frame; size: number }[];
  heldBytes: number;
  /** Bytes that were shown since the last `read`. */
  unread: number;
}

/** What the `open` frame says, or the refusal as an error. */
function opened(f: Frame): View {
  if (f.t === 'bye') throw new StavError(byeText(f), word(f.code));
  if (f.t === 'refused') throw new StavError(refusedText(f), word(f.code));
  const question = questionOf(f);
  if (!decode(f.resume, 'base64url', 32) || !Number.isSafeInteger(f.ends_at) || question === null) throw new ChannelEnd('bad_message');
  return { secret: f.resume as string, after: 0, endsAt: f.ends_at as number, canAnswer: f.can_answer === true, question };
}
