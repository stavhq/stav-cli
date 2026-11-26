/** PKCE (RFC 7636) and the state value, from node:crypto only. */

import { createHash, randomBytes } from 'node:crypto';

const b64url = (buf: Buffer) => buf.toString('base64url');

export function newVerifier(): string {
  return b64url(randomBytes(32));
}

export function challengeOf(verifier: string): string {
  return b64url(createHash('sha256').update(verifier).digest());
}

export function newState(): string {
  return b64url(randomBytes(16));
}
