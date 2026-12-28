// A minimal Wayland wire client (WAVE1-FULL-PRODUCT.md §3.3; Lane C).
//
// Just enough of the protocol for zwlr_virtual_pointer_v1: wl_display
// (sync, get_registry, error, delete_id), wl_registry (global, bind) and
// wl_callback (done). Unix socket, no file descriptors are ever passed, no
// packages. Messages use the host's byte order, which is little endian on
// every machine Maslow runs on (x86_64, aarch64); a big-endian host is refused.
//
// Wire format: each message is [object id u32][size<<16 | opcode u32][args].
// Args: int/uint/object/new_id are 32-bit; fixed is 24.8; string is a u32
// length (with the NUL) and the bytes padded to 4.

import { createConnection } from 'node:net';
import { endianness } from 'node:os';
import { isAbsolute, join } from 'node:path';

const DISPLAY_ID = 1;
const MAX_MESSAGE = 4096;
const TIMEOUT_MS = 2000;
const MAX_GLOBALS = 512;

const fail = (code, msg) => Object.assign(new Error(msg), { code });

/**
 * The compositor socket path: `$WAYLAND_DISPLAY` if absolute, else
 * `$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY` (default `wayland-0`).
 * @param {NodeJS.ProcessEnv} env
 * @returns {string|null}
 */
export function waylandSocketPath(env = process.env) {
  const name = env.WAYLAND_DISPLAY || 'wayland-0';
  if (isAbsolute(name)) return name;
  if (name.includes('/') || name === '.' || name === '..') return null;
  if (!env.XDG_RUNTIME_DIR || !isAbsolute(env.XDG_RUNTIME_DIR)) return null;
  return join(env.XDG_RUNTIME_DIR, name);
}

/**
 * Encode one request. `args` is a list of `[type, value]`:
 * `u` uint, `i` int, `f` fixed (a JS number), `s` string (null allowed),
 * `o` object id (0 = null), `n` new id.
 * @param {number} id
 * @param {number} opcode
 * @param {[string, any][]} args
 * @returns {Buffer}
 */
export function encodeMessage(id, opcode, args = []) {
  const parts = [];
  let size = 8;
  for (const [t, v] of args) {
    switch (t) {
      case 'u': case 'o': case 'n': {
        if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw fail('INVALID_REQUEST', `wayland: bad ${t} arg`);
        const b = Buffer.alloc(4);
        b.writeUInt32LE(v);
        parts.push(b);
        size += 4;
        break;
      }
      case 'i': {
        if (!Number.isInteger(v) || v < -0x80000000 || v > 0x7fffffff) throw fail('INVALID_REQUEST', 'wayland: bad i arg');
        const b = Buffer.alloc(4);
        b.writeInt32LE(v);
        parts.push(b);
        size += 4;
        break;
      }
      case 'f': {
        const raw = Math.round(Number(v) * 256);
        if (!Number.isFinite(raw) || raw < -0x80000000 || raw > 0x7fffffff) throw fail('INVALID_REQUEST', 'wayland: bad f arg');
        const b = Buffer.alloc(4);
        b.writeInt32LE(raw);
        parts.push(b);
        size += 4;
        break;
      }
      case 's': {
        if (v === null || v === undefined) {
          parts.push(Buffer.alloc(4));
          size += 4;
          break;
        }
        const str = Buffer.from(String(v), 'utf8');
        if (str.includes(0)) throw fail('INVALID_REQUEST', 'wayland: NUL in string');
        const len = str.length + 1;
        const padded = Math.ceil(len / 4) * 4;
        const b = Buffer.alloc(4 + padded);
        b.writeUInt32LE(len);
        str.copy(b, 4);
        parts.push(b);
        size += 4 + padded;
        break;
      }
      default:
        throw fail('INVALID_REQUEST', `wayland: unknown arg type ${t}`);
    }
  }
  if (size > MAX_MESSAGE) throw fail('INVALID_REQUEST', 'wayland: message too large');
  if (!Number.isInteger(opcode) || opcode < 0 || opcode > 0xffff) throw fail('INVALID_REQUEST', 'wayland: bad opcode');
  const head = Buffer.alloc(8);
  head.writeUInt32LE(id);
  head.writeUInt32LE(((size << 16) | opcode) >>> 0, 4);
  return Buffer.concat([head, ...parts], size);
}

/** Read a string arg at `off`; returns [string|null, nextOffset]. */
export function readString(buf, off) {
  const len = buf.readUInt32LE(off);
  if (len === 0) return [null, off + 4];
  const end = off + 4 + len;
  if (end > buf.length) throw new Error('wayland: string past end');
  const s = buf.toString('utf8', off + 4, end - 1);
  return [s, off + 4 + Math.ceil(len / 4) * 4];
}

/**
 * Connect to the compositor, read the registry, and return a tiny client.
 * @param {{env?: NodeJS.ProcessEnv, connect?: typeof createConnection, path?: string, timeoutMs?: number}} [deps]
 * @returns {Promise<{globals():{name:number,interface:string,version:number}[], has(iface:string):number,
 *   bind(iface:string, version:number):number, newId():number, versionOf(id:number):number,
 *   request(id:number, opcode:number, args?:[string,any][]):void, roundtrip():Promise<void>,
 *   error():Error|null, close():void}>}
 */
export async function connectWayland(deps = {}) {
  if (endianness() !== 'LE') throw fail('INTERNAL', 'wayland: big-endian host not supported');
  const env = deps.env ?? process.env;
  const path = deps.path ?? waylandSocketPath(env);
  if (!path) throw fail('INTERNAL', 'wayland: no compositor socket');
  const connect = deps.connect ?? createConnection;
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;

  const sock = connect(path);
  /** @type {Map<number, {name:number, interface:string, version:number}>} */
  const globals = new Map();
  /** @type {Map<number, () => void>} callback id -> resolver */
  const callbacks = new Map();
  const versions = new Map();
  const free = [];
  let nextId = 2;
  let fatal = null;
  let closed = false;
  let pending = Buffer.alloc(0);
  const failAll = (err) => {
    if (!fatal) fatal = err;
    for (const r of callbacks.values()) r(err);
    callbacks.clear();
  };

  let onConnectError = null;
  sock.on('error', () => {
    if (onConnectError) onConnectError();
    failAll(fail('INTERNAL', 'wayland: socket error'));
  });
  sock.on('close', () => {
    closed = true;
    failAll(fail('INTERNAL', 'wayland: connection closed'));
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      sock.destroy();
      reject(fail('INTERNAL', 'wayland: connect timeout'));
    }, timeoutMs);
    onConnectError = () => { clearTimeout(t); reject(fail('INTERNAL', 'wayland: cannot connect')); };
    sock.once('connect', () => { clearTimeout(t); onConnectError = null; resolve(); });
  });

  const REGISTRY_ID = alloc();

  function alloc() {
    return free.length ? free.shift() : nextId++;
  }

  function onEvent(id, opcode, body) {
    if (id === DISPLAY_ID) {
      if (opcode === 0) {
        // error(object_id, code, message)
        const obj = body.readUInt32LE(0);
        const code = body.readUInt32LE(4);
        const [msg] = readString(body, 8);
        failAll(fail('INTERNAL', `wayland: protocol error on object ${obj} (code ${code}): ${String(msg ?? '').slice(0, 160)}`));
      } else if (opcode === 1) {
        const gone = body.readUInt32LE(0);
        if (gone > DISPLAY_ID && gone !== REGISTRY_ID) free.push(gone);
      }
      return;
    }
    if (id === REGISTRY_ID) {
      if (opcode === 0) {
        const name = body.readUInt32LE(0);
        const [iface, off] = readString(body, 4);
        const version = body.readUInt32LE(off);
        if (iface && globals.size < MAX_GLOBALS) globals.set(name, { name, interface: iface, version });
      } else if (opcode === 1) {
        globals.delete(body.readUInt32LE(0));
      }
      return;
    }
    const cb = callbacks.get(id);
    if (cb && opcode === 0) {
      callbacks.delete(id);
      cb(null);
    }
    // Events for other objects (none for a virtual pointer) are ignored.
  }

  sock.on('data', (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
    try {
      while (pending.length >= 8) {
        const id = pending.readUInt32LE(0);
        const word = pending.readUInt32LE(4);
        const size = word >>> 16;
        if (size < 8 || size > MAX_MESSAGE || size % 4 !== 0) throw new Error('wayland: bad message size');
        if (pending.length < size) break;
        onEvent(id, word & 0xffff, pending.subarray(8, size));
        pending = pending.subarray(size);
      }
    } catch (e) {
      failAll(fail('INTERNAL', e.message));
      sock.destroy();
    }
  });

  function request(id, opcode, args = []) {
    if (fatal) throw fatal;
    if (closed) throw fail('INTERNAL', 'wayland: closed');
    sock.write(encodeMessage(id, opcode, args));
  }

  function roundtrip() {
    if (fatal) return Promise.reject(fatal);
    const cb = alloc();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        callbacks.delete(cb);
        reject(fail('INTERNAL', 'wayland: roundtrip timeout'));
      }, timeoutMs);
      callbacks.set(cb, (err) => {
        clearTimeout(t);
        if (err) reject(err);
        else resolve();
      });
      try {
        request(DISPLAY_ID, 0, [['n', cb]]); // wl_display.sync
      } catch (e) {
        callbacks.delete(cb);
        clearTimeout(t);
        reject(e);
      }
    });
  }

  const conn = {
    globals: () => [...globals.values()].map((g) => ({ ...g })),
    has(iface) {
      for (const g of globals.values()) if (g.interface === iface) return g.version;
      return 0;
    },
    bind(iface, version) {
      let g = null;
      for (const x of globals.values()) if (x.interface === iface) { g = x; break; }
      if (!g) throw fail('NOT_ALLOWED', `wayland: compositor has no ${iface}`);
      const v = Math.max(1, Math.min(version, g.version));
      const id = alloc();
      request(REGISTRY_ID, 0, [['u', g.name], ['s', iface], ['u', v], ['n', id]]);
      versions.set(id, v);
      return id;
    },
    newId: () => alloc(),
    versionOf: (id) => versions.get(id) ?? 0,
    request,
    roundtrip,
    error: () => fatal,
    close() {
      if (closed) return;
      closed = true;
      failAll(fail('INTERNAL', 'wayland: closed'));
      sock.destroy();
    },
  };

  try {
    request(DISPLAY_ID, 1, [['n', REGISTRY_ID]]); // wl_display.get_registry
    await roundtrip();
  } catch (e) {
    conn.close();
    throw e;
  }
  return conn;
}
