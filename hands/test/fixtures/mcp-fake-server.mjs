// A fake MCP server over stdio for test/mcpc-*.test.mjs (Lane D). No network.
// Tools: echo, env (process env keys and cwd), image, big, fail, slow, grow
// (adds a tool and sends notifications/tools/list_changed), ask (sends the
// client a sampling request and reports the answer).
// Run as `node mcp-fake-server.mjs serve [old]`; 'old' answers initialize with an
// unsupported protocol version. Without `serve` it exits at once: `node --test`
// with no arguments also runs every .mjs under test/, and this file must not hang it.

import { createInterface } from 'node:readline';

if (process.argv[2] !== 'serve') process.exit(0);
const mode = process.argv[3] ?? '';
const tools = [
  { name: 'echo', description: 'Echo the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'env', description: 'Show env keys and cwd.', inputSchema: { type: 'object', properties: {} } },
  { name: 'image', description: 'Return a 1x1 PNG.', inputSchema: { type: 'object', properties: {} } },
  { name: 'big', description: 'Return 6000 characters.', inputSchema: { type: 'object', properties: {} } },
  { name: 'fail', description: 'Return an error result.', inputSchema: { type: 'object', properties: {} } },
  { name: 'slow', description: 'Never answers.', inputSchema: { type: 'object', properties: {} } },
  { name: 'grow', description: 'Add a tool.', inputSchema: { type: 'object', properties: {} } },
  { name: 'ask', description: 'Ask the client for sampling.', inputSchema: { type: 'object', properties: {} } },
];
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
let askAnswer = null;

process.stderr.write('fake server noise on stderr\n');
process.stdout.write('not json, ignored\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id !== undefined && m.method === undefined) {
    askAnswer = m.error ? `error ${m.error.code}` : 'result';
    return;
  }
  const ok = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      ok({ protocolVersion: mode === 'old' ? '1999-01-01' : m.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: '1.0' } });
      break;
    case 'tools/list': {
      // two pages, to test the cursor
      const page = m.params?.cursor === 'p2' ? 2 : 1;
      ok(page === 1 ? { tools: tools.slice(0, 3), nextCursor: 'p2' } : { tools: tools.slice(3) });
      break;
    }
    case 'tools/call': {
      const { name, arguments: a } = m.params;
      const text = (t, extra = {}) => ok({ content: [{ type: 'text', text: t }], ...extra });
      if (name === 'echo') text(String(a?.text ?? ''));
      else if (name === 'env') text(JSON.stringify({ keys: Object.keys(process.env).sort(), cwd: process.cwd() }));
      else if (name === 'image') ok({ content: [{ type: 'text', text: 'one pixel' }, { type: 'image', mimeType: 'image/png', data: PNG }, { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' }] });
      else if (name === 'big') text('x'.repeat(6000));
      else if (name === 'fail') text('it broke', { isError: true });
      else if (name === 'slow') { /* never answers */ }
      else if (name === 'grow') {
        if (!tools.some((t) => t.name === 'extra')) tools.push({ name: 'extra', description: 'Added later.', inputSchema: { type: 'object', properties: {} } });
        text('grown');
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      } else if (name === 'ask') {
        send({ jsonrpc: '2.0', id: 'srv-1', method: 'sampling/createMessage', params: {} });
        setTimeout(() => text(String(askAnswer)), 50);
      } else send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } });
      break;
    }
    case 'notifications/cancelled':
    case 'notifications/initialized':
      break;
    default:
      if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } });
  }
});
