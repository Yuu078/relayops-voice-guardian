import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export type WsMessageHandler = (message: string) => void;
export type WsCloseHandler = (code: number, reason: string) => void;
export type WsErrorHandler = (err: Error) => void;

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export class MinimalWebSocket {
  private readonly socket: Duplex;
  private buffer: Buffer;
  private closed: boolean;
  private fragOpcode: number | null;
  private fragChunks: Buffer[];
  private messageHandlers: WsMessageHandler[];
  private closeHandlers: WsCloseHandler[];
  private errorHandlers: WsErrorHandler[];

  constructor(socket: Duplex) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.fragOpcode = null;
    this.fragChunks = [];
    this.messageHandlers = [];
    this.closeHandlers = [];
    this.errorHandlers = [];

    this.socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    this.socket.on('error', (err: Error) => {
      for (const fn of this.errorHandlers) fn(err);
    });
    this.socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        for (const fn of this.closeHandlers) fn(1006, 'connection closed');
      }
    });
  }

  onMessage(handler: WsMessageHandler): void {
    this.messageHandlers.push(handler);
  }

  onClose(handler: WsCloseHandler): void {
    this.closeHandlers.push(handler);
  }

  onError(handler: WsErrorHandler): void {
    this.errorHandlers.push(handler);
  }

  isOpen(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  sendText(text: string): void {
    if (!this.isOpen()) return;
    const payload = Buffer.from(text, 'utf8');
    this.socket.write(encodeFrame(0x01, payload));
  }

  sendJson(data: unknown): void {
    this.sendText(JSON.stringify(data));
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    if (!this.socket.destroyed) {
      this.socket.end(encodeFrame(0x08, payload));
    }
    for (const fn of this.closeHandlers) fn(code, reason);
  }

  private handleData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const byte0 = this.buffer[0];
      const byte1 = this.buffer[1];
      const fin = (byte0 & 0x80) !== 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(16 * 1024 * 1024)) {
          this.close(1009, 'frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      const frameEnd = offset + maskBytes + payloadLen;
      if (this.buffer.length < frameEnd) return;

      const rawPayload = Buffer.from(this.buffer.subarray(offset + maskBytes, frameEnd));
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < rawPayload.length; i += 1) {
          rawPayload[i] ^= mask[i & 3];
        }
      }

      this.buffer = this.buffer.subarray(frameEnd);

      if (opcode === 0x08) {
        const code = rawPayload.length >= 2 ? rawPayload.readUInt16BE(0) : 1000;
        const reason = rawPayload.length > 2 ? rawPayload.subarray(2).toString('utf8') : '';
        if (!this.closed) {
          this.closed = true;
          const reply = Buffer.allocUnsafe(2);
          reply.writeUInt16BE(code, 0);
          if (!this.socket.destroyed) {
            this.socket.end(encodeFrame(0x08, reply));
          }
          for (const fn of this.closeHandlers) fn(code, reason);
        }
        return;
      }

      if (opcode === 0x09) {
        if (this.isOpen()) {
          this.socket.write(encodeFrame(0x0a, rawPayload));
        }
        continue;
      }

      if (opcode === 0x0a) {
        continue;
      }

      if (opcode === 0x00) {
        if (this.fragOpcode === null) continue;
        this.fragChunks.push(rawPayload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          const original = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          if (original === 0x01) {
            const text = full.toString('utf8');
            for (const fn of this.messageHandlers) fn(text);
          }
        }
        continue;
      }

      if (!fin) {
        this.fragOpcode = opcode;
        this.fragChunks = [rawPayload];
        continue;
      }

      if (opcode === 0x01) {
        const text = rawPayload.toString('utf8');
        for (const fn of this.messageHandlers) fn(text);
      }
    }
  }
}

/**
 * Performs the RFC 6455 HTTP -> WebSocket upgrade handshake.
 */
export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer
): MinimalWebSocket | null {
  const key = req.headers['sec-websocket-key'];
  const upgrade = (req.headers.upgrade || '').toLowerCase();
  if (!key || Array.isArray(key) || upgrade !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = createHash('sha1').update(key + WS_MAGIC_GUID, 'utf8').digest('base64');
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ];
  socket.write(headers.join('\r\n'));

  const ws = new MinimalWebSocket(socket);
  if (head && head.length > 0) {
    socket.emit('data', head);
  }
  return ws;
}
