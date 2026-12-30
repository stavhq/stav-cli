/**
 * `stav launch <app>` (R-19): make or reuse a key for the app, ask once,
 * then start the app pointed at Stav.
 *
 * Order matters: everything that can refuse runs before the question, and
 * nothing changes (no key made, nothing stored) before the person says yes.
 */

import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { suggestApp } from './app-names.js';
import { adapterForApp, MODEL_RE, resolveApp, type Adapter, type ChatModel, type LaunchPlan } from './adapters/index.js';
import type { Config } from './config.js';
import { StavError } from './errors.js';
import type { Fetch } from './http.js';
import { confirm, type Prompter } from './prompt.js';
import { Stav, type PublicApp } from './stav.js';
import { appKeyName, saveAppKey, type Store } from './store/index.js';
import { updateCommand } from './update-check.js';
import { compareVersions } from './version-compare.js';
import { VERSION } from './version.js';
import { chooseWorkspace } from './workspace.js';
import { knownAgents } from './setup/setup.js';

export interface LaunchOptions {
  app: string;
  model?: string;
  workspace?: string;
  yes?: boolean;
  /** Show every setting and warning before asking, not only the key and the model. */
  verbose?: boolean;
  appArgs: string[];
}

export interface Deps {
  cfg: Config;
  fetchFn: Fetch;
  store: Store;
  prompter: Prompter;
  env: NodeJS.ProcessEnv;
  settings: Record<string, string>;
  saveSetting(name: string, value: string): Promise<void>;
  /** A valid access token, or null when not signed in. */
  token(): Promise<string | null>;
  /** Run the browser sign-in; resolves when signed in. */
  signIn(): Promise<void>;
  /** Find a program on PATH. */
  which(program: string): string | null;
  spawn(command: string, args: string[], options: SpawnOptions): Promise<number>;
  log(line: string): void;
  platform: NodeJS.Platform;
  /** The folder the app starts in. */
  cwd?: string;
}

/** The npm package that installs each app's program. */
export const INSTALL_PACKAGE: Readonly<Record<string, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  dsh: '@deepseek-ai/dsh',
  kilo: '@kilocode/cli',
  copilot: '@github/copilot',
  pi: '@earendil-works/pi-coding-agent',
  kimi: '@moonshot-ai/kimi-code',
  opencode: '@opencode/cli',
};

export const INSTALL_HINT: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(INSTALL_PACKAGE).map(([program, pkg]) => [program, `npm install -g ${pkg}`])),
  // Not on npm: Hermes installs with its own installer, so the CLI only says where.
  hermes: 'its installer, see https://hermes-agent.nousresearch.com/docs/getting-started/quickstart',
  // A Bun package (its command is a TypeScript file run by Bun), so not installed with npm.
  omp: 'curl -fsSL https://omp.sh/install | sh, or bun install -g @oh-my-pi/pi-coding-agent (see https://omp.sh)',
};

interface StoredKey {
  id: string;
  secret: string;
}

/** What the run will do, worked out before anything changes. */
interface Plan {
  adapter: Adapter;
  slug: string;
  model: string | null;
  programPath: string;
  /**
   * A new key is always a personal key first. ``orWorkspaceKey``: an OWNER
   * or ADMIN whose workspace refuses the personal key by policy gets a
   * workspace key instead (Roland 2026-11-27, amends C-5).
   */
  key: { secret: string; source: 'env' | 'stored' } | { create: true; orWorkspaceKey: boolean; name: string };
  workspace?: { id: string; name: string };
  /** Save the workspace as the default: only when the person picked it, never for a one-off --workspace. */
  rememberWorkspace?: boolean;
  /** Who the saved key belongs to on this machine. */
  person?: string;
  /** The app was installed by this run, on the person's yes. */
  installed?: boolean;
  token?: string;
}

/**
 * Everything that can refuse runs first; only then, if the app is missing,
 * is the install offered, so a yes never installs an app for a launch that
 * would be refused anyway.
 */
export async function planLaunch(opts: LaunchOptions, d: Deps): Promise<Plan> {
  const plan = await checkLaunch(opts, d);
  return plan.programPath ? (plan as Plan) : { ...plan, programPath: await offerInstall(plan.adapter, opts, d), installed: true };
}

async function checkLaunch(opts: LaunchOptions, d: Deps): Promise<Omit<Plan, 'programPath'> & { programPath: string | null }> {
  if (d.platform === 'win32') {
    throw new StavError('The Stav CLI does not launch apps on Windows yet. Use WSL, or set the app up by hand: https://stav.ai/apps', 'unsupported_platform');
  }
  const slug = resolveApp(opts.app);
  const adapter = adapterForApp(slug);
  const hint = adapter ? null : suggestApp(opts.app);
  if (!adapter) throw new StavError(`The Stav CLI cannot launch "${opts.app}".${hint ? ` Did you mean "${hint}"?` : ''} Run stav apps to see the apps it can.`, 'unknown_app');

  const stav = new Stav(d.cfg, d.fetchFn);
  const app = await stav.app(slug);
  checkLaunchable(app, adapter, slug);

  const model = opts.model ?? app!.launch_recipe!.default_model ?? null;
  if (model !== null && !MODEL_RE.test(model)) {
    throw new StavError(`"${model}" is not a model id. Use one like zai-org/glm-5-2 or auto:eu.`, 'bad_model');
  }

  const programPath = d.which(adapter.program);
  const conflict = adapter.conflicts ? await adapter.conflicts(d.env.HOME, d.cwd, d.env, opts.appArgs ?? []) : null;
  if (conflict) throw new StavError(conflict, 'settings_conflict');

  // A key in the environment: no sign-in, no key made (B.9).
  const envKey = d.env.STAV_API_KEY?.trim();
  if (envKey) return { adapter, slug, model, programPath, key: { secret: envKey, source: 'env' } };

  let token = await d.token();
  if (!token) {
    if (!d.prompter.interactive) {
      throw new StavError('You are not signed in. Run stav login, or set STAV_API_KEY.', 'not_signed_in');
    }
    if (!(await confirm(d.prompter, 'You are not signed in to Stav. Sign in now in your browser?'))) {
      throw new StavError('Not signed in.', 'not_signed_in');
    }
    await d.signIn();
    token = await d.token();
    if (!token) throw new StavError('Sign-in did not finish.', 'not_signed_in');
  }

  const workspace = await chooseWorkspace(await stav.workspaces(token), opts.workspace, d.settings.workspace, d.prompter);
  const rememberWorkspace = !opts.workspace && d.settings.workspace !== workspace.id;
  const me = await stav.me(token, workspace.id);
  const person = me.email;
  const role = (me.team_role ?? workspace.role ?? '').toUpperCase();

  const balance = await stav.walletBalance(token, workspace.id);
  if (balance !== null && balance <= 0) {
    throw new StavError(
      `The workspace ${workspace.name} has no credits, so ${adapter.displayName} would get no answers. Add credits at ${d.cfg.apiUrl}/app/billing, then run this again.`,
      'wallet_empty',
    );
  }

  // Saved per workspace, app AND person: another person signed in on the
  // same account never gets this person's key.
  const stored = await readStoredKey(d.store, appKeyName(workspace.id, slug, person));
  if (stored) {
    const check = await stav.checkKey(stored.secret);
    if (check?.valid && check.team_id === workspace.id) {
      return { adapter, slug, model, programPath, key: { secret: stored.secret, source: 'stored' }, workspace, rememberWorkspace, person, token };
    }
  }
  const orWorkspaceKey = role === 'OWNER' || role === 'ADMIN';
  return {
    adapter, slug, model, programPath, workspace, rememberWorkspace, person, token,
    key: { create: true, orWorkspaceKey, name: `${adapter.displayName} (${me.email})` },
  };
}

/**
 * The app is not on PATH. In a terminal, offer to install it with npm and
 * do so only on a yes; otherwise refuse and say the command. --yes never
 * installs: it answers the key question, and a global install is a
 * different thing to agree to. Returns the program's path once installed.
 */
async function offerInstall(adapter: Adapter, opts: LaunchOptions, d: Deps): Promise<string> {
  const pkg = INSTALL_PACKAGE[adapter.program];
  const hint = INSTALL_HINT[adapter.program] ?? adapter.program;
  const refuse = (text = `${adapter.displayName} is not installed. Install it with: ${hint}`) => new StavError(text, 'not_installed');
  const npm = pkg ? d.which('npm') : null;
  if (!pkg || !npm || !d.prompter.interactive || opts.yes) throw refuse();
  if (!(await confirm(d.prompter, `${adapter.displayName} is not installed. Install it now with ${hint}?`))) throw refuse();
  // An argv array and no shell, like the app itself.
  // npm runs the package's install scripts: they get no STAV_* variable,
  // so a key in STAV_API_KEY never reaches them.
  const env = Object.fromEntries(Object.entries(d.env).filter(([k]) => !k.toUpperCase().startsWith('STAV_')));
  const code = await d.spawn(npm, ['install', '-g', pkg], { stdio: 'inherit', env, shell: false });
  if (code !== 0) {
    throw new StavError(`npm could not install ${adapter.displayName} (exit code ${code}). Install it yourself with: ${hint}`, 'install_failed');
  }
  const installed = d.which(adapter.program);
  if (!installed) {
    throw refuse(`${adapter.displayName} was installed, but "${adapter.program}" is not on your PATH. Open a new terminal, or add npm's global bin folder (npm prefix -g) to PATH, then run this again.`);
  }
  d.log(`Installed ${adapter.displayName}.`);
  return installed;
}

function checkLaunchable(app: PublicApp | null, adapter: Adapter, slug: string): void {
  if (!app) {
    throw new StavError(`${adapter.displayName} is not in the Stav app catalogue yet.`, 'not_launchable');
  }
  const r = app.launch_recipe;
  if (!app.cli_available || !r) {
    throw new StavError(`${adapter.displayName} cannot be launched with the Stav CLI yet. See https://stav.ai/apps/${slug} to set it up by hand.`, 'not_launchable');
  }
  if (r.adapter !== adapter.name) {
    throw new StavError(`Stav launches ${adapter.displayName} in a way this CLI does not know. Update it: ${updateCommand()}`, 'update_cli');
  }
  if (compareVersions(VERSION, r.min_cli) < 0) {
    throw new StavError(`Launching ${adapter.displayName} needs Stav CLI ${r.min_cli} or newer (this is ${VERSION}). Update it: ${updateCommand()}`, 'update_cli');
  }
}

async function readStoredKey(store: Store, name: string): Promise<StoredKey | null> {
  const raw = await store.get(name);
  if (!raw) return null;
  try {
    const k = JSON.parse(raw) as StoredKey;
    return typeof k.secret === 'string' ? k : null;
  } catch {
    return null;
  }
}

/** The refusal of a key, said so the person knows who can fix it. */
async function explainRefusal(err: StavError, stav: Stav, token: string, teamId: string, workspaceName: string): Promise<StavError> {
  const admins = await stav.admins(token, teamId);
  const who = admins.length ? `An owner or admin (${admins.slice(0, 3).join(', ')}) can change this` : 'An owner or admin of the workspace can change this';
  const policy = `${stav.cfg.apiUrl}/app/api-key-policies`;
  const text: Record<string, string> = {
    user_keys_not_enabled: `Personal keys are turned off in ${workspaceName}. ${who} under Govern → Key policies (${policy}).`,
    self_service_disabled: `In ${workspaceName}, members cannot make their own personal keys. ${who} under Govern → Key policies (${policy}).`,
    approval_required: `In ${workspaceName}, a personal key needs an admin's approval. Ask for one in the portal (${stav.cfg.apiUrl}/app/api-keys); ${who.toLowerCase()}.`,
    max_user_keys_reached: `You have the most personal keys ${workspaceName} allows. Revoke one you do not use (${stav.cfg.apiUrl}/app/api-keys), or ${who.toLowerCase()}.`,
    max_user_key_seats_reached: `${workspaceName} has used all its personal-key seats. ${who}.`,
    ip_allowlist_required: `${workspaceName} requires an IP allowlist on every workspace key, and the CLI cannot know yours. Make the key in the portal (${stav.cfg.apiUrl}/app/api-keys) and run with STAV_API_KEY.`,
    team_key_limit_reached: `${workspaceName} has the most workspace keys it allows. Revoke one you do not use (${stav.cfg.apiUrl}/app/api-keys).`,
  };
  return text[err.code] ? new StavError(text[err.code], err.code, err.status) : err;
}

/**
 * The refusals of a personal key that come from the workspace's key policy.
 * Each is a 403 that makes nothing, so trying a workspace key after it
 * leaves no half-made key behind.
 */
export const POLICY_REFUSALS: ReadonlyMap<string, string> = new Map([
  ['user_keys_not_enabled', 'personal keys are turned off'],
  ['self_service_disabled', 'members cannot make their own personal keys'],
  ['approval_required', 'a personal key needs an approval'],
  ['max_user_keys_reached', 'you have the most personal keys it allows'],
  ['max_user_key_seats_reached', 'all its personal-key seats are used'],
]);

/** Make the key if the plan says so, store it, and return the secret. */
export async function settleKey(plan: Plan, d: Deps): Promise<string> {
  if (!('create' in plan.key)) return plan.key.secret;
  const stav = new Stav(d.cfg, d.fetchFn);
  const body = { name: plan.key.name, scopes: [...plan.adapter.scopes], client_app: plan.slug };
  const refused = async (err: unknown) =>
    err instanceof StavError ? explainRefusal(err, stav, plan.token!, plan.workspace!.id, plan.workspace!.name) : err;
  let made;
  let personal = true;
  try {
    made = await stav.createUserKey(plan.token!, plan.workspace!.id, body);
  } catch (err) {
    if (!plan.key.orWorkspaceKey || !(err instanceof StavError) || !POLICY_REFUSALS.has(err.code)) throw await refused(err);
    d.log(`In ${plan.workspace!.name}, ${POLICY_REFUSALS.get(err.code)}, so a workspace key is made instead.`);
    personal = false;
    try {
      made = await stav.createTeamKey(plan.token!, plan.workspace!.id, body);
    } catch (err2) {
      throw await refused(err2);
    }
  }
  await saveAppKey(d.store, appKeyName(plan.workspace!.id, plan.slug, plan.person!), JSON.stringify({ id: made.id, secret: made.full_key }));
  if (personal && !(made.scopes && made.scopes.length)) {
    // A Stav that does not yet set scopes on personal keys makes a key with
    // full access: say so rather than claim it is scoped.
    d.log(`Note: this personal key has full access; your workspace's Stav does not limit personal keys to ${plan.adapter.scopes.join(', ')} yet.`);
  }
  return made.full_key;
}

export function describePlan(
  plan: Plan,
  launch: LaunchPlan,
  appArgs: string[],
  storeKind: Store['kind'] = 'keychain',
  verbose = false,
): string[] {
  const lines: string[] = [];
  if (plan.workspace) lines.push(`Workspace: ${plan.workspace.name}`);
  if (!verbose) {
    const name = plan.adapter.displayName;
    if ('create' in plan.key) {
      // The key's access, and the workspace key an owner or admin may get
      // instead, are said before the question; the rest is --verbose.
      const fallback = plan.key.orWorkspaceKey ? '; a workspace key if personal keys are off' : '';
      lines.push(`Make an API key for ${name} (${plan.adapter.scopes.join(', ')}${fallback}) and start it with ${launch.summary}.`);
    }
    else lines.push(`Start ${name} with ${launch.summary}, using ${plan.key.source === 'env' ? 'the key in STAV_API_KEY' : 'your saved key'}.`);
    if (launch.warning) lines.push(launch.warning);
    if (appArgs.length) lines.push(`Your arguments: ${appArgs.join(' ')}`);
    lines.push('Add --verbose to see the details.');
    return lines;
  }
  const keep = storeKind === 'keychain'
    ? 'keep it in your keychain (never in this folder)'
    : 'keep it in a file only you can read (no keychain here; never in this folder)';
  if ('create' in plan.key) {
    // A Stav that does not yet limit personal keys makes this key with
    // full access. The short plan leaves that out; settleKey says so once
    // the key is made.
    lines.push(
      `Make a personal API key "${plan.key.name}" with access to ${plan.adapter.scopes.join(', ')} only, and ${keep} for next time. If Stav cannot limit personal keys yet, the key has full access to your workspace.`,
    );
    if (plan.key.orWorkspaceKey) {
      lines.push(`If ${plan.workspace!.name} does not allow personal keys, make a workspace API key with the same name and access instead.`);
    }
  } else {
    lines.push(plan.key.source === 'env' ? 'Use the key in STAV_API_KEY.' : `Use your saved ${plan.adapter.displayName} key.`);
  }
  lines.push(`Start ${plan.adapter.displayName} (${plan.programPath}) with:`);
  for (const l of launch.describe) lines.push(`  ${l}`);
  if (appArgs.length) lines.push(`  your arguments: ${appArgs.join(' ')}`);
  return lines;
}

export async function launch(opts: LaunchOptions, d: Deps): Promise<number> {
  const plan = await planLaunch(opts, d);
  const started = { gatewayUrl: d.cfg.gatewayUrl, model: plan.model, appArgs: opts.appArgs, interactive: d.prompter.interactive };
  const preview = plan.adapter.plan({ ...started, key: '<key>' });
  for (const line of describePlan(plan, preview, opts.appArgs, d.store.kind, opts.verbose)) d.log(line);
  const changes = 'create' in plan.key;
  if (!opts.yes) {
    if (!d.prompter.interactive) {
      if (changes) throw new StavError('This makes an API key. Run it in a terminal, or add --yes.', 'confirm_required');
    } else if (!(await confirm(d.prompter, changes ? 'Go ahead?' : 'Start it?'))) {
      d.log(plan.installed ? `No key was made, and ${plan.adapter.displayName} was not started. It stays installed.` : 'Nothing was changed.');
      return 1;
    }
  }
  if (plan.workspace && plan.rememberWorkspace) await d.saveSetting('workspace', plan.workspace.id);
  const secret = await settleKey(plan, d);
  // Both reads at once: each gives up after its own timeout.
  const [contextWindow, models] = await Promise.all([readContextWindow(plan, secret, d), readModelList(plan, secret, d)]);
  const run = plan.adapter.plan({ ...started, key: secret, contextWindow, models });
  const env: NodeJS.ProcessEnv = { ...d.env };
  for (const k of run.unset) delete env[k];
  Object.assign(env, run.env);
  // An argv array and no shell: nothing in a value is ever run as a command.
  const code = await d.spawn(plan.programPath, [...run.args, ...opts.appArgs], { stdio: 'inherit', env, shell: false });
  // The other job (one-prompt setup R-19): the plugin lets this agent manage the workspace.
  // Only for an agent `stav setup` knows (not DeepSeek Harness, unlisted).
  if (knownAgents().some(([id]) => plan.adapter.apps.includes(id))) d.log('Manage your workspace from this agent: stav setup');
  return code;
}

/**
 * The model's context window for this workspace, when the adapter wants it.
 * Never stops the launch: without it the app keeps its own assumption, and
 * the person is told.
 */
async function readContextWindow(plan: Plan, key: string, d: Deps): Promise<number | null> {
  if (!plan.model || !plan.adapter.wantsContextWindow?.(plan.model)) return null;
  let n: number | null = null;
  d.log(`Reading the context window of ${plan.model} from Stav...`);
  try {
    const stav = new Stav(d.cfg, d.fetchFn);
    stav.onNote = d.log;
    n = await stav.modelContext(key, plan.model);
  } catch (err) {
    d.log(`Could not read the context window of ${plan.model} (${err instanceof Error ? err.message : String(err)}); ${plan.adapter.displayName} starts without the window from Stav (see the plan above for what it uses).`);
    return null;
  }
  if (n === null) d.log(`Stav does not know the context window of ${plan.model} for your workspace; ${plan.adapter.displayName} starts without the window from Stav (see the plan above for what it uses).`);
  return n;
}

/**
 * Every chat model, Router and auto the key may use, when the adapter wants
 * them for the app's model picker. Never stops the launch: without the list
 * the app offers only the launch's model, and the person is told.
 * ``undefined`` when the adapter does not want it.
 */
async function readModelList(plan: Plan, key: string, d: Deps): Promise<ChatModel[] | null | undefined> {
  if (!plan.adapter.wantsModelList) return undefined;
  d.log('Reading the models and Routers your key may use from Stav...');
  try {
    const list = await new Stav(d.cfg, d.fetchFn).chatModels(key);
    if (list === null) d.log(`Stav did not list the models for this key; ${plan.adapter.displayName} offers only ${plan.model ?? 'auto'}.`);
    else d.log(`Stav listed ${list.length} models and Routers for this key.`);
    return list;
  } catch (err) {
    d.log(`Could not read the models your key may use (${err instanceof Error ? err.message : String(err)}); ${plan.adapter.displayName} offers only ${plan.model ?? 'auto'}.`);
    return null;
  }
}

/** PATH lookup without a shell. */
export function which(program: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, program);
    // Absolute PATH entries only: an empty or relative entry would run a
    // program from the current folder.
    if (!path.isAbsolute(dir)) continue;
    try {
      accessSync(full, constants.X_OK);
      if (!statSync(full).isFile()) continue;
      return full;
    } catch {
      // Not here.
    }
  }
  return null;
}

/** Run the app in the foreground; resolve with its exit code. */
export function runChild(command: string, args: string[], options: SpawnOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = nodeSpawn(command, args, options);
    // Ctrl-C reaches the app by itself (same foreground process group), so
    // the CLI only ignores it; forwarding it too would be a second Ctrl-C,
    // which both apps read as "force quit". TERM and HUP are forwarded.
    const onInt = () => undefined;
    const onTerm = () => child.kill('SIGTERM');
    const onHup = () => child.kill('SIGHUP');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    child.on('error', (err) => reject(new StavError(`Could not start ${command}: ${err.message}`, 'spawn_failed')));
    child.on('exit', (code, signal) => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      process.off('SIGHUP', onHup);
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
    });
  });
}
