/**
 * The launch adapters compiled into this CLI (C-6, DECIDE-APPS-M).
 *
 * A catalogue row's recipe only picks one of these by name and may give a
 * default model. Everything that runs on the person's machine — the program,
 * its environment and its arguments — is here, reviewed and released with
 * the CLI. No adapter writes a file: Claude Code and Codex take everything
 * from the environment and the command line, and DeepSeek Harness reads a
 * fixed overlay file shipped with the CLI (deepseek-harness.patch.yml) whose
 * values all come from the environment. The key goes only into the child's
 * environment, never into its arguments or a file (R-20).
 *
 * adapters.json is byte-identical to the Stav API's
 * app/services/launch_recipes/adapters.json (the admin endpoint checks
 * recipes against it; a lockstep test pins the copy).
 */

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
}

export interface LaunchPlan {
  program: string;
  args: string[];
  /** Variables to set in the child's environment. */
  env: Record<string, string>;
  /** Variables to remove from the child's environment. */
  unset: string[];
  /** Lines to show before asking (never the key). */
  describe: string[];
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
  plan(ctx: LaunchContext): LaunchPlan;
  /** Settings on this machine that would override the launch, as a message. */
  conflicts?(home?: string, cwd?: string): Promise<string | null>;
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
  return model !== null && model !== 'auto' && !model.startsWith('@') && !claudeKnows(model);
}

/** A model id as the gateway takes it; mirrors launch_recipes.MODEL_RE. */
export const MODEL_RE = /^[a-z0-9@][a-z0-9._/@:-]{0,127}$/;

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
    }
    // A window from the person's own shell (another gateway, another model)
    // must never reach a Stav launch: with none from Stav, whatever the
    // model, Claude Code uses its own figure.
    const unsetWindow = !env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ? ['CLAUDE_CODE_MAX_CONTEXT_TOKENS'] : [];
    // The preview runs before the key exists, so the window is not known
    // yet (contextWindow undefined): it is named, not given.
    const describeWindow = env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
      ? [`CLAUDE_CODE_MAX_CONTEXT_TOKENS=${env.CLAUDE_CODE_MAX_CONTEXT_TOKENS} (the model's context window in your workspace)`]
      : contextWindow === undefined && claudeNeedsWindow(model)
        ? ["CLAUDE_CODE_MAX_CONTEXT_TOKENS=<the model's largest context window in your workspace, read from Stav; a long chat then sends more tokens per turn before it is compacted>"]
        : [];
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
        model ? `model ${model}` : "Claude Code's own default model",
        ...describeWindow,
      ],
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
    return {
      program: 'codex',
      args,
      env: { STAV_API_KEY: key },
      unset: [],
      describe: [
        `a "stav" model provider at ${base}, for this run only (your ~/.codex/config.toml is not changed)`,
        'STAV_API_KEY=<the key, in the environment only>',
        model ? `model ${model}` : "Codex's own default model",
      ],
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
  return model !== null && model !== 'auto' && !model.startsWith('@');
}

const deepseekHarness: Adapter = {
  name: 'deepseek-harness',
  apps: ['deepseek-harness'],
  displayName: 'DeepSeek Harness',
  program: 'dsh',
  scopes: ['inference:chat'],
  wantsContextWindow: namedModel,
  plan({ gatewayUrl, key, model, contextWindow }) {
    // dsh reads model providers only from patch files. --patch adds the
    // shipped overlay for this run; its values come from the STAV_DSH_*
    // variables, a set no other tool uses, so a key dsh has stored or a
    // ~/.dsh/.env cannot stand in for the Stav one. Only the one-shot
    // headless profile was tested, so that is the one started. With no model,
    // "auto" (the workspace's default Router): dsh's own default is
    // DeepSeek's cloud, which must never get the run.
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
    return {
      program: 'dsh',
      args: ['--profile', 'headless', '--patch', DSH_PATCH_FILE],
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
        `the one-shot command dsh --profile headless, with a "stav-cli" model provider at ${base} for this run only (your ~/.dsh is not changed)`,
        'STAV_DSH_API_KEY=<the key, in the environment only>',
        model ? `model ${model}` : 'model auto (your workspace\'s default Router)',
        describeWindow,
        `at most ${DSH_MAX_TOKENS} output tokens per call`,
        'DSH_TELEMETRY_MODE=DISABLED (no feedback uploads to DeepSeek)',
        "note: dsh runs the commands the model writes without asking; DeepSeek's own SAFETY.md says to run it in a container or VM",
        'give the task after --, for example: stav launch deepseek-harness -- "run the tests"',
      ],
    };
  },
};

export const ADAPTERS: readonly Adapter[] = [claudeCode, codex, deepseekHarness];

/** Names a person may type for an app (DECIDE-APPS-P: `claude` → claude-code). */
export const ALIASES: Readonly<Record<string, string>> = { claude: 'claude-code', dsh: 'deepseek-harness' };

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
