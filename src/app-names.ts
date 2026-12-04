/**
 * The names a person may type after `stav launch`, the `stav apps` list, and
 * the hint for a name that is nearly right.
 */

import { ADAPTERS, ALIASES } from './adapters/index.js';

/** The short name of an app ("claude" for claude-code), or null when it has none. */
export function shortName(slug: string): string | null {
  return Object.keys(ALIASES).find((a) => ALIASES[a] === slug) ?? null;
}

export interface AppRow {
  slug: string;
  displayName: string;
  ready: boolean;
}

/** The lines of `stav apps`: the name to type first, then the long name, which works too. */
export function appsTable(rows: readonly AppRow[]): string[] {
  const cells = [
    ['NAME', 'LONG NAME', 'APP', 'STATE'],
    ...rows.map((r) => {
      const short = shortName(r.slug);
      return [short ?? r.slug, short ? r.slug : '', r.displayName, r.ready ? 'ready' : 'not launchable yet'];
    }),
  ];
  const widths = [0, 1, 2].map((i) => Math.max(...cells.map((c) => c[i].length)));
  return cells.map((c) => c.map((x, i) => (i < 3 ? x.padEnd(widths[i]) : x)).join('  '));
}

/** Edits (add, remove, change or swap two letters) between two words. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const change = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + change);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/**
 * The name the person most likely meant, or null. Only ever shown as a
 * question: the CLI never starts an app on a guess. One edit for a short
 * word, two for a longer one, or the start of exactly one app's name.
 */
export function suggestApp(typed: string): string | null {
  const t = typed.trim().toLowerCase();
  // Two letters are one edit from too much; a very long word is not a typo.
  if (t.length < 3 || t.length > 40) return null;
  const names = [...Object.keys(ALIASES), ...ADAPTERS.flatMap((a) => a.apps)];
  const near = names
    .map((name) => ({ name, d: distance(t, name) }))
    .filter((x) => x.d <= (t.length < 6 ? 1 : 2))
    .sort((a, b) => a.d - b.d)[0];
  if (near) return near.name;
  const starts = names.filter((n) => n.startsWith(t));
  return starts.length === 1 ? starts[0] : null;
}
