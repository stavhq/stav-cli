/** The Stav calls the CLI makes, typed. */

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

export class Stav {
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
