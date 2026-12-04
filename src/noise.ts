/**
 * The two Noise handshakes of WATCH.md § 2 (revision 34) on node:crypto:
 * Noise_XXpsk0_25519_AESGCM_SHA256 and Noise_KK_25519_AESGCM_SHA256.
 *
 * Both roles are here: the CLI is always the initiator, the tests answer as
 * the connector. Every handshake message has an empty payload.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, randomBytes, type KeyObject } from 'node:crypto';

const DH_LEN = 32;
const TAG_LEN = 16;
export const MAX_MESSAGE = 65_535;

const EMPTY = Buffer.alloc(0);
// The DER heads in front of a raw X25519 private and public key.
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');

export class NoiseError extends Error {}

export interface KeyPair {
  private: Buffer;
  public: Buffer;
}

function privateKey(raw: Buffer): KeyObject {
  return createPrivateKey({ key: Buffer.concat([PKCS8, raw]), format: 'der', type: 'pkcs8' });
}

export function keyPair(raw: Buffer = randomBytes(DH_LEN)): KeyPair {
  if (raw.length !== DH_LEN) throw new NoiseError('wrong key length');
  return { private: raw, public: createPublicKey(privateKey(raw)).export({ format: 'der', type: 'spki' }).subarray(SPKI.length) };
}

/** X25519. A public key that gives the all-zero result is refused. */
export function dh(priv: Buffer, pub: Buffer): Buffer {
  let out: Buffer;
  try {
    out = diffieHellman({
      privateKey: privateKey(priv),
      publicKey: createPublicKey({ key: Buffer.concat([SPKI, pub]), format: 'der', type: 'spki' }),
    });
  } catch {
    throw new NoiseError('bad public key');
  }
  if (out.length !== DH_LEN || out.every((b) => b === 0)) throw new NoiseError('bad public key');
  return out;
}

const sha256 = (...parts: Buffer[]) => createHash('sha256').update(Buffer.concat(parts)).digest();
const hmac = (key: Buffer, ...parts: Buffer[]) => createHmac('sha256', key).update(Buffer.concat(parts)).digest();

function hkdf(ck: Buffer, input: Buffer, n: 2 | 3): Buffer[] {
  const temp = hmac(ck, input);
  const out: Buffer[] = [];
  let last = EMPTY;
  for (let i = 1; i <= n; i++) {
    last = hmac(temp, last, Buffer.from([i]));
    out.push(last);
  }
  return out;
}

/** One key and its counter. */
export class CipherState {
  private n = 0;
  constructor(private readonly key: Buffer) {}

  private nonce(): Buffer {
    const b = Buffer.alloc(12);
    b.writeBigUInt64BE(BigInt(this.n), 4);
    return b;
  }

  encrypt(plain: Buffer, ad: Buffer = EMPTY): Buffer {
    if (plain.length + TAG_LEN > MAX_MESSAGE) throw new NoiseError('message too long');
    const c = createCipheriv('aes-256-gcm', this.key, this.nonce(), { authTagLength: TAG_LEN });
    c.setAAD(ad);
    const out = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
    this.n++;
    return out;
  }

  decrypt(message: Buffer, ad: Buffer = EMPTY): Buffer {
    if (message.length < TAG_LEN || message.length > MAX_MESSAGE) throw new NoiseError('wrong message length');
    const d = createDecipheriv('aes-256-gcm', this.key, this.nonce(), { authTagLength: TAG_LEN });
    d.setAAD(ad);
    d.setAuthTag(message.subarray(message.length - TAG_LEN));
    try {
      const out = Buffer.concat([d.update(message.subarray(0, message.length - TAG_LEN)), d.final()]);
      this.n++;
      return out;
    } catch {
      throw new NoiseError('message does not decrypt');
    }
  }
}

type Token = 'psk' | 'e' | 's' | 'ee' | 'es' | 'se' | 'ss';

const PATTERNS: Record<'pair' | 'watch', { name: string; known: boolean; messages: Token[][] }> = {
  pair: { name: 'Noise_XXpsk0_25519_AESGCM_SHA256', known: false, messages: [['psk', 'e'], ['e', 'ee', 's', 'es'], ['s', 'se']] },
  watch: { name: 'Noise_KK_25519_AESGCM_SHA256', known: true, messages: [['e', 'es', 'ss'], ['e', 'ee', 'se']] },
};

export interface HandshakeOptions {
  kind: 'pair' | 'watch';
  initiator: boolean;
  prologue: Buffer;
  static: KeyPair;
  /** `watch`: the other side's static key, from the pairing. */
  remoteStatic?: Buffer;
  /** `pair`: the key made from the pairing code. */
  psk?: Buffer;
  /** Tests only: the vectors have fixed ephemeral keys. */
  ephemeral?: KeyPair;
}

export class Handshake {
  private ck: Buffer;
  private h: Buffer;
  private cipher: CipherState | null = null;
  private step = 0;
  private readonly e: KeyPair;
  private re: Buffer | null = null;
  private rs: Buffer | null;

  constructor(private readonly o: HandshakeOptions) {
    const p = PATTERNS[o.kind];
    this.e = o.ephemeral ?? keyPair();
    this.rs = o.remoteStatic ?? null;
    if (p.known !== (this.rs !== null) || (o.kind === 'pair') !== (o.psk?.length === 32)) throw new NoiseError('wrong keys for this handshake');
    // A name of at most 32 bytes is padded with zeros, a longer one is hashed.
    const name = Buffer.from(p.name);
    this.h = name.length <= 32 ? Buffer.concat([name, Buffer.alloc(32 - name.length)]) : sha256(name);
    this.ck = this.h;
    this.mixHash(o.prologue);
    if (p.known) {
      this.mixHash(o.initiator ? o.static.public : this.rs!);
      this.mixHash(o.initiator ? this.rs! : o.static.public);
    }
  }

  get done(): boolean {
    return this.step === PATTERNS[this.o.kind].messages.length;
  }

  /** The handshake hash, after the last message. */
  get hash(): Buffer {
    if (!this.done) throw new NoiseError('the handshake is not finished');
    return this.h;
  }

  get remoteStatic(): Buffer {
    if (!this.done || !this.rs) throw new NoiseError('the handshake is not finished');
    return this.rs;
  }

  private mixHash(data: Buffer) {
    this.h = sha256(this.h, data);
  }

  private mixKey(input: Buffer) {
    const [ck, k] = hkdf(this.ck, input, 2);
    this.ck = ck;
    this.cipher = new CipherState(k);
  }

  private mixPsk() {
    const [ck, h, k] = hkdf(this.ck, this.o.psk!, 3);
    this.ck = ck;
    this.mixHash(h);
    this.cipher = new CipherState(k);
  }

  private seal(plain: Buffer): Buffer {
    const out = this.cipher ? this.cipher.encrypt(plain, this.h) : plain;
    this.mixHash(out);
    return out;
  }

  private unseal(data: Buffer): Buffer {
    const out = this.cipher ? this.cipher.decrypt(data, this.h) : data;
    this.mixHash(data);
    return out;
  }

  /** The DH of a two-letter token: the first letter is the initiator's key. */
  private mixDh(token: Token) {
    const [mine, theirs] = this.o.initiator ? [token[0], token[1]] : [token[1], token[0]];
    this.mixKey(dh((mine === 'e' ? this.e : this.o.static).private, (theirs === 'e' ? this.re : this.rs)!));
  }

  private tokens(writing: boolean): Token[] {
    if (this.done || (this.step % 2 === 0) !== (writing === this.o.initiator)) throw new NoiseError('not this side\'s turn');
    return PATTERNS[this.o.kind].messages[this.step];
  }

  write(): Buffer {
    const out: Buffer[] = [];
    for (const t of this.tokens(true)) {
      if (t === 'psk') this.mixPsk();
      else if (t === 'e') {
        out.push(this.e.public);
        this.mixHash(this.e.public);
        if (this.o.psk) this.mixKey(this.e.public);
      } else if (t === 's') out.push(this.seal(this.o.static.public));
      else this.mixDh(t);
    }
    out.push(this.seal(EMPTY));
    this.step++;
    return Buffer.concat(out);
  }

  /** A message that fails leaves the handshake useless: drop it. */
  read(message: Buffer): void {
    let rest = message;
    const take = (n: number) => {
      if (rest.length < n) throw new NoiseError('message too short');
      const part = rest.subarray(0, n);
      rest = rest.subarray(n);
      return part;
    };
    for (const t of this.tokens(false)) {
      if (t === 'psk') this.mixPsk();
      else if (t === 'e') {
        this.re = Buffer.from(take(DH_LEN));
        this.mixHash(this.re);
        if (this.o.psk) this.mixKey(this.re);
      } else if (t === 's') this.rs = this.unseal(take(DH_LEN + TAG_LEN));
      else this.mixDh(t);
    }
    if (rest.length !== TAG_LEN) throw new NoiseError('wrong message length');
    this.unseal(rest);
    this.step++;
  }

  /** The two keys after the handshake, for this side. */
  split(): { send: CipherState; receive: CipherState } {
    if (!this.done) throw new NoiseError('the handshake is not finished');
    const [first, second] = hkdf(this.ck, EMPTY, 2).map((k) => new CipherState(k));
    return this.o.initiator ? { send: first, receive: second } : { send: second, receive: first };
  }
}
