import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { dh, Handshake, keyPair, NoiseError } from '../noise.js';
import { challenge, decode, fingerprint, prologue, pskOf, readCode, readFingerprint, type Names } from './wire.js';

interface Vectors {
  codes: { typed: string; code: string; psk: string }[];
  handshakes: {
    kind: 'pair' | 'watch'; names: Names; code?: string; prologue: string; messages: string[]; hash: string;
    viewer_static: string; viewer_static_public: string; viewer_ephemeral: string;
    connector_static: string; connector_static_public: string; connector_ephemeral: string;
    transport: { from: 'viewer' | 'connector'; inner: string; message: string }[];
  }[];
  fingerprints: { public_key: string; fingerprint: string }[];
  passkeys: { name: string; mode: 'pair' | 'watch'; h: string; number?: string; challenge: string; ok: boolean }[];
}
const V = JSON.parse(readFileSync(new URL('../../testdata/watch.json', import.meta.url), 'utf8')) as Vectors;
const hex = (s: string) => Buffer.from(s, 'hex');

type Hs = Vectors['handshakes'][number];
function side(v: Hs, who: 'viewer' | 'connector'): Handshake {
  const viewer = who === 'viewer';
  return new Handshake({
    kind: v.kind,
    initiator: viewer,
    prologue: prologue(v.kind, v.names),
    static: keyPair(hex(viewer ? v.viewer_static : v.connector_static)),
    ephemeral: keyPair(hex(viewer ? v.viewer_ephemeral : v.connector_ephemeral)),
    remoteStatic: v.kind === 'watch' ? hex(viewer ? v.connector_static_public : v.viewer_static_public) : undefined,
    psk: v.code ? pskOf(v.code) : undefined,
  });
}

test('vectors: the pairing code as typed, and the key made from it', () => {
  assert.ok(V.codes.length > 5);
  for (const c of V.codes) {
    const code = readCode(c.typed);
    assert.equal(code ?? '', c.code, JSON.stringify(c.typed));
    if (code) assert.equal(pskOf(code).toString('hex'), c.psk);
  }
});

test('vectors: both handshakes, each side alone against the fixed bytes', () => {
  assert.deepEqual(V.handshakes.map((h) => h.kind), ['pair', 'watch']);
  for (const v of V.handshakes) {
    assert.equal(prologue(v.kind, v.names).toString('hex'), v.prologue);
    assert.equal(keyPair(hex(v.viewer_static)).public.toString('hex'), v.viewer_static_public);
    for (const who of ['viewer', 'connector'] as const) {
      const hs = side(v, who);
      v.messages.forEach((m, i) => {
        if ((i % 2 === 0) === (who === 'viewer')) assert.equal(hs.write().toString('hex'), m, `${v.kind} ${who} message ${i + 1}`);
        else hs.read(hex(m));
      });
      assert.equal(hs.hash.toString('hex'), v.hash);
      assert.equal(hs.remoteStatic.toString('hex'), who === 'viewer' ? v.connector_static_public : v.viewer_static_public);
      const { send, receive } = hs.split();
      for (const t of v.transport) {
        if (t.from === who) assert.equal(send.encrypt(Buffer.from(t.inner)).toString('hex'), t.message);
        else assert.equal(receive.decrypt(hex(t.message)).toString(), t.inner);
      }
    }
  }
});

test('a changed, cut or longer handshake message, another code and another prologue are refused', () => {
  for (const v of V.handshakes) {
    const good = hex(v.messages[1]);
    for (let i = 0; i < good.length; i += 7) {
      const bad = Buffer.from(good);
      bad[i] ^= 1;
      const hs = side(v, 'viewer');
      hs.write();
      assert.throws(() => hs.read(bad), NoiseError, `${v.kind} byte ${i}`);
    }
    for (const bad of [good.subarray(0, 10), good.subarray(0, -1), Buffer.concat([good, Buffer.alloc(1)]), Buffer.alloc(0)]) {
      const hs = side(v, 'viewer');
      hs.write();
      assert.throws(() => hs.read(bad), NoiseError);
    }
    const other = side({ ...v, names: { ...v.names, agent_id: 'other' } }, 'connector');
    assert.throws(() => other.read(hex(v.messages[0])), NoiseError);
  }
  const pair = V.handshakes[0];
  const wrongCode = side({ ...pair, code: '1123456789ABCDEFGHJKMNPQRS' }, 'connector');
  assert.throws(() => wrongCode.read(hex(pair.messages[0])), NoiseError);
});

test('a low-order public key is refused', () => {
  const mine = keyPair();
  for (const pub of [Buffer.alloc(32), Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]), hex('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800')]) {
    assert.throws(() => dh(mine.private, pub), NoiseError);
  }
});

test('the handshake refuses a message out of turn and wrong keys', () => {
  const v = V.handshakes[1];
  assert.throws(() => side(v, 'connector').write(), NoiseError);
  assert.throws(() => side(v, 'viewer').split(), NoiseError);
  assert.throws(() => new Handshake({ kind: 'watch', initiator: true, prologue: Buffer.alloc(0), static: keyPair() }), NoiseError);
  assert.throws(() => new Handshake({ kind: 'pair', initiator: true, prologue: Buffer.alloc(0), static: keyPair() }), NoiseError);
});

test('vectors: the challenge and the fingerprint of a passkey', () => {
  // The others are wrong on purpose, some of them in the challenge.
  const good = V.passkeys.filter((p) => p.ok);
  assert.deepEqual(new Set(good.map((p) => p.mode)), new Set(['pair', 'watch']));
  for (const p of good) assert.equal(challenge(p.mode, hex(p.h), p.number).toString('hex'), p.challenge, p.name);
  for (const f of V.fingerprints) {
    const got = fingerprint(decode(f.public_key, 'base64url')!);
    assert.equal(got, f.fingerprint);
    assert.equal(readFingerprint(` ${got.slice(0, 5).toLowerCase()}-${got.slice(5)} `), got);
  }
  assert.equal(readFingerprint('OIL0000000'), '0110000000');
  assert.equal(readFingerprint('123'), null);
});

test('only canonical base64 is read', () => {
  assert.equal(decode('AAAA', 'base64url')?.length, 3);
  for (const bad of ['AAB', 'AA==', 'A A A', '+/+/', '', 5, null]) assert.equal(decode(bad, 'base64url'), null, String(bad));
  assert.equal(decode('AAAA', 'base64url', 32), null);
  assert.equal(decode('AA', 'base64'), null);
});
