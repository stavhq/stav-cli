/**
 * Text safe to write to a terminal.
 *
 * Much of what the CLI prints comes from the Stav API: error messages, key
 * names, workspace names, emails. An escape sequence in any of them would be
 * run by the terminal: it could hide or rewrite lines of the plan shown
 * before "Go ahead?", set the window title or write the clipboard. So every
 * line passes through here on its way out.
 *
 * Kept: line feed and tab (the CLI's own help and lists use them).
 * Replaced with a space: every other C0 and C1 control character (ESC, CR,
 * BEL, NEL, CSI …), DEL, the Unicode line and paragraph separators, and the
 * bidirectional marks, overrides and isolates, which can reorder what the
 * reader sees.
 */
const UNSAFE_SET = '\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069';
const UNSAFE = new RegExp(`[${UNSAFE_SET}]`, 'g');

/**
 * One character of the set above (line feed and tab are not in it). Not
 * global, so `test()` keeps no state between calls. The screen view's cell
 * rule and output check use it, so there is one copy of the set.
 */
export const UNSAFE_CHAR = new RegExp(`[${UNSAFE_SET}]`);

export function terminalText(text: string): string {
  return text.replace(UNSAFE, ' ');
}
