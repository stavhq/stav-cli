/**
 * The launch adapters compiled into this CLI (C-6, DECIDE-APPS-M).
 *
 * A catalogue row's recipe only picks one of these by name and may give a
 * default model. Everything that runs on the person's machine — the program,
 * its environment and its arguments — is here, reviewed and released with
 * the CLI. No adapter writes a file (both apps take everything from the
 * environment and the command line), and the key goes only into the child's
 * environment, never into its arguments or a file (R-20).
 *
 * adapters.json is byte-identical to the Stav API's
 * app/services/launch_recipes/adapters.json (the admin endpoint checks
 * recipes against it; a lockstep test pins the copy).
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import list from './adapters.json' with { type: 'json' };

export interface LaunchContext {
  /** The gateway origin, no /v1 (https://api.stav.ai). */
  gatewayUrl: string;
  key: string;
  /** A model id already checked against MODEL_RE, or null for the app's own default. */
  model: string | null;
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
  plan(ctx: LaunchContext): LaunchPlan;
  /** Settings on this machine that would override the launch, as a message. */
  conflicts?(home?: string, cwd?: string): Promise<string | null>;
}

/** A model id as the gateway takes it; mirrors launch_recipes.MODEL_RE. */
export const MODEL_RE = /^[a-z0-9@][a-z0-9._/@:-]{0,127}$/;

const claudeCode: Adapter = {
  name: 'claude-code',
  apps: ['claude-code'],
  displayName: 'Claude Code',
  program: 'claude',
  scopes: ['inference:messages'],
  plan({ gatewayUrl, key, model }) {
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
    }
    return {
      program: 'claude',
      args: [],
      env,
      // Settings that would send Claude Code to another provider for this run.
      unset: [
        'ANTHROPIC_API_KEY',
        'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
        'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_FOUNDRY_BASE_URL',
      ],
      describe: [
        `ANTHROPIC_BASE_URL=${gatewayUrl}`,
        'ANTHROPIC_AUTH_TOKEN=<the key, in the environment only>',
        model ? `model ${model}` : "Claude Code's own default model",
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

export const ADAPTERS: readonly Adapter[] = [claudeCode, codex];

/** Names a person may type for an app (DECIDE-APPS-P: `claude` → claude-code). */
export const ALIASES: Readonly<Record<string, string>> = { claude: 'claude-code' };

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
