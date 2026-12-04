/**
 * Where the CLI keeps the sign-in and the app keys (DECIDE-APPS-K): the
 * operating system's keychain, with a file only the user can read as the
 * fallback (a Linux server with no secret service). Never in a project
 * folder (R-20).
 *
 * Secrets are stored one entry each. Settings that are not secret (the
 * chosen workspace) live in config.json beside the fallback file.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface Store {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  /** Where secrets go, for `stav whoami`. */
  readonly kind: 'keychain' | 'file' | 'memory';
}

export const SERVICE = 'stav-cli';

export function configDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.STAV_CONFIG_DIR) return env.STAV_CONFIG_DIR;
  if (platform === 'win32' && env.APPDATA) return path.join(env.APPDATA, 'stav');
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'stav');
}

/** A JSON file of name → value, mode 0600, in a 0700 directory. */
export class FileStore implements Store {
  readonly kind = 'file' as const;
  constructor(readonly file: string) {}

  async readAll(): Promise<Record<string, string>> {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  /** The file is there but cannot be read: every name in it would look missing. */
  async damaged(): Promise<boolean> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.file, 'utf8'));
      return !parsed || typeof parsed !== 'object';
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  private async write(data: Record<string, string>): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file);
    await fs.chmod(this.file, 0o600).catch(() => undefined);
  }

  async get(name: string): Promise<string | null> {
    return (await this.readAll())[name] ?? null;
  }

  async set(name: string, value: string): Promise<void> {
    const data = await this.readAll();
    data[name] = value;
    await this.write(data);
  }

  async delete(name: string): Promise<void> {
    const data = await this.readAll();
    if (name in data) {
      delete data[name];
      await this.write(data);
    }
  }
}

/** The OS keychain through @napi-rs/keyring (an optional dependency). */
export class KeychainStore implements Store {
  readonly kind = 'keychain' as const;
  constructor(private readonly mod: typeof import('@napi-rs/keyring')) {}

  async get(name: string): Promise<string | null> {
    return new this.mod.Entry(SERVICE, name).getPassword() ?? null;
  }

  async set(name: string, value: string): Promise<void> {
    new this.mod.Entry(SERVICE, name).setPassword(value);
  }

  async delete(name: string): Promise<void> {
    await new this.mod.Entry(SERVICE, name).deletePassword();
  }
}

export class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  readonly data = new Map<string, string>();
  async get(name: string) {
    return this.data.get(name) ?? null;
  }
  async set(name: string, value: string) {
    this.data.set(name, value);
  }
  async delete(name: string) {
    this.data.delete(name);
  }
}

/**
 * The keychain when it loads and answers, else the file. STAV_STORE=file
 * forces the file (CI, containers).
 */
export async function openStore(env: NodeJS.ProcessEnv = process.env): Promise<Store> {
  const file = new FileStore(path.join(configDir(env), 'credentials.json'));
  if (env.STAV_STORE === 'file') return file;
  try {
    const mod = await import('@napi-rs/keyring');
    const store = new KeychainStore(mod);
    await store.get('probe');
    return store;
  } catch {
    return file;
  }
}

/** The app keys saved on this machine, one entry each, and an index of their names. */
const KEY_INDEX = 'keys';

export function appKeyName(team: string, slug: string, person: string): string {
  return `key:${team}:${slug}:${person.toLowerCase()}`;
}

async function keyIndex(store: Store): Promise<string[]> {
  try {
    const raw = await store.get(KEY_INDEX);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function saveAppKey(store: Store, name: string, value: string): Promise<void> {
  await store.set(name, value);
  const names = await keyIndex(store);
  if (!names.includes(name)) await store.set(KEY_INDEX, JSON.stringify([...names, name]));
}

/** Remove every saved app key (all workspaces, all people on this account). */
export async function forgetAppKeys(store: Store): Promise<number> {
  const names = await keyIndex(store);
  for (const n of names) await store.delete(n);
  await store.delete(KEY_INDEX);
  return names.length;
}

/** Settings that are not secret. */
export async function readSettings(env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  return new FileStore(path.join(configDir(env), 'config.json')).readAll();
}

export async function writeSetting(name: string, value: string | null, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const s = new FileStore(path.join(configDir(env), 'config.json'));
  if (value === null) await s.delete(name);
  else await s.set(name, value);
}
