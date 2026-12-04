/**
 * A Stav relay and an Agent Connector in one, for the tests of `stav agent`.
 * The WebSocket server is the little of RFC 6455 the CLI uses; the connector
 * answers with the responder side of noise.ts.
 */

import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { prologue, pskOf, type Names } from '../agent/wire.js';
import { Handshake, keyPair, type CipherState } from '../noise.js';

/** One accepted connection, server side. */
export class ServerSocket {
  private buffer = Buffer.alloc(0);
  private readonly frames: (string | Buffer | null)[] = [];
  private wake: (() => void) | null = null;

  constructor(readonly socket: Socket) {
    socket.on('data', (d: Buffer) => this.onData(d));
    const gone = () => this.push(null);
    socket.on('close', gone).on('error', gone);
  }

  private push(f: string | Buffer | null) {
    this.frames.push(f);
    this.wake?.();
  }

  private onData(d: Buffer) {
    this.buffer = Buffer.concat([this.buffer, d]);
    for (;;) {
      const b = this.buffer;
      if (b.length < 2) return;
      let length = b[1] & 127;
      let at = 2;
      if (length === 126) {
        if (b.length < 4) return;
        length = b.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (b.length < 10) return;
        length = Number(b.readBigUInt64BE(2));
        at = 10;
      }
      if (b.length < at + 4 + length) return;
      const mask = b.subarray(at, at + 4);
      const payload = Buffer.from(b.subarray(at + 4, at + 4 + length).map((x, i) => x ^ mask[i % 4]));
      this.buffer = b.subarray(at + 4 + length);
      const op = b[0] & 15;
      if (op === 1) this.push(payload.toString());
      else if (op === 2) this.push(payload);
      else if (op === 8) {
        this.raw(8, payload);
        this.socket.end();
      }
    }
  }

  private raw(op: number, payload: Buffer) {
    const head = payload.length < 126 ? Buffer.from([0x80 | op, payload.length]) : Buffer.alloc(4);
    if (payload.length >= 126) {
      head[0] = 0x80 | op;
      head[1] = 126;
      head.writeUInt16BE(payload.length, 2);
    }
    if (this.socket.writable) this.socket.write(Buffer.concat([head, payload]));
  }

  send(data: string | Buffer) {
    this.raw(typeof data === 'string' ? 1 : 2, Buffer.from(data as string));
  }

  /** An error frame, then the close, as the relay does it. */
  error(code: string, close: number, reason?: string) {
    this.send(JSON.stringify({ type: 'error', code, message: 'plain words', reason }));
    this.close(close);
  }

  close(code: number) {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(code);
    this.raw(8, b);
  }

  /** The line is cut: no close frame. */
  cut() {
    this.socket.destroy();
  }

  /** Null when the client has gone. */
  async next(): Promise<string | Buffer | null> {
    while (!this.frames.length) {
      await new Promise<void>((r) => {
        this.wake = r;
      });
    }
    return this.frames.shift()!;
  }
}

/** The connector's end of one channel. */
export class FakeView {
  constructor(readonly ws: ServerSocket, readonly hash: Buffer, readonly viewerKey: Buffer, private readonly keys: { send: CipherState; receive: CipherState }) {}

  send(frame: unknown) {
    this.ws.send(this.keys.send.encrypt(Buffer.from(JSON.stringify(frame))));
  }

  async next(): Promise<Record<string, unknown> | null> {
    const f = await this.ws.next();
    return f === null ? null : (JSON.parse(this.keys.receive.decrypt(f as Buffer).toString()) as Record<string, unknown>);
  }
}

export class FakeRelay {
  readonly connectorKey = keyPair();
  readonly tickets: string[] = [];
  readonly origins: (string | undefined)[] = [];
  /** Answer the next connections with HTTP 503 instead. */
  refuse = 0;
  url = '';
  errors: unknown[] = [];
  private readonly sockets = new Set<Socket>();

  private constructor(private readonly server: http.Server) {}

  /** `serve` gets each connection after `welcome`. */
  static async start(serve: (ws: ServerSocket, relay: FakeRelay) => Promise<void>): Promise<FakeRelay> {
    const server = http.createServer((_req, res) => res.writeHead(404).end());
    const relay = new FakeRelay(server);
    server.on('upgrade', (req, socket: Socket) => {
      relay.sockets.add(socket);
      socket.on('error', () => undefined);
      relay.origins.push(req.headers.origin);
      const bad = req.url !== '/watch' || req.headers.origin ? '403 Forbidden' : relay.refuse-- > 0 ? '503 Service Unavailable' : '';
      if (bad) {
        socket.end(`HTTP/1.1 ${bad}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      void relay.welcome(new ServerSocket(socket), serve).catch((e: unknown) => {
        relay.errors.push(e);
        socket.destroy();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    relay.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return relay;
  }

  private async welcome(ws: ServerSocket, serve: (ws: ServerSocket, relay: FakeRelay) => Promise<void>) {
    ws.send(JSON.stringify({ type: 'challenge', nonce: randomBytes(32).toString('base64') }));
    const hello = JSON.parse(String(await ws.next())) as { type: string; ticket: string };
    if (hello.type !== 'viewer') throw new Error('not a viewer');
    this.tickets.push(hello.ticket);
    ws.send(JSON.stringify({ type: 'welcome' }));
    await serve(ws, this);
  }

  /** The connector's handshake. Null when the viewer's first message is not from the right code or key. */
  async answer(ws: ServerSocket, o: { kind: 'pair' | 'watch'; names: Names; code?: string; viewerKey?: Buffer }): Promise<FakeView | null> {
    const hs = new Handshake({
      kind: o.kind, initiator: false, prologue: prologue(o.kind, o.names), static: this.connectorKey,
      remoteStatic: o.viewerKey, psk: o.code ? pskOf(o.code) : undefined,
    });
    try {
      hs.read((await ws.next()) as Buffer);
    } catch {
      return null;
    }
    ws.send(hs.write());
    if (o.kind === 'pair') hs.read((await ws.next()) as Buffer);
    return new FakeView(ws, hs.hash, hs.remoteStatic, hs.split());
  }

  async stop() {
    for (const s of this.sockets) s.destroy();
    await new Promise((r) => this.server.close(r));
  }
}
