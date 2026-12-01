/** The Stav calls the CLI makes, typed. */

import { MODEL_RE, type ChatModel } from './adapters/index.js';
import type { Config } from './config.js';
import { StavError } from './errors.js';
import { request, type Fetch } from './http.js';
import type { Workspace } from './workspace.js';

export interface Me {
  email: string;
  first_name?: string | null;
  last_name?: string | null;
  team_id?: string | null;
  team_name?: string | null;
  team_role?: string | null;
}

export interface PublicApp {
  slug: string;
  name: string;
  cli_available: boolean;
  launch_recipe: { v: number; adapter: string; min_cli: string; default_model?: string } | null;
}

export interface KeyCheck {
  valid: boolean;
  team_id?: string;
  team_name?: string;
  api_key_id?: string;
  api_key_name?: string;
  scopes?: string[] | null;
}

export interface NewKey {
  id: string;
  full_key: string;
  name: string;
  scopes?: string[] | null;
}

/**
 * The window is a nicety: each read gives up after this. The second read runs
 * only when no endpoint states a window, so a slow gateway delays the start by
 * at most twice this (10 s).
 */
const WINDOW_TIMEOUT_MS = 5_000;

export class Stav {
  /** Where a note for the person goes (the launch sets it). */
  onNote?: (line: string) => void;

  constructor(readonly cfg: Config, readonly fetchFn: Fetch) {}

  workspaces(token: string) {
    return request<Workspace[]>(this.fetchFn, `${this.cfg.apiUrl}/api/settings/me/teams`, { token }).then((w) => w ?? []);
  }

  async me(token: string, teamId?: string): Promise<Me> {
    const me = await request<Me>(this.fetchFn, `${this.cfg.apiUrl}/api/auth/me`, { token, teamId });
    if (!me) throw new StavError('Stav did not answer who you are.', 'empty');
    return me;
  }

  async walletBalance(token: string, teamId: string): Promise<number | null> {
    const w = await request<{ balance?: number }>(this.fetchFn, `${this.cfg.apiUrl}/api/billing/wallet`, { token, teamId, nullOn: [403, 404] });
    return w && typeof w.balance === 'number' ? w.balance : null;
  }

  /** Null while the catalogue is off or the app is unknown (404). */
  app(slug: string): Promise<PublicApp | null> {
    return request<PublicApp>(this.fetchFn, `${this.cfg.gatewayUrl}/v1/public/apps/${encodeURIComponent(slug)}`, { nullOn: [404] });
  }

  /**
   * The model's context window for the key's workspace: the LARGEST window
   * any endpoint the workspace may use states, from the gateway's endpoint
   * list (Roland 2026-11-27: the largest, not the smallest, so Claude Code
   * is not held to one small endpoint). When no endpoint states one, the
   * model's own figure (``context_length`` on the model answer). Null when
   * the gateway knows neither or does not list the model.
   */
  async modelContext(key: string, model: string): Promise<number | null> {
    const path = model.split('/').map(encodeURIComponent).join('/');
    const ok = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0;
    const list = await request<{ data?: { endpoints?: { context_length?: unknown }[] } }>(
      this.fetchFn, `${this.cfg.gatewayUrl}/v1/models/${path}/endpoints`, { token: key, nullOn: [401, 403, 404], timeoutMs: WINDOW_TIMEOUT_MS },
    );
    const known = (list?.data?.endpoints ?? []).map((e) => e.context_length).filter(ok);
    if (known.length) {
      const largest = Math.max(...known);
      const smallest = Math.min(...known);
      if (smallest < largest) this.onNote?.(`${model} is served at ${largest} tokens of context, but at ${smallest} on one endpoint your workspace may use; a very long chat that lands there is refused.`);
      return largest;
    }
    const m = await request<{ context_length?: unknown }>(this.fetchFn, `${this.cfg.gatewayUrl}/v1/models/${path}`, { token: key, nullOn: [401, 403, 404], timeoutMs: WINDOW_TIMEOUT_MS });
    return ok(m?.context_length) ? m.context_length : null;
  }

  /**
   * Every chat model the key's workspace may use, with ``auto`` and the
   * workspace's Routers, from the gateway's model list (the key's own
   * policy). Order: ``auto``, then the Routers, then the models in the
   * gateway's order. ``contextWindow`` is the list's ``context_length``:
   * the smallest window any serving endpoint states, so it holds wherever
   * a call lands; null for ``auto``, a Router, or a model with none stated.
   * Null when the gateway refuses the key.
   */
  async chatModels(key: string): Promise<ChatModel[] | null> {
    const list = await request<{ data?: { id?: unknown; stav_surfaces?: unknown; context_length?: unknown }[] }>(
      this.fetchFn, `${this.cfg.gatewayUrl}/v1/models`, { token: key, nullOn: [401, 403, 404], timeoutMs: WINDOW_TIMEOUT_MS },
    );
    if (!list) return null;
    const out: ChatModel[] = [];
    const seen = new Set<string>();
    for (const m of list.data ?? []) {
      if (typeof m.id !== 'string' || !MODEL_RE.test(m.id) || seen.has(m.id)) continue;
      if (!Array.isArray(m.stav_surfaces) || !m.stav_surfaces.includes('chat')) continue;
      seen.add(m.id);
      const router = m.id === 'auto' || m.id.startsWith('@');
      const n = m.context_length;
      out.push({ id: m.id, contextWindow: !router && typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null });
    }
    const rank = (id: string) => (id === 'auto' ? 0 : id.startsWith('@') ? 1 : 2);
    // Array.prototype.sort is stable: the gateway's order holds inside each group.
    return out.sort((a, b) => rank(a.id) - rank(b.id));
  }

  /** Whether a key still works, and for which workspace. Null when it does not. */
  checkKey(key: string): Promise<KeyCheck | null> {
    return request<KeyCheck>(this.fetchFn, `${this.cfg.gatewayUrl}/v1/auth/validate`, { token: key, nullOn: [401, 403] });
  }

  async createTeamKey(token: string, teamId: string, body: { name: string; scopes: string[]; client_app: string }): Promise<NewKey> {
    const k = await request<NewKey>(this.fetchFn, `${this.cfg.apiUrl}/api/api-keys/`, {
      token, teamId, body: { ...body, environment: 'PRODUCTION' },
    });
    if (!k?.full_key) throw new StavError('Stav made no key.', 'empty');
    return k;
  }

  async createUserKey(token: string, teamId: string, body: { name: string; scopes: string[]; client_app: string }): Promise<NewKey> {
    const k = await request<NewKey>(this.fetchFn, `${this.cfg.apiUrl}/api/user-keys/`, {
      token, teamId, body: { ...body, environment: 'PRODUCTION' },
    });
    if (!k?.full_key) throw new StavError('Stav made no key.', 'empty');
    return k;
  }

  /** The OWNER and ADMIN emails, to name who can change a policy. */
  async admins(token: string, teamId: string): Promise<string[]> {
    try {
      const page = await request<{ items?: { email: string; role: string; status?: string }[] }>(
        this.fetchFn, `${this.cfg.apiUrl}/api/teams/current/members?limit=100`, { token, teamId, nullOn: [403, 404] },
      );
      return (page?.items ?? [])
        .filter((m) => (m.role === 'OWNER' || m.role === 'ADMIN') && (m.status ?? 'ACTIVE') === 'ACTIVE')
        .map((m) => m.email);
    } catch {
      return [];
    }
  }
}
