/**
 * "A new version is available": asks the npm registry for the newest version
 * of this package, at most once a day, and says so before the command runs
 * (DECIDE-APPS-V).
 *
 * The request is a plain GET of a public address: no key, no sign-in, no
 * version and no machine details. It can never fail a command and holds one
 * up for at most a second, once a day. Nothing from the answer is printed
 * except a version number of the form x.y.z.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Fetch } from './http.js';
import { configDir, FileStore } from './store/index.js';
import { compareVersions } from './version-compare.js';
import { VERSION } from './version.js';

export const DIST_TAGS_URL = 'https://registry.npmjs.org/-/package/@stav-ai/cli/dist-tags';
const DAY_MS = 24 * 60 * 60 * 1000;
const WAIT_MS = 1000;
const RELEASE = /^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$/;

/** How to update this copy: npx keeps its own, which a global install does not change. */
export function updateCommand(self = fileURLToPath(import.meta.url)): string {
  return self.split(/[\\/]/).includes('_npx') ? 'npx @stav-ai/cli@latest' : 'npm install -g @stav-ai/cli@latest';
}

export interface UpdateDeps {
  fetchFn: Fetch;
  env: NodeJS.ProcessEnv;
  /** A person is reading: stderr is a terminal. */
  isTerminal: boolean;
  now?: () => number;
  version?: string;
  command?: string;
}

async function newest(fetchFn: Fetch): Promise<string | null> {
  try {
    const res = await fetchFn(DIST_TAGS_URL, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(WAIT_MS) });
    if (!res.ok) return null;
    const latest = ((await res.json()) as { latest?: unknown } | null)?.latest;
    return typeof latest === 'string' && RELEASE.test(latest) ? latest : null;
  } catch {
    return null; // Offline, a proxy, npm down: ask again tomorrow.
  }
}

/** The lines to show, or none. Never throws. */
export async function updateNotice(d: UpdateDeps): Promise<string[]> {
  if (!d.isTerminal || d.env.CI || d.env.STAV_NO_UPDATE_CHECK) return [];
  const now = (d.now ?? Date.now)();
  const version = d.version ?? VERSION;
  // A file of its own: config.json is read and written whole, and holds the chosen workspace.
  const cache = new FileStore(path.join(configDir(d.env), 'update-check.json'));
  const saved = await cache.readAll();
  let latest = typeof saved.latest === 'string' && RELEASE.test(saved.latest) ? saved.latest : null;
  const age = now - Number(saved.checked_at);
  // A missing or broken time, or one in the future, counts as never asked.
  if (!(age >= 0 && age < DAY_MS)) {
    latest = (await newest(d.fetchFn)) ?? latest;
    try {
      // Saved after a failure too, so being offline costs one wait a day.
      await cache.set('checked_at', String(now));
      if (latest) await cache.set('latest', latest);
    } catch {
      // A read-only home: the check then runs again next time.
    }
  }
  if (!latest || compareVersions(version, latest) >= 0) return [];
  return [
    `A new version of the Stav CLI is available: ${latest} (you have ${version}).`,
    `Update: ${d.command ?? updateCommand()}`,
    '',
  ];
}
