#!/usr/bin/env node
/**
 * stav — run your coding agent on Stav (apps run on Stav P3, R-17..R-22).
 *
 *   stav login | logout | whoami
 *   stav workspace [<slug>]
 *   stav apps
 *   stav launch <app> [--model <id>] [--workspace <slug>] [--yes] [--verbose] [-- <app arguments>]
 *   stav setup [--agent <id>]   (one-prompt setup R-17..R-20)
 *
 * No telemetry (spec B.9). Once a day it asks npm for the newest version
 * (update-check.ts).
 */

import os from 'node:os';
import { parseArgs } from 'node:util';

import { ADAPTERS } from './adapters/index.js';
import { appsTable, type AppRow } from './app-names.js';
import { agentCommand, TIMES } from './agent/index.js';
import { installGuard } from './agent/output-guard.js';
import { accessToken, defaultIO, login, logout } from './auth/session.js';
import { loadConfig, type Config } from './config.js';
import { StavError } from './errors.js';
import { launch, runChild, which, type Deps } from './launch.js';
import { askHere, rawKeys, terminal } from './prompt.js';
import { terminalText } from './terminal-text.js';
import { Stav } from './stav.js';
import { setup } from './setup/setup.js';
import { forgetAppKeys, openStore, readSettings, writeSetting } from './store/index.js';
import { updateNotice } from './update-check.js';
import { VERSION } from './version.js';
import { chooseWorkspace } from './workspace.js';

const HELP = `stav ${VERSION} — run your coding agent on Stav

Usage:
  stav login                  Sign in through your browser
  stav logout [--forget-keys] Remove the sign-in from this machine
  stav whoami                 Who you are, and which workspace
  stav workspace [<slug>]     Show your workspaces, or choose one
  stav apps                   The apps this CLI can launch, and their names
  stav launch <app> [options] [-- <app arguments>]
  stav setup [--agent <id>]   Install the Stav plugin into the agents on this computer

Launch options:
  --model <id>       The model, e.g. zai-org/glm-5-2 (default: the app's Stav default)
  --workspace <slug> The workspace to use for this run
  --yes              Do not ask before making the key
  --verbose          Show the key's access, every setting and the app's warnings

Setup options:
  --agent <id>       Only this agent, e.g. codex

stav launch changes no agent setting. stav setup runs your agents' own
install commands, after a yes per agent.

Environment:
  STAV_API_KEY       Use this key; no sign-in and no key is made
  STAV_NO_UPDATE_CHECK=1  Do not ask npm for a newer version

Examples:
  stav launch claude
  stav launch codex --model zai-org/glm-5-2
  stav launch dsh                        (a chat in your browser)
  stav launch dsh -- "run the tests"     (one task, in the terminal)
  stav launch kilo
  stav launch opencode
  stav launch copilot -- -p "fix the failing test"
  stav launch pi
  stav launch omp -- -p "fix the failing test"
  stav launch hermes -- -z "fix the failing test"
  stav launch kimi -- -p "fix the failing test"
`;

// Every line goes through terminalText: much of it is text from the Stav API.
const out = (line = '') => process.stdout.write(`${terminalText(line)}\n`);
const err = (line: string) => process.stderr.write(`${terminalText(line)}\n`);

async function main(argv: string[]): Promise<number> {
  const dash = argv.indexOf('--');
  const own = dash >= 0 ? argv.slice(0, dash) : argv;
  const appArgs = dash >= 0 ? argv.slice(dash + 1) : [];
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      model: { type: 'string' },
      workspace: { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
      verbose: { type: 'boolean' },
      agent: { type: 'string' },
      'forget-keys': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const [command, ...rest] = positionals;
  if (values.version) {
    out(VERSION);
    return 0;
  }
  if (values.help || !command || command === 'help') {
    out(HELP);
    return command || values.help ? 0 : 1;
  }

  const cfg = loadConfig();
  const fetchFn = fetch;
  if (command === 'agent') {
    // While a view can draw the screen, everything that goes to the terminal
    // is checked: stdout (the screen, the steps, the question's readline,
    // which writes to process.stdout) and stderr. Taken off again before the
    // error, if any, is printed.
    const removeGuards = rest[0] === 'watch' ? [installGuard(process.stdout), installGuard(process.stderr)] : [];
    try {
      return await agent(rest, appArgs, cfg, fetchFn, values.workspace);
    } finally {
      for (const remove of removeGuards.reverse()) remove();
    }
  }
  if (command === 'setup') {
    // Before the update check and the store: stav setup writes no file (R-18).
    return setup({ agent: values.agent }, {
      prompter: terminal, env: process.env, home: os.homedir(), which: (p) => which(p), spawn: runChild, say: out, platform: process.platform,
      onSignal: (fn) => {
        for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, fn);
        return () => {
          for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.off(s, fn);
        };
      },
    });
  }
  // Before the command: an app that is started takes over the terminal.
  for (const line of await updateNotice({ fetchFn, env: process.env, isTerminal: Boolean(process.stderr.isTTY) })) err(line);
  const store = await openStore();
  const stav = new Stav(cfg, fetchFn);
  const token = () => accessToken(fetchFn, cfg, store);

  switch (command) {
    case 'login': {
      await login(fetchFn, cfg, store, defaultIO);
      const t = await token();
      if (t) {
        const all = await stav.workspaces(t);
        const settings = await readSettings();
        if (all.length) {
          let w;
          try {
            w = await chooseWorkspace(all, values.workspace, settings.workspace, terminal);
          } catch (e) {
            // The sign-in itself worked and is saved; only the choice is left.
            if (e instanceof StavError && e.code === 'workspace_required') {
              out(`Signed in. ${e.message}`);
              return 0;
            }
            throw e;
          }
          await writeSetting('workspace', w.id);
          out(`Signed in. Workspace: ${w.name}.`);
        } else {
          out('Signed in. You are not in a workspace yet: create one at https://stav.ai/app.');
        }
        return 0;
      }
      throw new StavError('Sign-in did not finish. Run stav login again.', 'not_signed_in');
    }
    case 'logout': {
      const had = await logout(fetchFn, cfg, store);
      const forgotten = values['forget-keys'] ? await forgetAppKeys(store) : 0;
      await writeSetting('workspace', null);
      out(had ? 'Signed out.' : 'You were not signed in.');
      out(values['forget-keys']
        ? `Removed ${forgotten} saved app key${forgotten === 1 ? '' : 's'} from this machine. They still work until revoked in the portal.`
        : 'Saved app keys stay on this machine for the next launch. Remove them with stav logout --forget-keys.');
      return 0;
    }
    case 'whoami': {
      const envKey = process.env.STAV_API_KEY?.trim();
      if (envKey) {
        const check = await stav.checkKey(envKey);
        if (!check?.valid) throw new StavError('The key in STAV_API_KEY does not work.', 'bad_key');
        out(`Using the key in STAV_API_KEY: "${check.api_key_name ?? check.api_key_id}" in workspace ${check.team_name ?? check.team_id}.`);
        return 0;
      }
      const t = await token();
      if (!t) {
        out('You are not signed in. Run stav login.');
        return 1;
      }
      const settings = await readSettings();
      const mine = await stav.workspaces(t);
      const chosen = mine.find((w) => w.id === settings.workspace);
      const me = await stav.me(t, chosen?.id);
      const name = [me.first_name, me.last_name].filter(Boolean).join(' ');
      out(`${name ? `${name} <${me.email}>` : me.email}`);
      if (chosen) out(`Workspace: ${chosen.name} (${chosen.role.toLowerCase()})`);
      else out(mine.length > 1 ? 'No workspace chosen: run stav workspace <slug>.' : mine.length ? `Workspace: ${mine[0].name}` : 'No workspace yet.');
      out(`Keys are kept in: ${store.kind === 'keychain' ? 'your keychain' : 'a file only you can read'}`);
      return 0;
    }
    case 'workspace': {
      const t = await token();
      if (!t) throw new StavError('You are not signed in. Run stav login.', 'not_signed_in');
      const all = await stav.workspaces(t);
      const settings = await readSettings();
      if (rest[0]) {
        const w = await chooseWorkspace(all, rest[0], undefined, terminal);
        await writeSetting('workspace', w.id);
        out(`Workspace: ${w.name}.`);
        return 0;
      }
      for (const w of all) out(`${w.id === settings.workspace ? '*' : ' '} ${w.name}${w.slug ? ` (${w.slug})` : ''}, ${w.role.toLowerCase()}`);
      return 0;
    }
    case 'apps': {
      const rows: AppRow[] = [];
      for (const a of ADAPTERS) {
        for (const slug of a.apps) {
          const app = await stav.app(slug).catch(() => null);
          rows.push({ slug, displayName: a.displayName, ready: Boolean(app?.cli_available) });
        }
      }
      for (const line of appsTable(rows)) out(line);
      out('\nStart one with its name or its long name, for example: stav launch claude');
      return 0;
    }
    case 'launch': {
      const app = rest[0];
      if (!app) throw new StavError('Say which app: stav launch <app>. Run stav apps to see them.', 'usage');
      const deps: Deps = {
        cfg, fetchFn, store, prompter: terminal, env: process.env,
        settings: await readSettings(),
        saveSetting: (n, v) => writeSetting(n, v),
        token,
        signIn: async () => {
          await login(fetchFn, cfg, store, defaultIO);
        },
        which: (p) => which(p),
        spawn: runChild,
        log: err,
        platform: process.platform,
        cwd: process.cwd(),
      };
      return launch({ app, model: values.model, workspace: values.workspace, yes: values.yes, verbose: values.verbose, appArgs }, deps);
    }
    default:
      err(`Unknown command "${command}".\n`);
      out(HELP);
      return 1;
  }
}

/** `stav agent …`. Before the store is opened: pair and watch refuse first. */
function agent(rest: string[], appArgs: string[], cfg: Config, fetchFn: typeof fetch, workspace: string | undefined): Promise<number> {
  return agentCommand([...rest, ...appArgs], {
    cfg, fetchFn, openStore, env: process.env, times: TIMES,
    isTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    token: (s) => accessToken(fetchFn, cfg, s),
    workspace: async (s) => {
      const stored = (await readSettings()).workspace;
      if (!workspace) return stored;
      const t = await accessToken(fetchFn, cfg, s);
      return t ? (await chooseWorkspace(await new Stav(cfg, fetchFn).workspaces(t), workspace, stored, terminal)).id : stored;
    },
    ask: askHere,
    openBrowser: defaultIO.open,
    write: (text) => new Promise((resolve, reject) => process.stdout.write(text, (e) => (e ? reject(e) : resolve()))),
    columns: () => process.stdout.columns || 80,
    rows: () => process.stdout.rows || 24,
    onResize: (fn) => {
      process.stdout.on('resize', fn);
      return () => process.stdout.off('resize', fn);
    },
    keys: (fn) => rawKeys(process.stdin, fn),
    // SIGTERM too: without a handler it would end the program in the screen view, with raw mode on.
    onInterrupt: (fn) => {
      process.on('SIGINT', fn);
      process.on('SIGTERM', fn);
      return () => {
        process.off('SIGINT', fn);
        process.off('SIGTERM', fn);
      };
    },
  });
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    if (e instanceof StavError) {
      if (e.status === 401 && !['bad_key', 'sign_in_failed'].includes(e.code)) {
        err('stav: Your sign-in has expired or was revoked. Run stav login.');
        process.exit(3);
      }
      err(`stav: ${e.message}`);
      process.exit(e.code === 'session_revoked' ? 3 : 2);
    }
    err(`stav: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  },
);
