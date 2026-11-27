/**
 * Which workspace (R-21): a person in more than one picks one, and the CLI
 * never picks for them. Every /api call then sends X-Team-Id, because with
 * no header Stav silently uses the oldest membership.
 */

import { StavError } from './errors.js';
import type { Prompter } from './prompt.js';
import { terminalText } from './terminal-text.js';

export interface Workspace {
  id: string;
  name: string;
  slug?: string | null;
  role: string;
}

/**
 * The chosen workspace: the one named (by id or slug), else the stored
 * choice if still a membership, else the only one, else ask. Without a
 * terminal and with more than one, it refuses and says how to choose.
 */
export async function chooseWorkspace(
  all: Workspace[], named: string | undefined, stored: string | undefined, prompter: Prompter,
): Promise<Workspace> {
  if (all.length === 0) {
    throw new StavError(
      'You are not in a Stav workspace yet. Create one at https://stav.ai/app, then run this again.',
      'no_workspace',
    );
  }
  if (named) {
    const hit = all.find((w) => w.id === named || (w.slug && w.slug === named));
    if (!hit) throw new StavError(`You are not a member of a workspace "${named}". Run stav workspace to see yours.`, 'unknown_workspace');
    return hit;
  }
  const kept = stored ? all.find((w) => w.id === stored) : undefined;
  if (kept) return kept;
  if (all.length === 1) return all[0];
  if (!prompter.interactive) {
    throw new StavError(
      `You are in ${all.length} workspaces. Choose one with --workspace <slug> or stav workspace <slug>.`,
      'workspace_required',
    );
  }
  all.forEach((w, i) => process.stderr.write(`${terminalText(`  ${i + 1}. ${w.name}${w.slug ? ` (${w.slug})` : ''}, ${w.role.toLowerCase()}`)}\n`));
  for (;;) {
    const answer = await prompter.ask(`Which workspace? 1-${all.length}: `);
    const n = Number.parseInt(answer, 10);
    if (n >= 1 && n <= all.length && String(n) === answer) return all[n - 1];
  }
}
