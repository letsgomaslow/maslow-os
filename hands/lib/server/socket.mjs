// The engine socket (DESIGN.md §0, §2 Lane 6, §3): one unix socket,
// `$XDG_RUNTIME_DIR/maslow-hands/hands.sock`, JSON lines with `"v":1`.
//
// Server side: a 0700 directory that must be ours and not a symlink, a 0600
// socket, a stale socket left by a dead engine is removed (a live one is
// refused), frames are capped at MAX_FRAME, and a connection that has not
// subscribed is closed after 10 s without a request. Requests on one
// connection are answered in order.
//
// Client side: `request()` for one-shot ops and `stream()` for subscriptions,
// used by bin/hands.mjs and lib/mcp.mjs.

import * as nodeFs from 'node:fs';
import { createServer, createConnection } from 'node:net';
import { execFile as nodeExecFile } from 'node:child_process';
import { dirname } from 'node:path';
import { LineDecoder, validateRequest, reply, replyError, encodeLine, ERROR_CODES, MAX_FRAME } from '../protocol.mjs';
import { checkSocketPath, SocketPathError } from '../paths.mjs';

/** One-shot connections are closed after this long without a request. */
export const IDLE_MS = 10_000;
/** A subscriber that stops reading is dropped once this much output is queued. */
export const MAX_BUFFERED = 1024 * 1024;

/** Error with a protocol code, thrown by handlers. */
export class HandsError extends Error {
  /** @param {string} code one of ERROR_CODES @param {string} [message] @param {object} [extra] */
  constructor(code, message = '', extra = {}) {
    super(message || code);
    this.name = 'HandsError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * @typedef {object} Conn  One client connection as handlers see it.
 * @property {number} id
 * @property {(obj:object) => boolean} send  one JSON line; false when dropped
 * @property {() => void} keep  mark as a long-lived subscriber (no idle timeout)
 * @property {(fn:() => void) => void} onClose
 * @property {() => void} close  end after queued output is flushed
 * @property {() => Promise<{pid:number, exe:string}|null>} peer
 * @property {boolean} closed
 */

/**
 * Make sure `dir` is a real directory owned by us with mode 0700.
 * @param {string} dir
 * @param {{fs?:object, uid?:number}} [deps]
 */
export function ensurePrivateDir(dir, { fs = nodeFs, uid = process.getuid?.() } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('socket dir: not a directory');
  if (uid !== undefined && st.uid !== uid) throw new Error('socket dir: not owned by this user');
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

/** True when something accepts connections on the unix socket `path`. */
function socketAlive(path, connect = createConnection) {
  return new Promise((resolve) => {
    const s = connect(path);
    const done = (v) => {
      s.destroy();
      resolve(v);
    };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    setTimeout(() => done(false), 1000).unref?.();
  });
}

/**
 * Remove a stale socket at `path`. Refuses a live socket (another engine) and
 * anything that is not a socket (a symlink, a file).
 * @param {string} path
 */
async function clearStale(path, { fs = nodeFs, connect = createConnection } = {}) {
  let st;
  try {
    st = fs.lstatSync(path);
  } catch (e) {
    if (e?.code === 'ENOENT') return;
    throw e;
  }
  if (!st.isSocket()) throw new Error('socket path: exists and is not a socket');
  if (await socketAlive(path, connect)) throw new HandsError('HANDS_BUSY', 'another engine is listening');
  fs.unlinkSync(path);
}

/**
 * Serve the engine socket.
 * @param {{path:string,
 *          handle:(conn:Conn, req:object) => Promise<object>|object,
 *          peerOf?:(socket:import('node:net').Socket) => Promise<{pid:number, exe:string}|null>,
 *          idleMs?:number, fs?:object, uid?:number, log?:{info:Function}}} opts
 *   `handle` returns the result object or throws a HandsError; anything else
 *   thrown is answered as INTERNAL without its message.
 * @returns {Promise<{close():Promise<void>, connections():number}>}
 */
export async function serve({ path, handle, peerOf: peerFn = peerOf, idleMs = IDLE_MS, fs = nodeFs, uid = process.getuid?.(), log }) {
  checkSocketPath(path, 'engine socket');
  ensurePrivateDir(dirname(path), { fs, uid });
  await clearStale(path, { fs });

  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  let nextId = 1;

  const server = createServer((socket) => {
    sockets.add(socket);
    const decoder = new LineDecoder({ maxFrame: MAX_FRAME });
    const closers = [];
    let kept = false;
    let timer = null;
    let chain = Promise.resolve();

    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = kept ? null : setTimeout(() => socket.destroy(), idleMs);
      timer?.unref?.();
    };

    /** @type {Conn} */
    const conn = {
      id: nextId++,
      closed: false,
      send(obj) {
        if (conn.closed || socket.destroyed) return false;
        let line;
        try {
          line = encodeLine(obj);
        } catch {
          return false; // over MAX_FRAME: never sent
        }
        if (socket.writableLength > MAX_BUFFERED) {
          socket.destroy(); // a subscriber that stopped reading
          return false;
        }
        socket.write(line);
        return true;
      },
      keep() {
        kept = true;
        arm();
      },
      onClose(fn) {
        if (conn.closed) fn();
        else closers.push(fn);
      },
      close() {
        socket.end();
      },
      peer: () => peerFn(socket),
    };

    const finish = () => {
      if (conn.closed) return;
      conn.closed = true;
      if (timer) clearTimeout(timer);
      sockets.delete(socket);
      for (const fn of closers.splice(0)) {
        try {
          fn();
        } catch { /* a handler's bug must not break the server */ }
      }
    };
    socket.on('close', finish);
    socket.on('error', () => {});

    socket.on('data', (chunk) => {
      arm();
      for (const item of decoder.push(chunk)) {
        chain = chain.then(() => answer(item)).catch(() => {});
      }
    });
    arm();

    async function answer(item) {
      if (conn.closed) return;
      if (item.error) {
        conn.send(replyError(item.error, item.error === 'BAD_JSON' ? 'not JSON' : 'line too long'));
        return;
      }
      const v = validateRequest(item.msg);
      if (!v.ok) {
        conn.send(replyError('INVALID_REQUEST', v.error.message, item.msg?.id));
        return;
      }
      const { req } = v;
      try {
        const result = await handle(conn, req);
        conn.send(reply(result ?? {}, req.id));
      } catch (e) {
        const code = typeof e?.code === 'string' && ERROR_CODES.includes(e.code) ? e.code : 'INTERNAL';
        if (code === 'INTERNAL') log?.info?.('request failed', { op: req.op, error: e });
        conn.send(replyError(code, code === 'INTERNAL' ? '' : String(e?.message ?? ''), req.id));
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  fs.chmodSync(path, 0o600);
  const ino = fs.lstatSync(path).ino;

  return {
    connections: () => sockets.size,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(() => r()));
      try {
        // only our own socket: another engine may have replaced it
        if (fs.lstatSync(path).ino === ino) fs.unlinkSync(path);
      } catch { /* already gone */ }
    },
  };
}

// ---------------------------------------------------------------- peer

const execFileP = (file, args, opts) => new Promise((resolve, reject) => {
  nodeExecFile(file, args, { timeout: 3000, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});

/**
 * Parse `ss -xpH` output into `{local, peer, pids}` rows keyed by socket inode.
 * @param {string} text
 * @returns {Map<number, {peer:number, pids:number[]}>}
 */
export function parseSsUnix(text) {
  const rows = new Map();
  for (const line of String(text).split('\n')) {
    const f = line.trim().split(/\s+/);
    // Netid State Recv-Q Send-Q Local LocalIno Peer PeerIno [users:(…)]
    if (f.length < 8) continue;
    const local = Number(f[5]);
    const peer = Number(f[7]);
    if (!Number.isSafeInteger(local) || local <= 0) continue;
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
    rows.set(local, { peer: Number.isSafeInteger(peer) ? peer : 0, pids });
  }
  return rows;
}

/**
 * The process at the other end of an accepted unix connection, from the
 * socket inode (`/proc/self/fd/<fd>`) and `ss -xpH`. Null when it cannot tell,
 * or when more than one process holds the peer socket.
 * @param {import('node:net').Socket} socket
 * @param {{execFile?:(file:string, args:string[]) => Promise<string>, readlink?:(p:string) => string}} [deps]
 * @returns {Promise<{pid:number, exe:string}|null>}
 */
export async function peerOf(socket, { execFile = execFileP, readlink = (p) => nodeFs.readlinkSync(p) } = {}) {
  try {
    const fd = socket?._handle?.fd;
    if (!Number.isInteger(fd) || fd < 0) return null;
    const m = /^socket:\[(\d+)\]$/.exec(readlink(`/proc/self/fd/${fd}`));
    if (!m) return null;
    const rows = parseSsUnix(await execFile('ss', ['-xpH']));
    const mine = rows.get(Number(m[1]));
    const theirs = mine?.peer ? rows.get(mine.peer) : null;
    // R3#2: a socket fd inherited across fork/exec is held by several processes,
    // and any of them can write; judge it only when exactly one process holds it.
    const pids = [...new Set(theirs?.pids ?? [])];
    if (pids.length !== 1) return null;
    const [pid] = pids;
    return { pid, exe: readlink(`/proc/${pid}/exe`) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- client

/** The SocketPathError message for a too-long path, else null. */
function pathProblem(path) {
  try {
    checkSocketPath(path, 'engine socket');
    return null;
  } catch (e) {
    if (e instanceof SocketPathError) return e.message;
    throw e;
  }
}

/**
 * Send one request and resolve with its reply.
 * @param {object} req  `{op, …body}`; `v` is added
 * @param {{path:string, timeoutMs?:number, connect?:typeof createConnection}} opts
 * @returns {Promise<{ok:boolean, result?:object, error?:{code:string, message:string}}>}
 */
export function request(req, { path, timeoutMs = 5000, connect = createConnection }) {
  const tooLong = pathProblem(path);
  if (tooLong) return Promise.resolve({ ok: false, error: { code: 'HANDS_OFF', message: tooLong } });
  return new Promise((resolve) => {
    const s = connect(path);
    const decoder = new LineDecoder();
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: { code: 'HANDS_OFF', message: 'no answer from the engine' } }), timeoutMs);
    s.on('connect', () => s.write(encodeLine(req)));
    s.on('data', (c) => {
      for (const item of decoder.push(c)) {
        if (item.msg && typeof item.msg.ok === 'boolean') return finish(item.msg);
      }
      return undefined;
    });
    s.on('error', () => finish({ ok: false, error: { code: 'HANDS_OFF', message: 'the engine is not running' } }));
    s.on('close', () => finish({ ok: false, error: { code: 'HANDS_OFF', message: 'connection closed' } }));
  });
}

/**
 * Open a subscription. `onMessage` gets the reply and then every event.
 * @param {object} req  a `subscribe` request
 * @param {{path:string, onMessage:(msg:object) => void, onClose?:() => void, connect?:typeof createConnection}} opts
 * @returns {{send(obj:object):void, close():void}}
 */
export function stream(req, { path, onMessage, onClose = () => {}, connect = createConnection }) {
  const tooLong = pathProblem(path);
  if (tooLong) {
    queueMicrotask(() => {
      onMessage({ ok: false, error: { code: 'HANDS_OFF', message: tooLong } });
      onClose();
    });
    return { send() {}, close() {} };
  }
  const s = connect(path);
  const decoder = new LineDecoder();
  s.on('connect', () => s.write(encodeLine(req)));
  s.on('data', (c) => {
    for (const item of decoder.push(c)) if (item.msg) onMessage(item.msg);
  });
  s.on('error', () => {});
  s.on('close', onClose);
  return {
    send: (obj) => s.write(encodeLine(obj)),
    close: () => s.destroy(),
  };
}
