/**
 * The viewer's side of the relay (WATCH.md § 1) on Node's own WebSocket, and
 * the encrypted channel on top of it (§ 2).
 *
 * The built-in client shows no ping and no HTTP status, and on Node 22 a
 * refused connection gives "error" without a "close". So a connection ends on
 * whichever comes first, once.
 */

import { StavError } from '../errors.js';
import { Handshake, NoiseError, type CipherState, type KeyPair } from '../noise.js';
import { prologue, type Names } from './wire.js';

const MAX_CONTROL = 4096;
const MAX_INNER = 60_000;
/** The connector has at most 1 MiB unread for a viewer. More waiting here is not from it. */
const MAX_WAITING = 8 * 1024 * 1024;

/** The close codes that say something by themselves, for when the error frame is missing. */
const CLOSE_CODES: Record<number, string> = {
  1011: 'internal', 4000: 'replaced', 4001: 'protocol', 4002: 'not_enabled', 4004: 'ticket_invalid', 4005: 'no_answer',
  4006: 'too_many', 4007: 'ended', 4008: 'slow', 4009: 'timeout', 4010: 'agent_offline', 4011: 'closed',
};

/**
 * Why a connection ended: a relay code, or one of our own: `lost` (no reason
 * given), `silent` (nothing heard in time) and `bad_message` (not from the
 * paired connector).
 */
export class ChannelEnd extends Error {
  constructor(readonly code: string, readonly reason = '') {
    super(code);
  }
}

/** `wss://<host>/watch`. Without TLS only on this computer. */
export function watchUrl(relayUrl: string): string {
  let u: URL | null = null;
  try {
    u = new URL(relayUrl);
  } catch {
    // Said below.
  }
  const local = u !== null && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!u || !(u.protocol === 'wss:' || (u.protocol === 'ws:' && local)) || u.pathname !== '/' || u.search || u.hash || u.username || u.password) {
    throw new StavError('STAV_RELAY_URL must be wss:// and a host name, with nothing after it.', 'bad_relay_url');
  }
  return `${u.origin}/watch`;
}

const asObject = (text: string): Record<string, unknown> | null => {
  try {
    const o: unknown = JSON.parse(text);
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

export class RelayConnection {
  private readonly ws: WebSocket;
  private readonly waiting: (string | Buffer)[] = [];
  private waitingBytes = 0;
  private wake: (() => void) | null = null;
  private end: ChannelEnd | null = null;
  private readonly aborter = new AbortController();
  /** When the last frame came, in milliseconds. */
  heardAt = Date.now();

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';
    this.ws.addEventListener('message', (ev) => this.onMessage(ev.data));
    this.ws.addEventListener('error', () => this.finish(new ChannelEnd('lost')));
    this.ws.addEventListener('close', (ev) => this.finish(new ChannelEnd(CLOSE_CODES[ev.code] ?? 'lost')));
  }

  private onMessage(data: unknown) {
    if (this.end) return;
    this.heardAt = Date.now();
    const item = typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer);
    if (typeof item === 'string') {
      const o = item.length <= MAX_CONTROL ? asObject(item) : null;
      if (o?.type === 'error') {
        this.finish(new ChannelEnd(String(o.code), typeof o.reason === 'string' ? o.reason : ''));
        return;
      }
    }
    this.waitingBytes += item.length;
    if (this.waitingBytes > MAX_WAITING) {
      this.finish(new ChannelEnd('bad_message'));
      return;
    }
    this.waiting.push(item);
    this.wake?.();
  }

  private finish(end: ChannelEnd) {
    if (this.end) return;
    this.end = end;
    this.aborter.abort(end);
    this.wake?.();
    try {
      this.ws.close();
    } catch {
      // Never opened.
    }
  }

  /** Aborted when the connection ends, with the ChannelEnd as the reason. */
  get ended(): AbortSignal {
    return this.aborter.signal;
  }

  close() {
    this.finish(new ChannelEnd('lost'));
  }

  send(data: string | Buffer) {
    if (this.end) throw this.end;
    this.ws.send(data);
  }

  /**
   * The next frame. What came before the end is still given. `silent` after
   * `ms` in which nothing at all came.
   */
  async next(ms: number): Promise<string | Buffer> {
    const started = Date.now();
    for (;;) {
      const item = this.waiting.shift();
      if (item !== undefined) {
        this.waitingBytes -= item.length;
        return item;
      }
      if (this.end) throw this.end;
      const left = Math.max(started, this.heardAt) + ms - Date.now();
      if (left <= 0) {
        this.finish(new ChannelEnd('silent'));
        continue;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
  }
}

export type Frame = Record<string, unknown> & { t: string };

/** One view or one pairing: a finished handshake, and then inner frames both ways. */
export class Channel {
  private constructor(
    readonly connection: RelayConnection,
    private readonly keys: { send: CipherState; receive: CipherState },
    /** The handshake hash: what the passkey is bound to. */
    readonly hash: Buffer,
    readonly connectorKey: Buffer,
  ) {}

  static async open(o: {
    url: string; ticket: string; kind: 'pair' | 'watch'; names: Names; own: KeyPair; connectorKey?: Buffer; psk?: Buffer; timeoutMs: number;
  }): Promise<Channel> {
    const c = new RelayConnection(o.url);
    const control = async (type: string) => {
      const f = await c.next(o.timeoutMs);
      if (typeof f !== 'string' || asObject(f)?.type !== type) throw new ChannelEnd('bad_message');
    };
    try {
      await control('challenge');
      c.send(JSON.stringify({ type: 'viewer', ticket: o.ticket }));
      await control('welcome');
      const hs = new Handshake({
        kind: o.kind, initiator: true, prologue: prologue(o.kind, o.names), static: o.own, remoteStatic: o.connectorKey, psk: o.psk,
      });
      c.send(hs.write());
      hs.read(await Channel.binary(c, o.timeoutMs));
      if (!hs.done) c.send(hs.write());
      return new Channel(c, hs.split(), hs.hash, hs.remoteStatic);
    } catch (e) {
      c.close();
      throw e instanceof NoiseError ? new ChannelEnd('bad_message') : e;
    }
  }

  private static async binary(c: RelayConnection, ms: number): Promise<Buffer> {
    const f = await c.next(ms);
    if (typeof f === 'string') throw new ChannelEnd('bad_message');
    return f;
  }

  send(frame: Frame) {
    this.connection.send(this.keys.send.encrypt(Buffer.from(JSON.stringify(frame))));
  }

  /** The next inner frame, and how many bytes it had. */
  async next(ms: number): Promise<{ frame: Frame; size: number }> {
    try {
      const plain = this.keys.receive.decrypt(await Channel.binary(this.connection, ms));
      const frame = plain.length <= MAX_INNER ? asObject(new TextDecoder('utf-8', { fatal: true }).decode(plain)) : null;
      if (typeof frame?.t !== 'string') throw new ChannelEnd('bad_message');
      return { frame: frame as Frame, size: plain.length };
    } catch (e) {
      this.close();
      throw e instanceof ChannelEnd ? e : new ChannelEnd('bad_message');
    }
  }

  /** The next frame of one of these kinds; every other one is skipped. */
  async wait(ms: number, ...kinds: string[]): Promise<Frame> {
    const until = Date.now() + ms;
    for (;;) {
      const { frame } = await this.next(Math.max(1, until - Date.now()));
      if (kinds.includes(frame.t)) return frame;
    }
  }

  close() {
    this.connection.close();
  }
}
