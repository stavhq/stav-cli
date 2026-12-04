/** The small parts of WATCH.md that the CLI, the connector and the page must all make the same way. */

import { createHash, hkdfSync } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 26;
const FINGERPRINT_LENGTH = 10;

/** What a person typed, in the alphabet of § 3: case, spaces and dashes do not matter. */
function readTyped(typed: string, length: number): string | null {
  const text = typed.replace(/[\s-]/g, '').replace(/[a-z]/g, (c) => c.toUpperCase()).replace(/[IL]/g, '1').replace(/O/g, '0');
  return text.length === length && [...text].every((c) => ALPHABET.includes(c)) ? text : null;
}

/** The pairing code, or null when it is not one. */
export const readCode = (typed: string) => readTyped(typed, CODE_LENGTH);

/** A typed passkey fingerprint, or null when it is not one. */
export const readFingerprint = (typed: string) => readTyped(typed, FINGERPRINT_LENGTH);

export function pskOf(code: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(code), Buffer.alloc(0), 'stav-agent-watch-v1 pair', 32));
}

export interface Names {
  agent_id: string;
  team_id: string;
  user_id: string;
  /** Empty for `pair`. */
  device_id: string;
}

export function prologue(kind: 'pair' | 'watch', n: Names): Buffer {
  return Buffer.concat(
    ['stav-agent-watch', '1', kind, n.agent_id, n.team_id, n.user_id, n.device_id].flatMap((s) => {
      const bytes = Buffer.from(s);
      const length = Buffer.alloc(2);
      length.writeUInt16BE(bytes.length);
      return [length, bytes];
    }),
  );
}

/** The bytes the passkey signs. `number` is for `watch` only. */
export function challenge(mode: 'pair' | 'watch', h: Buffer, number = ''): Buffer {
  return createHash('sha256').update(`stav-agent-passkey-${mode}-v1\0`).update(h).update(mode === 'watch' ? number : '').digest();
}

/** The first 10 characters of the SHA-256 of the passkey's public key (SPKI DER). */
export function fingerprint(spki: Buffer): string {
  const bits = [...createHash('sha256').update(spki).digest()].map((b) => b.toString(2).padStart(8, '0')).join('');
  return Array.from({ length: FINGERPRINT_LENGTH }, (_, i) => ALPHABET[parseInt(bits.slice(i * 5, i * 5 + 5), 2)]).join('');
}

/** The bytes, or null when the text is not in the one canonical form. */
export function decode(text: unknown, encoding: 'base64' | 'base64url', length?: number): Buffer | null {
  if (typeof text !== 'string' || text === '') return null;
  const bytes = Buffer.from(text, encoding);
  return bytes.toString(encoding) === text && (length === undefined || bytes.length === length) ? bytes : null;
}
