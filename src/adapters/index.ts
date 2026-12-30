/**
 * The launch adapters compiled into this CLI (C-6, DECIDE-APPS-M).
 *
 * A catalogue row's recipe only picks one of these by name and may give a
 * default model. Everything that runs on the person's machine — the program,
 * its environment and its arguments — is here, reviewed and released with
 * the CLI. No adapter writes a file: Claude Code and Codex take everything
 * from the environment and the command line, DeepSeek Harness reads a
 * fixed overlay file shipped with the CLI (deepseek-harness.patch.yml) whose
 * values all come from the environment, Kilo Code takes its whole
 * provider from KILO_CONFIG_CONTENT and OpenCode from
 * OPENCODE_CONFIG_CONTENT, the GitHub Copilot CLI from its
 * COPILOT_PROVIDER_* variables, and pi from a fixed provider extension
 * shipped with the CLI (pi-stav-provider.js) whose values all come from the
 * environment, and Hermes Agent from a fixed overlay folder shipped with the
 * CLI (hermes-managed/), in a Hermes home of its own. The key goes only into the child's
 * environment, never into its arguments or a file (R-20).
 *
 * adapters.json is byte-identical to the Stav API's
 * app/services/launch_recipes/adapters.json (the admin endpoint checks
 * recipes against it; a lockstep test pins the copy).
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import list from './adapters.json' with { type: 'json' };

export interface LaunchContext {
  /** The gateway origin, no /v1 (https://api.stav.ai). */
  gatewayUrl: string;
  key: string;
  /** A model id already checked against MODEL_RE, or null for the app's own default. */
  model: string | null;
  /**
   * The model's context window in tokens for this key's workspace (the
   * largest any of its serving endpoints states), when the adapter asked
   * for it and Stav knew it.
   */
  contextWindow?: number | null;
  /**
   * Every chat model, Router and ``auto`` the key may use, for the app's
   * model picker, when the adapter asked for it (``wantsModelList``).
   * ``undefined``: the preview, before the key exists; ``null``: the read
   * failed, and only ``model`` is offered.
   */
  models?: readonly ChatModel[] | null;
  /** The arguments after ``--``, as the app will get them. */
  appArgs?: readonly string[];
  /** Whether a person is at the terminal (stdin is not a pipe). */
  interactive?: boolean;
}

/** A model the app may offer in its picker. */
export interface ChatModel {
  /** A model id as MODEL_RE takes it: a model, ``auto`` or ``@workspace/router``. */
  id: string;
  /** Its context window for the key, or null for a Router, ``auto`` or none stated. */
  contextWindow: number | null;
}

export interface LaunchPlan {
  program: string;
  args: string[];
  /** Variables to set in the child's environment. */
  env: Record<string, string>;
  /** Variables to remove from the child's environment. */
  unset: string[];
  /** Every setting, shown before asking with --verbose (never the key). */
  describe: string[];
  /** The model it starts with, as one phrase ("model zai-org/glm-5-2"), for the short plan shown without --verbose. */
  summary: string;
  /** One short warning for the short plan when the app runs commands or edits files (the full note is in describe). */
  warning?: string;
}

export interface Adapter {
  /** The adapter name in a recipe. */
  name: string;
  /** The catalogue slugs it may launch. */
  apps: readonly string[];
  /** The human name, for the key name and messages. */
  displayName: string;
  program: string;
  /** The smallest key scopes the app needs (DECIDE-APPS-N). */
  scopes: readonly string[];
  /** Whether the launch should read the model's context window for this model. */
  wantsContextWindow?(model: string | null): boolean;
  /** Whether the launch should read every chat model the key may use, for the app's model picker. */
  wantsModelList?: boolean;
  plan(ctx: LaunchContext): LaunchPlan;
  /**
   * Settings on this machine that would override the launch, as a message.
   * ``env`` is the person's environment and ``appArgs`` the arguments after
   * ``--``, both as the child will get them.
   */
  conflicts?(
    home?: string,
    cwd?: string,
    env?: Readonly<Record<string, string | undefined>>,
    appArgs?: readonly string[],
  ): Promise<string | null>;
}

/**
 * A model Claude Code knows by name brings its own window, and for one of
 * those CLAUDE_CODE_MAX_CONTEXT_TOKENS is ignored unless compaction is off.
 * A bare claude-* id or an anthropic/claude-* id is left alone.
 */
function claudeKnows(model: string): boolean {
  return /^(anthropic\/)?claude-/.test(model);
}

/**
 * Whether Claude Code should be told this model's window: a model it does
 * not know, and not "auto" or an @workspace/router (the endpoint list then
 * spans every model the Router may pick, and the largest is not the one
 * served).
 */
function claudeNeedsWindow(model: string | null): model is string {
  return model !== null && !isRouted(model) && !claudeKnows(model);
}

/**
 * A model id as the gateway takes it; mirrors launch_recipes.MODEL_RE. Lower
 * case, except a rule after the name: auto:eu, @workspace/router:L3.
 */
export const MODEL_RE = /^(?=.{1,128}$)[a-z0-9@][a-z0-9._/@:-]*(?::(?:[Ee][Uu]|[Ee][Ee][Aa]|[Ll][1-4]))?$/;

/** "auto" or an @workspace/router, with or without a rule after it (auto:L3). */
export function isRouted(model: string): boolean {
  return model === 'auto' || model.startsWith('auto:') || model.startsWith('@');
}

/**
 * The window Claude Code is given for "auto" or a Router. It has none of its
 * own, and Claude Code 2.1.336 assumes 1 million tokens for a name it does
 * not know, so it would compact far too late. 200,000 is the value the app
 * test of auto:eea proved.
 */
export const CLAUDE_ROUTED_CONTEXT = 200_000;

/**
 * The output cap for one model: what the app test proved, but at most a
 * quarter of the context window, so the prompt still fits on a small model.
 * A reasoning model spends these tokens on its thinking too: with 16,384,
 * Kilo Code and pi ran out before they wrote any code. Stav lowers it to an
 * endpoint's own cap and names that in X-Stav-Clamped-Params.
 * pi-stav-provider.js has the same quarter rule.
 */
function outputCap(max: number, contextWindow: number): number {
  return Math.min(max, Math.floor(contextWindow / 4));
}

const claudeCode: Adapter = {
  name: 'claude-code',
  apps: ['claude-code'],
  displayName: 'Claude Code',
  program: 'claude',
  scopes: ['inference:messages'],
  wantsContextWindow: claudeNeedsWindow,
  plan({ gatewayUrl, key, model, contextWindow }) {
    // Claude Code adds /v1 itself: the base URL is the origin. AUTH_TOKEN is
    // sent as a Bearer with no approval prompt; API_KEY would ask once, and
    // both together are ambiguous, so API_KEY is removed.
    const env: Record<string, string> = {
      ANTHROPIC_BASE_URL: gatewayUrl,
      ANTHROPIC_AUTH_TOKEN: key,
    };
    if (model) {
      env.ANTHROPIC_MODEL = model;
      env.ANTHROPIC_SMALL_FAST_MODEL = model;
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
      // Claude Code does not know a non-Claude model's window and assumes
      // 200k. The real one lets it compact at the right point.
      if (contextWindow && claudeNeedsWindow(model)) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(contextWindow);
      if (isRouted(model)) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(CLAUDE_ROUTED_CONTEXT);
    }
    // A window from the person's own shell (another gateway, another model)
    // must never reach a Stav launch: with none from Stav, whatever the
    // model, Claude Code uses its own figure.
    const unsetWindow = !env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ? ['CLAUDE_CODE_MAX_CONTEXT_TOKENS'] : [];
    // The preview runs before the key exists, so the window is not known
    // yet (contextWindow undefined): it is named, not given.
    const describeWindow = env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
      ? [`CLAUDE_CODE_MAX_CONTEXT_TOKENS=${env.CLAUDE_CODE_MAX_CONTEXT_TOKENS} (${model && isRouted(model) ? 'a Router picks the model, so this is a fixed value' : "the model's context window in your workspace"})`]
      : contextWindow === undefined && claudeNeedsWindow(model)
        ? ["CLAUDE_CODE_MAX_CONTEXT_TOKENS=<the model's largest context window in your workspace, read from Stav; a long chat then sends more tokens per turn before it is compacted>"]
        : [];
    const modelLine = model ? `model ${model}` : "Claude Code's own default model";
    return {
      program: 'claude',
      args: [],
      env,
      // Settings that would send Claude Code to another provider for this run.
      unset: [
        'ANTHROPIC_API_KEY',
        'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
        'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_FOUNDRY_BASE_URL',
        ...unsetWindow,
      ],
      describe: [
        `ANTHROPIC_BASE_URL=${gatewayUrl}`,
        'ANTHROPIC_AUTH_TOKEN=<the key, in the environment only>',
        modelLine,
        ...describeWindow,
      ],
      summary: modelLine,
    };
  },
  async conflicts(home = os.homedir(), cwd = process.cwd()) {
    // An env block in a Claude Code settings file beats the shell's
    // environment, so the launch (and the key) would go elsewhere: the
    // user's own file, and the project's files in the folder it starts in.
    const files = [
      [path.join(home, '.claude', 'settings.json'), '~/.claude/settings.json'],
      [path.join(cwd, '.claude', 'settings.json'), '.claude/settings.json in this folder'],
      [path.join(cwd, '.claude', 'settings.local.json'), '.claude/settings.local.json in this folder'],
    ] as const;
    const watched = [
      'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    ];
    for (const [file, label] of files) {
      try {
        const raw = await fs.readFile(file, 'utf8');
        const env = (JSON.parse(raw) as { env?: Record<string, unknown> }).env ?? {};
        const hits = watched.filter((k) => k in env);
        if (hits.length) {
          return `${label} sets ${hits.join(', ')} in its "env" block, which overrides the launch and would send your Stav key there. Remove ${hits.length > 1 ? 'them' : 'it'}, then run stav launch again.`;
        }
      } catch {
        // No file, or not JSON: nothing overrides.
      }
    }
    return null;
  },
};

const codex: Adapter = {
  name: 'codex',
  apps: ['codex'],
  displayName: 'Codex',
  program: 'codex',
  scopes: ['inference:chat'],
  plan({ gatewayUrl, key, model }) {
    // Codex takes the whole provider from -c overrides (checked with codex
    // 0.151), so ~/.codex/config.toml is never touched. The key is read
    // from STAV_API_KEY through env_key.
    const base = `${gatewayUrl}/v1`;
    const args = [
      '-c', 'model_provider="stav"',
      '-c', 'model_providers.stav.name="Stav"',
      '-c', `model_providers.stav.base_url=${JSON.stringify(base)}`,
      '-c', 'model_providers.stav.env_key="STAV_API_KEY"',
      '-c', 'model_providers.stav.wire_api="responses"',
      '-c', 'web_search="disabled"',
    ];
    if (model) args.push('-m', model);
    const modelLine = model ? `model ${model}` : "Codex's own default model";
    return {
      program: 'codex',
      args,
      env: { STAV_API_KEY: key },
      unset: [],
      describe: [
        `a "stav" model provider at ${base}, for this run only (your ~/.codex/config.toml is not changed)`,
        'STAV_API_KEY=<the key, in the environment only>',
        modelLine,
      ],
      summary: modelLine,
    };
  },
};

/** The overlay DeepSeek Harness reads; built next to this module (npm run build copies it). */
export const DSH_PATCH_FILE = fileURLToPath(new URL('./deepseek-harness.patch.yml', import.meta.url));

/** dsh's own guess when nothing sizes a model (its defaultContextWindow). */
const DSH_DEFAULT_CONTEXT_WINDOW = 1_000_000;

/**
 * The output cap dsh asks for on every call. Without one it asks for 128,000,
 * which many models refuse; 32,000 is the value the app test proved.
 */
export const DSH_MAX_TOKENS = 32_000;

/** A named model, not "auto" or an @workspace/router. */
function namedModel(model: string | null): model is string {
  return model !== null && !isRouted(model);
}

/** The options of dsh's browser chat a person may give after ``--``; the one-shot command has none of them. */
const DSH_WEB_OPTION = /^--(no-open|port|host|public-url|trusted-host|tls-cert|tls-key)(=|$)/;

/**
 * Whether to open the browser chat: a person at the terminal gave no task,
 * or the first argument is an option only the browser chat has. With stdin
 * a pipe and no arguments the one-shot command runs: it reads its task there.
 */
function dshOpensChat(appArgs: readonly string[], interactive: boolean): boolean {
  return appArgs.length ? DSH_WEB_OPTION.test(appArgs[0]) : interactive;
}

const deepseekHarness: Adapter = {
  name: 'deepseek-harness',
  apps: ['deepseek-harness'],
  displayName: 'DeepSeek Harness',
  program: 'dsh',
  scopes: ['inference:chat'],
  wantsContextWindow: namedModel,
  plan({ gatewayUrl, key, model, contextWindow, appArgs = [], interactive = false }) {
    // dsh reads model providers only from patch files. --patch adds the
    // shipped overlay for this run; its values come from the STAV_DSH_*
    // variables, a set no other tool uses, so a key dsh has stored or a
    // ~/.dsh/.env cannot stand in for the Stav one. With a task it is the
    // one-shot headless profile; with none, the browser chat (the web
    // profile). dsh ships no terminal chat. With no model, "auto" (the
    // workspace's default Router): dsh's own default is DeepSeek's cloud,
    // which must never get the run.
    const base = `${gatewayUrl}/v1`;
    const id = model ?? 'auto';
    const window = contextWindow && namedModel(model) ? contextWindow : DSH_DEFAULT_CONTEXT_WINDOW;
    // undefined: the preview, before the key exists (launch.ts passes no
    // window); null: read, and Stav knows none.
    const describeWindow = contextWindow && namedModel(model)
      ? `a context window of ${contextWindow} tokens (the model's in your workspace)`
      : contextWindow === undefined && namedModel(model)
        ? "the model's largest context window in your workspace, read from Stav"
        : `dsh's own context window guess (${DSH_DEFAULT_CONTEXT_WINDOW} tokens)`;
    const modelLine = model ? `model ${model}` : 'model auto (your workspace\'s default Router)';
    const noteLine = "note: dsh runs the commands the model writes without asking; DeepSeek's own SAFETY.md says to run it in a container or VM";
    const chat = dshOpensChat(appArgs, interactive);
    // Port 0: any free one. dsh's fixed default port fails when another
    // dsh page is open. The person's own --port comes later and wins.
    const profile = chat ? ['--profile', 'web'] : ['--profile', 'headless'];
    return {
      program: 'dsh',
      args: [...profile, '--patch', DSH_PATCH_FILE, ...(chat ? ['--port', '0'] : [])],
      env: {
        STAV_DSH_API_KEY: key,
        STAV_DSH_BASE_URL: base,
        STAV_DSH_MODEL: id,
        STAV_DSH_CONTEXT_WINDOW: String(window),
        STAV_DSH_MAX_TOKENS: String(DSH_MAX_TOKENS),
        // Feedback would upload the whole session to DeepSeek, not to Stav.
        DSH_TELEMETRY_MODE: 'DISABLED',
      },
      unset: [],
      describe: [
        `${chat ? 'the browser chat dsh --profile web' : 'the one-shot command dsh --profile headless'}, with Stav as its only model provider, at ${base}, for this run only (your own providers in ~/.dsh are not changed)`,
        'STAV_DSH_API_KEY=<the key, in the environment only>',
        modelLine,
        describeWindow,
        `at most ${DSH_MAX_TOKENS} output tokens per call`,
        'DSH_TELEMETRY_MODE=DISABLED (no feedback uploads to DeepSeek)',
        'with a DEEPSEEK_API_KEY in your environment, its web search asks DeepSeek, not Stav',
        noteLine,
        ...(chat
          ? [
              'only this computer can open the page (unless you give --host), and it stops when you press Ctrl-C here (dsh can take up to a minute)',
              'choose the project folder in the page: it does not start in this folder',
              'for one task and no page, give it after --, for example: stav launch dsh -- "run the tests"',
            ]
          : ['give the task after --, for example: stav launch dsh -- "run the tests"; with no task, the chat opens in your browser']),
      ],
      summary: chat ? `${modelLine}, as a chat in your browser` : modelLine,
      warning: chat
        ? 'DeepSeek Harness runs commands without asking. Choose its folder in the page. Press Ctrl-C here to stop it; dsh can take up to a minute.'
        : 'DeepSeek Harness runs commands without asking.',
    };
  },
};

/**
 * The most bytes the model list may take in the one environment variable
 * that carries it. Linux refuses a single variable over 128 KiB
 * (MAX_ARG_STRLEN) and the program would not start; this leaves room for
 * the rest of the value. macOS has no per-variable limit below that. Windows
 * (32,767 characters per variable) is not a concern: `stav launch` refuses
 * win32 before any adapter runs (checkLaunch in launch.ts, code
 * `unsupported_platform`). Lower this before launches on Windows are allowed.
 */
export const MODEL_LIST_BUDGET = 96_000;

/**
 * The models an app's picker offers: the launch's own model first, with its
 * window, then every other one the key may use, in the order Stav gave them
 * (auto, the Routers, the models). Models past ``budget`` bytes, as
 * ``entryBytes`` counts them, are left out and counted in ``dropped``; the
 * launch's model, ``auto`` and the Routers are always kept.
 */
export function pickerModels(
  ctx: Pick<LaunchContext, 'model' | 'contextWindow' | 'models'>,
  defaultContext: number,
  entryBytes: (m: ChatModel) => number,
  budget = MODEL_LIST_BUDGET,
): { models: ChatModel[]; dropped: number } {
  const id = ctx.model ?? 'auto';
  const first: ChatModel = { id, contextWindow: ctx.contextWindow && namedModel(ctx.model) ? ctx.contextWindow : defaultContext };
  const out = [first];
  let used = entryBytes(first);
  let dropped = 0;
  for (const m of ctx.models ?? []) {
    if (m.id === id) continue;
    const entry = { id: m.id, contextWindow: m.contextWindow ?? defaultContext };
    const n = entryBytes(entry);
    if (namedModel(m.id) && used + n > budget) {
      dropped += 1;
      continue;
    }
    used += n;
    out.push(entry);
  }
  return { models: out, dropped };
}

/** The plan's line about the picker, for the preview and the run. */
function describePicker(models: readonly ChatModel[], dropped: number, ctx: Pick<LaunchContext, 'models'>, picker: string): string {
  if (ctx.models === undefined) return `every chat model and Router your key may use, read from Stav, to pick from with ${picker}`;
  if (ctx.models === null) return `only this model in ${picker}: the list of models could not be read from Stav`;
  const more = models.length - 1;
  const left = dropped ? ` (${dropped} more models left out: the list would not fit in one environment variable)` : '';
  return `${more} more models and Routers your key may use, to pick from with ${picker}${left}`;
}

/** The provider id the kilo-code adapter gives Stav; one only the CLI uses, so a "stav" block a person made from the guide never merges into it. */
export const KILO_PROVIDER = 'stav-cli';

/**
 * The most output tokens given per call (limit.output; see outputCap). Kilo
 * Code 7.8.40 itself sends at most 32,000 as max_tokens.
 */
export const KILO_MAX_OUTPUT = 65_536;

/**
 * The context window given for auto, a Router, or a model Stav knows no
 * window for. Kilo Code compacts by it; 128,000 fits the smaller models a
 * Router may pick.
 */
export const KILO_DEFAULT_CONTEXT = 128_000;

const kiloCode: Adapter = {
  name: 'kilo-code',
  apps: ['kilo-code'],
  displayName: 'Kilo Code',
  program: 'kilo',
  scopes: ['inference:chat'],
  wantsContextWindow: namedModel,
  wantsModelList: true,
  plan(ctx) {
    const { gatewayUrl, key, model, contextWindow } = ctx;
    // Kilo Code merges KILO_CONFIG_CONTENT after the global and the project
    // config files, and resolves {env:} in it (checked with Kilo Code
    // 7.8.40), so the whole provider is given in the environment and no file
    // is written. The key itself is only in STAV_KILO_API_KEY, a name no
    // other tool uses. enabled_providers replaces any list the person has,
    // so for this run Stav is the only provider: an agent or small_model in
    // their config set to another provider fails instead of going there.
    // With no model, "auto" (the workspace's default Router), never Kilo's
    // own cloud default.
    const base = `${gatewayUrl}/v1`;
    const id = model ?? 'auto';
    const ref = `${KILO_PROVIDER}/${id}`;
    // The config files merge deep, so a "stav-cli" block in the person's own
    // config keeps every key this one does not set. The SDK and the address
    // are therefore set at both levels Kilo Code reads them from (provider and
    // model); options.baseURL wins over both. Headers from such a block still
    // reach Stav, never anywhere else. Only a Kilo organisation's console
    // config and MDM-managed config merge after KILO_CONFIG_CONTENT; those are
    // set by the person's administrator and are meant to win.
    // Every chat model, Router and auto the key may use is listed, so
    // Kilo's model picker (/models) offers them all; the launch's model is
    // the one selected.
    const sdk = '@ai-sdk/openai-compatible';
    const entry = (m: ChatModel) => ({ name: m.id, provider: { npm: sdk, api: base }, limit: { context: m.contextWindow ?? KILO_DEFAULT_CONTEXT, output: outputCap(KILO_MAX_OUTPUT, m.contextWindow ?? KILO_DEFAULT_CONTEXT) } });
    const picker = pickerModels(ctx, KILO_DEFAULT_CONTEXT, (m) => JSON.stringify({ [m.id]: entry(m) }).length);
    const config = {
      model: ref,
      small_model: ref,
      enabled_providers: [KILO_PROVIDER],
      provider: {
        [KILO_PROVIDER]: {
          npm: sdk,
          api: base,
          name: 'Stav',
          options: { apiKey: '{env:STAV_KILO_API_KEY}', baseURL: base },
          models: Object.fromEntries(picker.models.map((m) => [m.id, entry(m)])),
        },
      },
    };
    // undefined: the preview, before the key exists; null: read, and Stav knows none.
    const describeWindow = contextWindow && namedModel(model)
      ? `a context window of ${contextWindow} tokens (the model's in your workspace)`
      : contextWindow === undefined && namedModel(model)
        ? "the model's largest context window in your workspace, read from Stav"
        : `a context window of ${KILO_DEFAULT_CONTEXT} tokens (Kilo Code compacts the chat by it)`;
    const modelLine = model ? `model ${model}` : "model auto (your workspace's default Router)";
    const agentLine = 'an agent in your Kilo config with a model of its own stops with "Model not found" for this run: Stav is the only provider';
    const noteLine = 'note: Kilo Code runs commands and edits files. It asks before most shell commands, unless your Kilo config allows them (Kilo writes bash: allow into a config file that existed before its first start)';
    return {
      program: 'kilo',
      args: [],
      env: {
        STAV_KILO_API_KEY: key,
        KILO_CONFIG_CONTENT: JSON.stringify(config),
        // Usage data to Kilo, and session uploads to Kilo's cloud when signed in.
        KILO_TELEMETRY_LEVEL: 'off',
        KILO_DISABLE_SESSION_INGEST: '1',
        KILO_DISABLE_SHARE: '1',
      },
      unset: [],
      describe: [
        `Kilo Code with a "${KILO_PROVIDER}" provider at ${base} as its only provider, for this run only (your ~/.config/kilo is not changed)`,
        'STAV_KILO_API_KEY=<the key, in the environment only>',
        modelLine,
        describeWindow,
        describePicker(picker.models, picker.dropped, ctx, '/models'),
        `at most ${KILO_MAX_OUTPUT} output tokens per call`,
        'KILO_TELEMETRY_LEVEL=off, KILO_DISABLE_SESSION_INGEST=1, KILO_DISABLE_SHARE=1 (no usage data or session uploads to Kilo)',
        noteLine,
        agentLine,
        'run one task without the chat screen after --, for example: stav launch kilo-code -- run "fix the failing test". kilo run refuses the shell commands it would ask about; add --auto after run to allow them without asking',
      ],
      summary: modelLine,
      warning: 'Kilo Code runs commands and edits files; it asks before most commands.',
    };
  },
};

/**
 * The name the github-copilot adapter gives the CLI for "auto" or a Router.
 * The Copilot CLI keeps the name "auto" for GitHub's own router and stops
 * before it sends anything ("Auto is unavailable for this account"), so the
 * Stav value goes in COPILOT_PROVIDER_WIRE_MODEL under another name.
 */
export const COPILOT_ROUTER_MODEL = 'stav-router';

const githubCopilot: Adapter = {
  name: 'github-copilot',
  apps: ['github-copilot'],
  displayName: 'GitHub Copilot CLI',
  program: 'copilot',
  scopes: ['inference:chat'],
  plan({ gatewayUrl, key, model }) {
    // Setting COPILOT_PROVIDER_BASE_URL switches the CLI to its own-provider
    // mode: no GitHub sign-in, and a saved ~/.copilot/providers.json is
    // ignored unless COPILOT_PROVIDERS_CONFIG names one (checked with the
    // Copilot CLI 1.0.117, `copilot help environment`). Chat Completions with
    // the openai type is the path the app test proved end to end. With no
    // model, "auto" (the workspace's default Router), never a GitHub model.
    const base = `${gatewayUrl}/v1`;
    const id = model ?? 'auto';
    const routed = !namedModel(id);
    const env: Record<string, string> = {
      COPILOT_PROVIDER_BASE_URL: base,
      COPILOT_PROVIDER_TYPE: 'openai',
      COPILOT_PROVIDER_WIRE_API: 'completions',
      COPILOT_PROVIDER_API_KEY: key,
      COPILOT_MODEL: routed ? COPILOT_ROUTER_MODEL : id,
      // No GitHub sign-in, no telemetry to GitHub, no web tools, no GitHub
      // MCP server, no auto-update: only model traffic leaves, to Stav.
      COPILOT_OFFLINE: 'true',
    };
    if (routed) env.COPILOT_PROVIDER_WIRE_MODEL = id;
    const modelLine = routed
      ? `model ${id}${model ? '' : " (your workspace's default Router)"}, given to the CLI as ${COPILOT_ROUTER_MODEL}`
      : `model ${id}`;
    const noteLine = 'note: the Copilot CLI runs commands and edits files. It asks first unless you pass --allow-all-tools (COPILOT_ALLOW_ALL from your shell is removed for this run)';
    return {
      program: 'copilot',
      args: [],
      env,
      // Settings from the person's shell that would send this run, or the
      // key, somewhere else: a providers file named here wins over the base
      // URL, and a key command or bearer token wins over the key.
      unset: [
        'COPILOT_PROVIDERS_CONFIG',
        'COPILOT_PROVIDER_API_KEY_COMMAND',
        'COPILOT_PROVIDER_BEARER_TOKEN',
        'COPILOT_PROVIDER_HEADERS',
        'COPILOT_PROVIDER_TRANSPORT',
        'COPILOT_PROVIDER_AZURE_API_VERSION',
        'COPILOT_PROVIDER_MODEL_ID',
        // Sizes and image support set for another provider's model.
        'COPILOT_PROVIDER_MAX_PROMPT_TOKENS',
        'COPILOT_PROVIDER_MAX_OUTPUT_TOKENS',
        'COPILOT_PROVIDER_VISION',
        // Approval turned off in the shell: the launch says it asks first.
        'COPILOT_ALLOW_ALL',
        ...(routed ? [] : ['COPILOT_PROVIDER_WIRE_MODEL']),
      ],
      describe: [
        `the Copilot CLI with Stav at ${base} as its model provider, for this run only (no provider settings are written to ~/.copilot)`,
        'COPILOT_PROVIDER_API_KEY=<the key, in the environment only>',
        modelLine,
        'COPILOT_OFFLINE=true (no GitHub sign-in, telemetry, web tools, GitHub MCP server or auto-update)',
        noteLine,
        'run one task without the chat screen after --, for example: stav launch github-copilot -- -p "fix the failing test". -p cannot ask, so it refuses edits and commands; add --allow-tool or --allow-all-tools after the task to allow them without asking',
      ],
      summary: modelLine,
      warning: 'The Copilot CLI runs commands and edits files; it asks first.',
    };
  },
};

/** The provider extension pi loads; built next to this module (npm run build copies it). */
export const PI_EXTENSION_FILE = fileURLToPath(new URL('./pi-stav-provider.js', import.meta.url));

/** The provider id the pi adapter registers; one only the CLI uses. */
export const PI_PROVIDER = 'stav-cli';

/** The most output tokens pi asks for per call (the value the app test proved; see outputCap, which the extension applies per model). */
export const PI_MAX_TOKENS = 65_536;

/** The context window given for auto, a Router, or a model Stav knows none for (pi's own default). */
export const PI_DEFAULT_CONTEXT = 128_000;

const pi: Adapter = {
  name: 'pi',
  apps: ['pi'],
  displayName: 'pi',
  program: 'pi',
  scopes: ['inference:chat'],
  wantsContextWindow: namedModel,
  wantsModelList: true,
  plan(ctx) {
    const { gatewayUrl, key, model, contextWindow } = ctx;
    // pi reads a custom provider's base URL only from models.json, so the
    // shipped extension registers a "stav-cli" provider from the STAV_PI_*
    // variables (checked with pi 1.7.0). --provider is always given: Stav
    // model ids contain "/", which pi reads as a provider otherwise. With no
    // model, "auto" (the workspace's default Router), never pi's own default.
    const base = `${gatewayUrl}/v1`;
    const id = model ?? 'auto';
    const window = contextWindow && namedModel(model) ? contextWindow : PI_DEFAULT_CONTEXT;
    // Every chat model, Router and auto the key may use, for pi's model
    // picker (/model), in STAV_PI_MODELS; the launch's model comes first.
    const toEnv = (m: ChatModel) => ({ id: m.id, contextWindow: m.contextWindow ?? PI_DEFAULT_CONTEXT });
    const picker = pickerModels(ctx, PI_DEFAULT_CONTEXT, (m) => JSON.stringify(toEnv(m)).length + 1);
    // undefined: the preview, before the key exists; null: read, and Stav knows none.
    const describeWindow = contextWindow && namedModel(model)
      ? `a context window of ${contextWindow} tokens (the model's in your workspace)`
      : contextWindow === undefined && namedModel(model)
        ? "the model's largest context window in your workspace, read from Stav"
        : `a context window of ${PI_DEFAULT_CONTEXT} tokens (pi compacts the chat by it)`;
    const modelLine = model ? `model ${model}` : "model auto (your workspace's default Router)";
    const noteLine = 'note: pi runs the commands the model writes without asking, and those commands can read STAV_PI_API_KEY from their environment; run it in a folder or container where that is safe';
    return {
      program: 'pi',
      args: ['--extension', PI_EXTENSION_FILE, '--provider', PI_PROVIDER, '--model', id],
      env: {
        STAV_PI_API_KEY: key,
        STAV_PI_BASE_URL: base,
        STAV_PI_MODEL: id,
        STAV_PI_CONTEXT_WINDOW: String(window),
        STAV_PI_MAX_TOKENS: String(PI_MAX_TOKENS),
        STAV_PI_MODELS: JSON.stringify(picker.models.map(toEnv)),
        // No model catalogue refresh or update check at pi.dev.
        PI_OFFLINE: '1',
      },
      unset: [],
      describe: [
        `pi with a "${PI_PROVIDER}" provider at ${base}, loaded from a file that ships with the Stav CLI, for this run only (no provider settings are written to ~/.pi/agent)`,
        'STAV_PI_API_KEY=<the key, in the environment only>',
        modelLine,
        describeWindow,
        describePicker(picker.models, picker.dropped, ctx, '/model'),
        `at most ${PI_MAX_TOKENS} output tokens per call`,
        'PI_OFFLINE=1 (no model catalogue refresh or update check at pi.dev)',
        noteLine,
        'run one task without the chat screen after --, for example: stav launch pi -- -p "fix the failing test"',
      ],
      summary: modelLine,
      warning: 'pi runs commands without asking.',
    };
  },
  async conflicts(home = os.homedir(), cwd = process.cwd(), env = process.env, appArgs = []) {
    // A "stav-cli" entry in pi's own models.json is merged over the
    // extension and could send the key to another address; a stored
    // credential for it would replace the key. The check reads the folder pi
    // will read. pi accepts comments and a BOM in these files (pi 1.7.0,
    // model-config.js), so the provider id written out anywhere in them
    // counts, parsed or not; an id spelled with JSON escapes is not caught.
    // Not checked: extensions pi loads from <agent-dir>/extensions, from a
    // trusted project's .pi/ or from packages. Those run code in pi already,
    // so they can read the key with or without this launch.
    if (appArgs.some((a) => a === '--agent-dir' || a.startsWith('--agent-dir='))) {
      return 'stav launch pi cannot check a folder given with --agent-dir. Set PI_CODING_AGENT_DIR instead, then run stav launch again.';
    }
    // Exactly the value pi reads: no trimming, so both read the same folder.
    const configured = env.PI_CODING_AGENT_DIR;
    const expanded = configured
      ? configured === '~' || configured.startsWith('~/') ? path.join(home, configured.slice(1)) : configured
      : path.join(home, '.pi', 'agent');
    const dir = path.resolve(cwd, expanded);
    for (const name of ['models.json', 'auth.json']) {
      const file = path.join(dir, name);
      let text: string;
      try {
        text = await fs.readFile(file, 'utf8');
      } catch {
        continue; // No file: nothing overrides.
      }
      if (text.includes(`"${PI_PROVIDER}"`)) {
        return `pi's ${name} (${file}) has an entry for "${PI_PROVIDER}", which would override the launch. Remove it, then run stav launch again.`;
      }
    }
    return null;
  },
};

/** The provider extension omp loads; built next to this module (npm run build copies it). */
export const OMP_EXTENSION_FILE = fileURLToPath(new URL('./omp-stav-provider.js', import.meta.url));

/** The provider id the oh-my-pi adapter registers; one only the CLI uses. */
export const OMP_PROVIDER = 'stav-cli';

/** The most output tokens omp asks for per call (as for pi; outputCap applies it per model). */
export const OMP_MAX_TOKENS = 65_536;

/** The context window given for auto, a Router, or a model Stav knows none for. */
export const OMP_DEFAULT_CONTEXT = 128_000;

const ohMyPi: Adapter = {
  name: 'oh-my-pi',
  apps: ['oh-my-pi'],
  displayName: 'Oh My Pi',
  program: 'omp',
  // inference:models: on a model's first use omp reads /v1/models to learn
  // what serves it (the key the app test proved had both scopes).
  scopes: ['inference:chat', 'inference:models'],
  wantsContextWindow: namedModel,
  wantsModelList: true,
  plan(ctx) {
    const { gatewayUrl, key, model, contextWindow } = ctx;
    // omp reads a custom provider's base URL only from models.yml, so the
    // shipped extension registers a "stav-cli" provider from the STAV_OMP_*
    // variables and picks the model when the session starts: omp cannot find
    // an extension's model given with --model when the id has a colon
    // (auto:eea). Checked with omp 19.4.5. On a model's first use omp reads
    // /v1/models and sends about seven short calls to learn its thinking
    // controls; it keeps the result 30 days. With no model, "auto" (the
    // workspace's default Router), never omp's own default.
    const base = `${gatewayUrl}/v1`;
    const id = model ?? 'auto';
    const window = contextWindow && namedModel(model) ? contextWindow : OMP_DEFAULT_CONTEXT;
    const toEnv = (m: ChatModel) => ({ id: m.id, contextWindow: m.contextWindow ?? OMP_DEFAULT_CONTEXT });
    const picker = pickerModels(ctx, OMP_DEFAULT_CONTEXT, (m) => JSON.stringify(toEnv(m)).length + 1);
    // undefined: the preview, before the key exists; null: read, and Stav knows none.
    const describeWindow = contextWindow && namedModel(model)
      ? `a context window of ${contextWindow} tokens (the model's in your workspace)`
      : contextWindow === undefined && namedModel(model)
        ? "the model's largest context window in your workspace, read from Stav"
        : `a context window of ${OMP_DEFAULT_CONTEXT} tokens (omp compacts the chat by it)`;
    const modelLine = model ? `model ${model}` : "model auto (your workspace's default Router)";
    const noteLine = 'note: omp runs the commands the model writes without asking, and those commands can read STAV_OMP_API_KEY from their environment; run it in a folder or container where that is safe';
    return {
      program: 'omp',
      args: ['--extension', OMP_EXTENSION_FILE, '--offline'],
      env: {
        STAV_OMP_API_KEY: key,
        STAV_OMP_BASE_URL: base,
        STAV_OMP_MODEL: id,
        STAV_OMP_CONTEXT_WINDOW: String(window),
        STAV_OMP_MAX_TOKENS: String(OMP_MAX_TOKENS),
        STAV_OMP_MODELS: JSON.stringify(picker.models.map(toEnv)),
      },
      unset: [],
      describe: [
        `Oh My Pi with a "${OMP_PROVIDER}" provider at ${base}, loaded from a file that ships with the Stav CLI, for this run only (no provider settings are written to ~/.omp/agent)`,
        'STAV_OMP_API_KEY=<the key, in the environment only>',
        modelLine,
        "the model is set when the session starts: choose it with stav launch --model, not with omp's own --model",
        describeWindow,
        describePicker(picker.models, picker.dropped, ctx, '/model'),
        `at most ${OMP_MAX_TOKENS} output tokens per call`,
        "the first use of a model sends about seven short calls to learn its thinking settings (omp keeps the result for 30 days)",
        '--offline (titles, subagents and other side work stay on Stav, not on another provider you signed in to)',
        "omp still refreshes its model catalogue at catalog.stencil.so and checks for updates at build.stencil.so",
        noteLine,
        'run one task without the chat screen after --, for example: stav launch omp -- -p "fix the failing test"',
      ],
      summary: modelLine,
      warning: 'Oh My Pi runs commands without asking.',
    };
  },
  async conflicts(home = os.homedir(), cwd = process.cwd(), env = process.env, appArgs = []) {
    // A "stav-cli" provider in omp's own models.yml does not move the key:
    // the extension's address wins (checked with omp 19.4.5). It does change
    // the models and limits omp uses, and makes omp probe Stav, so the launch
    // stops and says so. The check reads the agent folder omp reads for the
    // default profile. Not checked: a named profile (--profile, OMP_PROFILE)
    // or PI_CONFIG_DIR, which keep their own models.yml elsewhere.
    if (appArgs.some((a) => a === '--model' || a.startsWith('--model='))) {
      return 'stav launch oh-my-pi sets the model itself. Give it with stav launch --model <id>, not after --.';
    }
    const configured = env.PI_CODING_AGENT_DIR;
    const expanded = configured
      ? configured === '~' || configured.startsWith('~/') ? path.join(home, configured.slice(1)) : configured
      : path.join(home, '.omp', 'agent');
    const dir = path.resolve(cwd, expanded);
    for (const name of ['models.yml', 'models.yaml', 'models.json']) {
      const file = path.join(dir, name);
      let text: string;
      try {
        text = await fs.readFile(file, 'utf8');
      } catch {
        continue; // No file: nothing overrides.
      }
      if (text.includes(OMP_PROVIDER)) {
        return `omp's ${name} (${file}) has an entry for "${OMP_PROVIDER}", which would change the launch. Remove it, then run stav launch again.`;
      }
    }
    return null;
  },
};

/** The folder Hermes reads its fixed overlay from; built next to this module (npm run build copies it). */
export const HERMES_MANAGED_DIR = fileURLToPath(new URL('./hermes-managed/', import.meta.url));

/** The provider id in that overlay; one only the CLI uses. */
export const HERMES_PROVIDER = 'stav-cli';

/** The folder that holds the Hermes homes of every launch. */
export function hermesHomes(home: string = os.homedir()): string {
  return path.join(home, '.stav', 'hermes');
}

/**
 * The Hermes home a launch uses: its own, never the person's ~/.hermes, and
 * one per key. Hermes runs every turn in a background process that reads the
 * key from its own environment and from <home>/.env, which wins over the
 * environment. Into the person's home, a launch would use a key saved there
 * or the key of a Hermes window already open; into one shared home, a launch
 * for another workspace would use the key of a launch still open, and bill
 * the wrong workspace (checked with Hermes 0.23.5). The folder name is a
 * short hash of the key, never the key.
 */
export function hermesHome(key: string, home: string = os.homedir()): string {
  return path.join(hermesHomes(home), createHash('sha256').update(key).digest('hex').slice(0, 16));
}

/**
 * Variables that would send this run somewhere else, or change what the
 * overlay sets: another provider, base URL or model, a remote gateway, a
 * profile, or a mode that skips the config or the command approvals. Also
 * STAV_API_KEY: Hermes would take it as the key for any api.stav.ai address.
 */
export const HERMES_UNSET = [
  'STAV_API_KEY',
  'OPENAI_BASE_URL', 'OPENAI_API_KEY',
  'CUSTOM_BASE_URL', 'CUSTOM_API_KEY',
  'OPENROUTER_BASE_URL', 'OPENROUTER_API_KEY',
  'HERMES_INFERENCE_PROVIDER', 'HERMES_INFERENCE_MODEL', 'HERMES_MODEL',
  'HERMES_TUI_PROVIDER', 'HERMES_TUI_GATEWAY_URL', 'HERMES_PROFILE',
  'HERMES_YOLO_MODE', 'HERMES_SAFE_MODE', 'HERMES_IGNORE_USER_CONFIG', 'HERMES_ACCEPT_HOOKS',
] as const;

/** A named model with a rule after it (zai-org/glm-5-2:eu). */
function modelWithRule(model: string | null): boolean {
  return namedModel(model) && /:(?:eu|eea|l[1-4])$/i.test(model);
}

const hermesAgent: Adapter = {
  name: 'hermes-agent',
  apps: ['hermes-agent'],
  displayName: 'Hermes Agent',
  program: 'hermes',
  // Hermes reads GET /v1/models for each model's context window.
  scopes: ['inference:chat', 'inference:models'],
  plan({ gatewayUrl, key, model }) {
    // Hermes takes this run's provider from the overlay in HERMES_MANAGED_DIR,
    // whose values all come from the STAV_HERMES_* variables, and keeps its
    // state in a home of its own (checked with Hermes 0.23.5). It reads each
    // model's context window from Stav itself. The provider and model are
    // also given as arguments: a second window shares the first one's
    // background process, which would otherwise keep the first one's model.
    // With no model, "auto" (the workspace's default Router), never Hermes's
    // own default.
    const base = `${gatewayUrl}/v1`;
    const id = model ?? 'auto';
    const home = hermesHome(key);
    const modelLine = model ? `model ${model}` : "model auto (your workspace's default Router)";
    const noteLine = 'note: Hermes runs the commands the model writes. Commands it does not judge dangerous run without asking, and with -z every command runs without asking. Those commands can read STAV_HERMES_API_KEY from their environment; run it in a folder or container where that is safe';
    return {
      program: 'hermes',
      args: ['--provider', `custom:${HERMES_PROVIDER}`, '-m', id],
      env: {
        HERMES_HOME: home,
        HERMES_MANAGED_DIR,
        STAV_HERMES_API_KEY: key,
        STAV_HERMES_BASE_URL: base,
        STAV_HERMES_MODEL: id,
      },
      unset: [...HERMES_UNSET],
      describe: [
        `Hermes Agent with a "${HERMES_PROVIDER}" provider at ${base}, set by a file that ships with the Stav CLI, for this run only`,
        `a Hermes home of its own in ${hermesHomes()}, one folder per API key (a new key starts an empty one): sessions, memory and skills there are kept apart from your own Hermes, and ~/.hermes is not read or changed`,
        'STAV_HERMES_API_KEY=<the key, in the environment only>',
        modelLine,
        // Hermes looks the name up in GET /v1/models, which lists a model
        // without a rule, and then takes the first id the name contains.
        modelWithRule(model)
          ? "Hermes does not find a model name with a rule in Stav's list and may use another model's context window; to be sure, put the rule on a Router and use @workspace/router"
          : "Hermes reads each model's context window from Stav",
        'no update check at GitHub and no free third-party web search fallback (both would go around Stav)',
        noteLine,
        'run one task without the chat screen after --, for example: stav launch hermes-agent -- -z "fix the failing test"',
      ],
      summary: modelLine,
      warning: modelWithRule(model)
        ? `Hermes Agent can run commands without asking, and it may use another model's context window for ${model}.`
        : 'Hermes Agent can run commands without asking.',
    };
  },
};

/**
 * Variables from the person's shell that would change a Kimi Code launch:
 * the rest of the KIMI_MODEL_* family (sizes, sampling and thinking settings
 * made for another model) and custom headers, which on some protocols can
 * replace the Authorization header.
 */
export const KIMI_UNSET = [
  'KIMI_MODEL_CAPABILITIES',
  'KIMI_MODEL_DISPLAY_NAME',
  'KIMI_MODEL_MAX_OUTPUT_SIZE',
  'KIMI_MODEL_MAX_COMPLETION_TOKENS',
  'KIMI_MODEL_MAX_TOKENS',
  'KIMI_MODEL_REASONING_KEY',
  'KIMI_MODEL_THINKING_EFFORT',
  'KIMI_MODEL_THINKING_KEEP',
  'KIMI_MODEL_ADAPTIVE_THINKING',
  'KIMI_MODEL_TEMPERATURE',
  'KIMI_MODEL_TOP_P',
  'KIMI_CODE_CUSTOM_HEADERS',
] as const;

const kimiCode: Adapter = {
  name: 'kimi-code',
  apps: ['kimi-code'],
  displayName: 'Kimi Code',
  program: 'kimi',
  scopes: ['inference:messages'],
  wantsContextWindow: namedModel,
  plan({ gatewayUrl, key, model, contextWindow }) {
    // Kimi Code builds this run's model from the KIMI_MODEL_* variables, in
    // memory: nothing is written to ~/.kimi-code/config.toml (checked with
    // Kimi Code 2.9.0). The Anthropic Messages format is the path the app
    // test proved for every model: on the OpenAI format Kimi Code always
    // sends prompt_cache_key, which Mistral-served models refuse. The
    // Anthropic SDK adds /v1/messages itself, so the base URL is the origin.
    // With no model, "auto" (the workspace's default Router).
    const id = model ?? 'auto';
    const env: Record<string, string> = {
      KIMI_MODEL_PROVIDER_TYPE: 'anthropic',
      KIMI_MODEL_BASE_URL: gatewayUrl,
      KIMI_MODEL_NAME: id,
      KIMI_MODEL_API_KEY: key,
      // Telemetry and the update check go to Kimi's servers, not to Stav.
      KIMI_DISABLE_TELEMETRY: '1',
      KIMI_CODE_NO_AUTO_UPDATE: '1',
    };
    if (contextWindow && namedModel(id)) env.KIMI_MODEL_MAX_CONTEXT_SIZE = String(contextWindow);
    const describeWindow = env.KIMI_MODEL_MAX_CONTEXT_SIZE
      ? `KIMI_MODEL_MAX_CONTEXT_SIZE=${env.KIMI_MODEL_MAX_CONTEXT_SIZE} (the model's context window in your workspace)`
      : contextWindow === undefined && namedModel(id)
        ? "KIMI_MODEL_MAX_CONTEXT_SIZE=<the model's largest context window in your workspace, read from Stav>"
        : "Kimi Code's own context window figure, 262,144 tokens (Stav states none for this model or Router)";
    const modelLine = model ? `model ${model}` : "model auto (your workspace's default Router)";
    const noteLine = 'note: Kimi Code runs the commands the model writes and edits files. It asks first unless you pass --yolo or --auto, or your ~/.kimi-code/config.toml sets another permission mode; with -p it runs them without asking. Those commands can read KIMI_MODEL_API_KEY from their environment; run it in a folder or container where that is safe';
    return {
      program: 'kimi',
      args: [],
      env,
      unset: [...KIMI_UNSET, ...(env.KIMI_MODEL_MAX_CONTEXT_SIZE ? [] : ['KIMI_MODEL_MAX_CONTEXT_SIZE'])],
      describe: [
        `Kimi Code with Stav at ${gatewayUrl} as its model, Anthropic Messages format, for this run only (~/.kimi-code/config.toml is not changed)`,
        'KIMI_MODEL_API_KEY=<the key, in the environment only>',
        modelLine,
        describeWindow,
        'KIMI_DISABLE_TELEMETRY=1 and KIMI_CODE_NO_AUTO_UPDATE=1 (no telemetry or update check to Kimi)',
        'if you are signed in to a Kimi account, its web fetch tool still goes through Kimi',
        noteLine,
        'run one task without the chat screen after --, for example: stav launch kimi-code -- -p "fix the failing test"',
      ],
      summary: modelLine,
      warning: 'Kimi Code runs commands and edits files; it asks first, except with -p, --yolo or --auto.',
    };
  },
  async conflicts(_home, _cwd, _env, appArgs = []) {
    // -m picks a model from config.toml instead of the one the launch built.
    const hit = appArgs.find((a) => a === '-m' || a === '--model' || a.startsWith('--model='));
    return hit
      ? `${hit} after -- picks a model from your Kimi Code config instead of Stav. Use stav launch kimi-code --model <model> instead.`
      : null;
  },
};

/** The provider id the opencode adapter gives Stav; one only the CLI uses, so a "stav" block a person made from the guide never merges into it. */
export const OPENCODE_PROVIDER = 'stav-cli';

/**
 * The most output tokens given per call (limit.output; see outputCap).
 * OpenCode sends it as max_completion_tokens on every turn, and Stav only
 * uses endpoints that allow that many: 65,536 left out European endpoints
 * capped at 64,000 in the app test. 32,000 is OpenCode's own default.
 */
export const OPENCODE_MAX_OUTPUT = 32_000;

/** The context window given for auto, a Router, or a model Stav knows no window for. OpenCode compacts by it. */
export const OPENCODE_DEFAULT_CONTEXT = 128_000;

const openCode: Adapter = {
  name: 'opencode',
  apps: ['opencode'],
  displayName: 'OpenCode',
  program: 'opencode',
  scopes: ['inference:chat'],
  wantsContextWindow: namedModel,
  wantsModelList: true,
  plan(ctx) {
    const { gatewayUrl, key, model, contextWindow } = ctx;
    // OpenCode 2 reads OPENCODE_CONFIG_CONTENT after the global and the
    // project config files (checked with 2.7.0), so the whole provider is
    // given in the environment and no file is written. The key itself is only
    // in STAV_OPENCODE_API_KEY, a name no other tool uses.
    //
    // --standalone: OpenCode otherwise talks to one background server per
    // user, which keeps the environment it was started with and would see
    // neither the key nor this config.
    //
    // The config files merge deep, so the package and the address are set on
    // the provider and on each model: a "stav-cli" block in the person's own
    // config cannot send the key to another address. The policies make Stav
    // the only provider. Unlike settings, policies in the person's own files
    // win over these ones, so conflicts() below stops the launch when a file
    // has a rule about providers.
    const base = `${gatewayUrl}/v1`;
    const id = model ?? 'auto';
    const ref = `${OPENCODE_PROVIDER}/${id}`;
    const pkg = '@opencode/ai/providers/openai-compatible';
    const entry = (m: ChatModel) => ({
      name: m.id,
      package: pkg,
      settings: { baseURL: base },
      // A Router finds a model that reads images; a named model may not, and
      // Stav then refuses every later turn of the chat too.
      capabilities: { tools: true, input: isRouted(m.id) ? ['text', 'image'] : ['text'], output: ['text'] },
      limit: { context: m.contextWindow ?? OPENCODE_DEFAULT_CONTEXT, output: outputCap(OPENCODE_MAX_OUTPUT, m.contextWindow ?? OPENCODE_DEFAULT_CONTEXT) },
    });
    const picker = pickerModels(ctx, OPENCODE_DEFAULT_CONTEXT, (m) => JSON.stringify({ [m.id]: entry(m) }).length);
    const config = {
      model: ref,
      // The chat title is a call of its own.
      agents: { title: { model: ref } },
      share: 'disabled',
      websearch: false,
      policies: [
        { action: 'provider.use', resource: '*', effect: 'deny' },
        { action: 'provider.use', resource: OPENCODE_PROVIDER, effect: 'allow' },
      ],
      providers: {
        [OPENCODE_PROVIDER]: {
          name: 'Stav',
          env: ['STAV_OPENCODE_API_KEY'],
          package: pkg,
          settings: { baseURL: base },
          models: Object.fromEntries(picker.models.map((m) => [m.id, entry(m)])),
        },
      },
    };
    // undefined: the preview, before the key exists; null: read, and Stav knows none.
    const describeWindow = contextWindow && namedModel(model)
      ? `a context window of ${contextWindow} tokens (the model's in your workspace)`
      : contextWindow === undefined && namedModel(model)
        ? "the model's largest context window in your workspace, read from Stav"
        : `a context window of ${OPENCODE_DEFAULT_CONTEXT} tokens (OpenCode compacts the chat by it)`;
    const modelLine = model ? `model ${model}` : "model auto (your workspace's default Router)";
    return {
      program: 'opencode',
      args: ['--standalone'],
      env: {
        STAV_OPENCODE_API_KEY: key,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      },
      unset: [],
      describe: [
        `OpenCode with a "${OPENCODE_PROVIDER}" provider at ${base} as its only provider, for this run only (your ~/.config/opencode is not changed)`,
        'STAV_OPENCODE_API_KEY=<the key, in the environment only>',
        modelLine,
        describeWindow,
        describePicker(picker.models, picker.dropped, ctx, '/models'),
        `at most ${OPENCODE_MAX_OUTPUT} output tokens per call`,
        '--standalone: a private OpenCode server for this run, not the shared one in the background',
        'web search and session sharing are off (they do not go through Stav). OpenCode still checks for updates and reads its public model list',
        'note: OpenCode runs commands and edits files without asking, also outside this folder, unless your OpenCode config has permission rules',
        'OpenCode shows the cost with a "$", but the number is in your Stav wallet\'s currency',
        'needs OpenCode 2 (npm install -g @opencode/cli). OpenCode 1 has no --standalone: it prints its help and stops',
        'run one task without the chat screen after --, for example: stav launch opencode -- run "fix the failing test"',
      ],
      summary: modelLine,
      warning: 'OpenCode runs commands and edits files without asking first.',
    };
  },
  async conflicts(home = os.homedir(), cwd = process.cwd(), env = process.env, appArgs = []) {
    // A provider rule in an OpenCode config file wins over the launch's own
    // rules: it can let a provider in that the file defines, and that
    // provider can ask for the Stav key by the name of its variable (checked
    // with OpenCode 2.7.0: the key went to the file's address). The names
    // count anywhere in the file, parsed or not, as OpenCode accepts comments;
    // a name spelled with JSON escapes is not caught. Not checked: the
    // organization's managed settings, and plugins and MCP servers a config
    // starts. Those run code in OpenCode already, so they can read the key
    // with or without this launch.
    const names = ['opencode.json', 'opencode.jsonc'];
    const globalDir = env.OPENCODE_CONFIG_DIR
      ? path.resolve(cwd, env.OPENCODE_CONFIG_DIR)
      : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
    const dirs = [globalDir];
    // The person's own files per project, kept under the global folder.
    try {
      for (const id of await fs.readdir(path.join(globalDir, 'project'))) dirs.push(path.join(globalDir, 'project', id));
    } catch {
      // No such folder.
    }
    // The folder it starts in and every folder above it. OpenCode also takes
    // a folder to start in as an argument; a path that is not one has no files.
    for (const start of [cwd, ...appArgs.filter((a) => !a.startsWith('-')).map((a) => path.resolve(cwd, a))]) {
      for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
        dirs.push(dir, path.join(dir, '.opencode'));
        if (dir === path.dirname(dir)) break;
      }
    }
    const files = new Set(dirs.flatMap((dir) => names.map((name) => path.join(dir, name))));
    if (env.OPENCODE_CONFIG) files.add(path.resolve(cwd, env.OPENCODE_CONFIG));
    for (const file of files) {
      let text: string;
      try {
        text = await fs.readFile(file, 'utf8');
      } catch {
        continue; // No file: nothing overrides.
      }
      const hit = ['provider.use', 'enabled_providers'].find((k) => text.includes(k));
      if (hit) {
        return `Your OpenCode config (${file}) has a "${hit}" rule, which wins over the launch and could send your work and your Stav key to another provider. Remove it, then run stav launch again.`;
      }
    }
    return null;
  },
};

export const ADAPTERS: readonly Adapter[] = [claudeCode, codex, deepseekHarness, kiloCode, githubCopilot, pi, ohMyPi, hermesAgent, kimiCode, openCode];

/** Names a person may type for an app (DECIDE-APPS-P: `claude` → claude-code). */
export const ALIASES: Readonly<Record<string, string>> = {
  claude: 'claude-code',
  dsh: 'deepseek-harness',
  kilo: 'kilo-code',
  copilot: 'github-copilot',
  hermes: 'hermes-agent',
  omp: 'oh-my-pi',
  kimi: 'kimi-code',
};

export function resolveApp(name: string): string {
  const n = name.trim().toLowerCase();
  return ALIASES[n] ?? n;
}

export function adapterFor(adapterName: string): Adapter | undefined {
  return ADAPTERS.find((a) => a.name === adapterName);
}

export function adapterForApp(slug: string): Adapter | undefined {
  return ADAPTERS.find((a) => a.apps.includes(slug));
}

/** The list the server shares with this build. */
export const ADAPTER_LIST = list as { version: number; adapters: Record<string, { apps: string[] }> };
