// Stand-in for mcp-remote in test/connectors-*.test.mjs (WAVE2.md §4.3).
//
// Called with the bridge's own argv: `fake-bridge.mjs <url> <port> --transport http-only --silent [--auth-timeout S]`.
// Like mcp-remote, it signs in BEFORE it reads stdin:
//   - token in $MCP_REMOTE_CONFIG_DIR/mcp-remote-v1/fake_tokens.json (and not "expired"): serve at once;
//   - otherwise: listen on a loopback callback port, run `xdg-open <auth url>` from PATH (the URL
//     catcher in the tests), wait for GET /oauth/callback?code=…, write a secret token, then serve.
// Serving forwards each stdin JSON-RPC line to the fake vendor at <url> over loopback HTTP.
// The URL's query picks the test mode: ?auth=<sign-in page base>.
// Without a URL argument (as when `node --test` runs this file) it exits at once.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const url = process.argv[2];
if (!url || !/^https?:\/\//.test(url)) process.exit(0);
const args = process.argv.slice(3);
const at = args.indexOf('--auth-timeout');
const authTimeoutMs = (at >= 0 ? Number(args[at + 1]) : 30) * 1000;
const conf = process.env.MCP_REMOTE_CONFIG_DIR;
if (!conf) process.exit(3);
const store = join(conf, 'mcp-remote-v1');
const tokenFile = join(store, 'fake_tokens.json');
const target = new URL(url);
const authBase = target.searchParams.get('auth') || 'https://www.canva.com/api/oauth/authorize';
target.search = '';

const haveToken = () => {
  try {
    return readFileSync(tokenFile, 'utf8').trim() !== 'expired';
  } catch {
    return false;
  }
};

function serve() {
  const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  createInterface({ input: process.stdin }).on('line', async (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    try {
      const r = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(m) });
      if (m.id !== undefined && r.status === 200) send(await r.json());
    } catch {
      if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'vendor unreachable' } });
    }
  }).on('close', () => process.exit(0));
}

function signIn() {
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname !== '/oauth/callback' || !u.searchParams.get('code')) {
      res.writeHead(404).end();
      return;
    }
    mkdirSync(store, { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile, `SECRET-TOKEN-${randomBytes(8).toString('hex')}`, { mode: 0o600 });
    res.writeHead(200).end('signed in');
    server.close();
    clearTimeout(timer);
    serve();
  });
  const timer = setTimeout(() => process.exit(1), authTimeoutMs);
  server.listen(0, '127.0.0.1', () => {
    const redirect = `http://127.0.0.1:${server.address().port}/oauth/callback`;
    const page = `${authBase}?client_id=fake&state=s1&redirect_uri=${encodeURIComponent(redirect)}`;
    const c = spawn('xdg-open', [page], { stdio: 'ignore' });
    c.on('error', () => process.exit(4));
    c.on('exit', (code) => {
      if (code !== 0) process.exit(5); // mcp-remote would now try /usr/bin/xdg-open: the catcher must never fail
    });
  });
}

if (haveToken()) serve();
else signIn();
