/**
 * The agents this computer is paired with, where the sign-in is kept. One
 * entry for each API host and agent, small enough for a keychain, and an
 * index of the agent ids: `stav agent forget <name>` must work also when Stav
 * lists no agents.
 *
 * An entry that cannot be read is an error, never "not paired": pairing again
 * would leave the old computer on both lists.
 */

import type { Config } from '../config.js';
import { StavError } from '../errors.js';
import { FileStore, type Store } from '../store/index.js';
import { decode } from './wire.js';

export interface Pairing {
  v: 1;
  agent_id: string;
  team_id: string;
  user_id: string;
  /** Stav's id of this computer. Missing until Stav was told (WATCH.md § 3). */
  device_id?: string;
  slug: string;
  name: string;
  /** What this computer is called on both lists. */
  computer: string;
  private_key: string;
  connector_key: string;
  passkey_id: string;
  can_answer: boolean;
}

function parse(raw: string, agentId: string): Pairing | null {
  let p: Partial<Pairing> | null = null;
  try {
    p = JSON.parse(raw) as Partial<Pairing> | null;
  } catch {
    return null;
  }
  const text = (v: unknown) => typeof v === 'string' && v !== '';
  const ok = p && p.v === 1 && p.agent_id === agentId && [p.team_id, p.user_id, p.slug, p.name, p.computer].every(text)
    && (p.device_id === undefined || text(p.device_id)) && typeof p.can_answer === 'boolean'
    && decode(p.private_key, 'base64', 32) && decode(p.connector_key, 'base64', 32) && decode(p.passkey_id, 'base64url');
  return ok ? (p as Pairing) : null;
}

export class Pairings {
  private readonly prefix: string;

  constructor(private readonly store: Store, cfg: Config) {
    this.prefix = `agent:${new URL(cfg.apiUrl).host}`;
  }

  /** A damaged file would make every pairing look missing. */
  async check(): Promise<void> {
    if (this.store instanceof FileStore && (await this.store.damaged())) {
      throw new StavError(`${this.store.file} cannot be read, and the paired computers are in it. Repair it, or move it away and pair again.`, 'store_damaged');
    }
  }

  private async ids(): Promise<string[]> {
    const raw = await this.store.get(this.prefix);
    if (raw === null) return [];
    try {
      const list: unknown = JSON.parse(raw);
      if (Array.isArray(list) && list.every((x) => typeof x === 'string')) return list as string[];
    } catch {
      // Said below.
    }
    throw new StavError('The list of paired agents stored on this computer cannot be read. Run stav agent forget with the id of the agent.', 'pairing_damaged');
  }

  /** A list that cannot be read starts again: each pairing is still found by its agent's id. */
  private async writeIds(change: (ids: string[]) => string[]): Promise<void> {
    await this.store.set(this.prefix, JSON.stringify(change(await this.ids().catch(() => []))));
  }

  /** The pairing with one agent, null when there is none. */
  async get(agentId: string): Promise<Pairing | null> {
    const raw = await this.store.get(`${this.prefix}:${agentId}`);
    const p = raw === null ? null : parse(raw, agentId);
    if (p || (raw === null && !(await this.ids()).includes(agentId))) return p;
    throw new StavError(
      `The pairing with agent ${agentId} stored on this computer cannot be read. Run stav agent forget ${agentId}, then pair again.`,
      'pairing_damaged',
    );
  }

  async save(p: Pairing): Promise<void> {
    await this.store.set(`${this.prefix}:${p.agent_id}`, JSON.stringify(p));
    await this.writeIds((ids) => [...ids.filter((id) => id !== p.agent_id), p.agent_id]);
  }

  async remove(agentId: string): Promise<void> {
    await this.store.delete(`${this.prefix}:${agentId}`);
    await this.writeIds((ids) => ids.filter((id) => id !== agentId));
  }

  /** The ids of every paired agent, with the pairing, or null when it cannot be read. */
  async all(): Promise<{ id: string; pairing: Pairing | null }[]> {
    const out = [];
    for (const id of await this.ids()) {
      const raw = await this.store.get(`${this.prefix}:${id}`);
      out.push({ id, pairing: raw === null ? null : parse(raw, id) });
    }
    return out;
  }
}
