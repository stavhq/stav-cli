/**
 * `stav setup` — install the Stav plugin into the coding agents on this
 * computer (one-prompt setup R-17..R-20, spec
 * docs/intent/2026-12-08-one-prompt-sets-up-stav/spec.md).
 *
 * It writes no file itself and sends nothing to Stav. It runs only each
 * agent's OWN commands from agent-install.json (tier 1 and 2: install, then
 * the MCP add, then the MCP sign-in), after a yes per agent, as child
 * processes with an argv array, no shell, no STAV_* variable and the home
 * folder as the working folder. Everything else is printed for the person to
 * run: every tier-3 step (`npx skills` is never run, C-3), the steps that
 * work only inside an agent's session, a config edit and the Cursor CLI's
 * per-folder sign-in. `stav launch` stays the command that writes no
 * agent config (C-2).
 */

import type { SpawnOptions } from 'node:child_process';

import { shortName } from '../app-names.js';
import { ADAPTERS } from '../adapters/index.js';
import { StavError } from '../errors.js';
import { confirm, type Prompter } from '../prompt.js';
import install from './agent-install.json' with { type: 'json' };

type Argv = string[];

export interface AgentRow {
  name: string;
  tier: 1 | 2 | 3;
  program: string | null;
  install: Argv[];
  reload: Argv[];
  mcp_add: Argv[];
  mcp_sign_in: Argv[];
  in_session: string[];
  npx_skills_agent: string | null;
  config_edit: { file: string; entry: unknown } | null;
  restart: 'reload' | 'new_session' | 'restart' | null;
  /** Words after the sign-in command where it is a menu the person drives (Cline). */
  sign_in_hint?: string;
  listed: boolean;
}

export interface AgentInstall {
  npx_skills: Argv;
  agents: Record<string, AgentRow>;
}

export const AGENT_INSTALL = install as unknown as AgentInstall;

export interface SetupOptions {
  /** Only this agent (its id in agent-install.json). */
  agent?: string;
}

export interface SetupDeps {
  prompter: Prompter;
  env: NodeJS.ProcessEnv;
  /** The home folder: the working folder of every command. */
  home: string;
  which(program: string): string | null;
  spawn(command: string, args: string[], options: SpawnOptions): Promise<number>;
  say(line: string): void;
  platform: NodeJS.Platform;
  /** Calls fn when the stav program itself gets Ctrl-C, TERM or HUP; returns the way to stop listening. */
  onSignal(fn: () => void): () => void;
}

/** Flags that skip an agent's own check or answer its question for the person (DECIDE-OPS-Q). */
const FORBIDDEN_FLAGS = new Set(['--force', '-f', '--accept-capabilities', '--yes', '-y']);

/** One argv word as a POSIX shell word (the same rule as the setup page, agentSetupPrompt.ts). */
export const sh = (w: string): string => (/^[A-Za-z0-9_@%+=:,./~-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);
export const shellLine = (argv: Argv): string => argv.map(sh).join(' ');

/**
 * Whether the CLI may run this command for this row: only the row's own
 * program, never `npx` (also not through a wrapper), never a flag that
 * answers the agent's own confirmation.
 */
export function mayRun(row: AgentRow, argv: Argv): boolean {
  if (!row.program || argv[0] !== row.program) return false;
  if (argv.some((a) => a === 'npx' || FORBIDDEN_FLAGS.has(a))) return false;
  return true;
}

/** An in-session command that installs the plugin (`/plugin`, `/plugins install …`). */
const installsInSession = (s: string) => /^\/plugins?(\s+install\b|$)/.test(s);
/** An in-session command that signs in to the MCP server. */
const signsInSession = (s: string) => /^\/mcp/.test(s);

export interface AgentPlan {
  id: string;
  row: AgentRow;
  /** Commands the CLI runs after a yes, in order. */
  run: Argv[];
  /** Lines for the person: what to run or type themselves. */
  yours: string[];
}

/** What `stav setup` does for one agent. Pure: reads only the row. */
export function planAgent(id: string, row: AgentRow, skills: Argv = AGENT_INSTALL.npx_skills): AgentPlan {
  const run: Argv[] = [];
  const yours: string[] = [];
  const shellYours: Argv[] = [];
  const steps = row.tier === 3 ? [] : [...row.install, ...row.mcp_add];
  // The Cursor CLI's sign-in holds for one working folder (DECIDE-OPS-M): printed.
  const signIn = row.config_edit ? [] : row.mcp_sign_in;
  for (const argv of [...steps, ...(row.tier === 3 ? [] : signIn)]) (mayRun(row, argv) ? run : shellYours).push(argv);
  if (row.tier === 3) {
    shellYours.push(...row.mcp_add);
    if (row.npx_skills_agent) shellYours.push(skills.map((w) => (w === '<agent>' ? row.npx_skills_agent! : w)));
  }
  for (const argv of shellYours) yours.push(`Run: ${shellLine(argv)}`);
  if (row.config_edit) yours.push(`Add to ${row.config_edit.file}: ${JSON.stringify(row.config_edit.entry)}`);
  if (row.tier === 3 || row.config_edit) {
    for (const argv of row.mcp_sign_in) {
      yours.push(row.config_edit ? `Run in each project folder: ${shellLine(argv)}` : `Run: ${shellLine(argv)}`);
      if (row.sign_in_hint) yours.push(`  (${row.sign_in_hint})`);
    }
  }
  const signedIn = run.some((argv) => row.mcp_sign_in.includes(argv));
  const session = row.in_session.filter((s) => {
    if (installsInSession(s) && (row.install.length > 0 || row.tier === 3)) return false;
    if (signsInSession(s) && signedIn) return false;
    return true;
  });
  if (session.length) yours.push(`In a ${row.name} session, type: ${session.join(', then ')}`);
  // A row with no proven sign-in command: say so, never guess one.
  const signInShown = row.mcp_sign_in.length > 0 || session.some(signsInSession);
  if (!signInShown && (row.mcp_add.length > 0 || row.config_edit)) {
    yours.push(`Then sign in to the stav server in ${row.name}: from its MCP menu or in a session.`);
  }
  for (const argv of row.reload) yours.push(`Run: ${shellLine(argv)}`);
  if (row.restart === 'new_session') yours.push(`Start a new ${row.name} session.`);
  if (row.restart === 'restart') yours.push(`Restart ${row.name}.`);
  return { id, row, run, yours };
}

/** The agents `stav setup` knows: listed, with a program to find. */
export function knownAgents(data: AgentInstall = AGENT_INSTALL): [string, AgentRow][] {
  return Object.entries(data.agents).filter(([, r]) => r.listed && r.program);
}

/** The launch name for an agent the CLI can launch, else null. */
function launchName(id: string): string | null {
  if (!ADAPTERS.some((a) => a.apps.includes(id))) return null;
  return shortName(id) ?? id;
}

export async function setup(opts: SetupOptions, d: SetupDeps, data: AgentInstall = AGENT_INSTALL): Promise<number> {
  if (d.platform === 'win32') {
    throw new StavError('stav setup does not run on Windows yet. Use WSL, or follow the steps at https://stav.ai/apps.md', 'unsupported_platform');
  }
  if (!d.prompter.interactive) {
    // --yes never skips the yes per agent (R-17), so there is no way round this.
    throw new StavError('stav setup asks before it changes each agent. Run it in a terminal.', 'confirm_required');
  }
  const known = knownAgents(data);
  let chosen = known;
  if (opts.agent) {
    chosen = known.filter(([id]) => id === opts.agent);
    if (!chosen.length) {
      throw new StavError(`Unknown agent "${opts.agent}". stav setup knows: ${known.map(([id]) => id).join(', ')}.`, 'usage');
    }
  }
  const found = chosen.filter(([, r]) => d.which(r.program!));
  if (!found.length) {
    d.say(opts.agent
      ? `${chosen[0][1].name} ("${chosen[0][1].program}") is not on your PATH.`
      : `No agent that stav setup knows is on your PATH. It knows: ${known.map(([, r]) => r.name).join(', ')}.`);
    d.say('The steps for every agent are at https://stav.ai/apps.md');
    return 1;
  }
  d.say(`Found: ${found.map(([, r]) => r.name).join(', ')}.`);
  d.say("stav setup runs each agent's own commands, which fetch the Stav plugin from github.com/stavhq/customer-skills. It asks before each agent, and changes no file itself.");
  // Children get no STAV_* variable, so a key in STAV_API_KEY never reaches them.
  const env = Object.fromEntries(Object.entries(d.env).filter(([k]) => !k.toUpperCase().startsWith('STAV_')));
  let failed = false;
  const done: string[] = [];
  // Whether the person stopped stav itself (not a command's own exit code, which may be any number).
  let stopped = false;
  const unlisten = d.onSignal(() => {
    stopped = true;
  });
  try {
  for (const [id, row] of found) {
    const plan = planAgent(id, row, data.npx_skills);
    d.say('');
    d.say(`${row.name} (${d.which(row.program!)})`);
    if (plan.run.length) {
      // DECIDE-OPS-L: one stav server. A server added by hand before would be a second one.
      if (row.tier !== 3 && row.install.length) d.say('  If you added a stav MCP server to it by hand before, remove that one first.');
      d.say('  stav setup runs:');
      for (const argv of plan.run) d.say(`    ${shellLine(argv)}`);
    }
    if (plan.yours.length) {
      d.say(plan.run.length ? '  Then you:' : '  You:');
      for (const line of plan.yours) d.say(`    ${line}`);
    }
    if (!plan.run.length) {
      done.push(id);
      continue;
    }
    if (!(await confirm(d.prompter, `Run the commands for ${row.name}?`))) {
      d.say(`  Nothing was run for ${row.name}.`);
      continue;
    }
    const programPath = d.which(row.program!)!;
    let ok = true;
    for (const [i, argv] of plan.run.entries()) {
      d.say(`  > ${shellLine(argv)}`);
      const code = await d.spawn(programPath, argv.slice(1), { stdio: 'inherit', env, cwd: d.home, shell: false });
      if (stopped) {
        d.say('  Stopped. Nothing more was run.');
        return code === 0 ? 130 : code;
      }
      if (code === 0) continue;
      ok = false;
      failed = true;
      d.say(`  That command ended with code ${code}.`);
      if (i === plan.run.length - 1) break;
      if (!(await confirm(d.prompter, `Go on with the next command for ${row.name}?`))) break;
    }
    if (ok) done.push(id);
  }
  } finally {
    unlisten();
  }
  // R-19, the other job. Only where `stav launch` can start the agent; else the agent's own page.
  const launchable = done.map(launchName).filter((n): n is string => n !== null);
  if (done.length) d.say('');
  if (launchable.length) {
    d.say(`Send this agent's model traffic through Stav: ${launchable.map((n) => `stav launch ${n}`).join(' or ')}`);
  } else if (done.length) {
    d.say("Send this agent's model traffic through Stav: see https://stav.ai/apps.md");
  }
  return failed ? 1 : 0;
}
