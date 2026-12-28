// A fake realtime server for the Hands Live tests: a localhost WebSocket server (RFC 6455, just
// enough for Node's own WebSocket client) that records what the client sends and sends scripted
// server events back. No network beyond 127.0.0.1, no dependencies.

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** One unmasked server frame. */
function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

/**
 * Start the server.
 * @param {{sessionUpdated?:boolean, refuse?:number}} [o] sessionUpdated: answer session.update with
 *   session.updated (default true); refuse: answer every upgrade with this HTTP status instead
 * @returns {Promise<{url:string, conns:object[], received:object[], requests:object[],
 *   last():object, send(obj:object, i?:number):void, closeConn(code:number, i?:number):void,
 *   until(pred:() => boolean, what?:string):Promise<void>, close():Promise<void>}>}
 */
export async function fakeRealtime({ sessionUpdated = true, refuse = 0 } = {}) {
  const conns = [];
  const received = [];
  const requests = [];
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    requests.push({ url: req.url, headers: req.headers });
    if (refuse) {
      socket.end(`HTTP/1.1 ${refuse} Refused\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const c = {
      socket, received: [], closed: null, url: req.url, headers: req.headers,
      send(obj) {
        if (!socket.destroyed) socket.write(frame(1, Buffer.from(JSON.stringify(obj))));
      },
      close(code = 1000) {
        if (socket.destroyed) return;
        const p = Buffer.alloc(2);
        p.writeUInt16BE(code, 0);
        socket.write(frame(8, p));
        socket.end();
      },
    };
    conns.push(c);
    let buf = Buffer.alloc(0);
    let parts = [];
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const fin = (buf[0] & 0x80) !== 0;
        const op = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskOff = off;
        if (masked) off += 4;
        if (buf.length < off + len) return;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[maskOff + (i % 4)];
        buf = buf.subarray(off + len);
        if (op === 8) {
          c.closed = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          if (!socket.destroyed) {
            socket.write(frame(8, payload.subarray(0, 2)));
            socket.end();
          }
          return;
        }
        if (op === 9) {
          socket.write(frame(10, payload));
          continue;
        }
        if (op === 1 || op === 0) {
          parts.push(payload);
          if (!fin) continue;
          const text = Buffer.concat(parts).toString();
          parts = [];
          let j;
          try {
            j = JSON.parse(text);
          } catch {
            continue;
          }
          c.received.push(j);
          received.push(j);
          if (sessionUpdated && j.type === 'session.update') c.send({ type: 'session.updated', session: j.session });
        }
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (c.closed === null) c.closed = 1006;
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    url: `ws://127.0.0.1:${port}/api/alpha/realtime`,
    conns,
    received,
    requests,
    last: () => received[received.length - 1],
    send(obj, i = conns.length - 1) {
      conns[i].send(obj);
    },
    closeConn(code, i = conns.length - 1) {
      conns[i].close(code);
    },
    async until(pred, what = 'condition') {
      for (let k = 0; k < 400; k++) {
        if (pred()) return;
        await sleep(5);
      }
      throw new Error(`timed out waiting for ${what}`);
    },
    async close() {
      for (const c of conns) c.socket.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}
