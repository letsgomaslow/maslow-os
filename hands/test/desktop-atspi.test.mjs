// AT-SPI: the Node client against recorded sidecar replies (fake spawn), and
// the Python sidecar against a fake Atspi module (no D-Bus, no real apps).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import { createAtspi, fitInset, toLayout, SIDECAR_PATH } from '../lib/desktop/atspi.mjs';

const PY = '/usr/bin/python3';
const hasPy = existsSync(PY);

/** Recorded sidecar replies, keyed by op. */
const REPLIES = {
  ping: { ok: true, version: 1 },
  frame: { ok: true, frame: { w: 1040, h: 840 } },
  snapshot: {
    ok: true,
    frame: { w: 1040, h: 840 },
    nodes: [
      { n: 1, role: 'push button', name: 'Save', states: ['focusable', 'enabled'], rect: { x: 30, y: 30, w: 60, h: 30 }, actions: ['click'], ref: '123:0:0.0' },
      { n: 2, role: 'password text', name: 'Password', states: ['editable'], rect: { x: 30, y: 80, w: 200, h: 30 }, actions: [], ref: '123:0:0.1', hasText: true },
      { n: 3, role: 'text', name: 'Body', states: ['editable', 'focused'], rect: { x: 20, y: 120, w: 1000, h: 600 }, actions: [], ref: '123:0:0.2' },
      { n: 4, role: 'push button', name: 'Offscreen', states: [], rect: { x: 5000, y: 5000, w: 10, h: 10 }, actions: ['click'], ref: '123:0:0.3' },
    ],
    focused: 3,
    passwordVisible: true,
    passwordRects: [{ x: 30, y: 80, w: 200, h: 30 }],
    truncated: false,
  },
  at: { ok: true, node: { role: 'push button', name: 'Save', states: [], rect: { x: 30, y: 30, w: 60, h: 30 }, actions: ['click'], ref: '123:0:0.0' } },
  action: { ok: true, action: 'click', done: true },
};

function fakeSpawn({ replies = REPLIES, silent = false, startupError = null } = {}) {
  const calls = [];
  const requests = [];
  const spawn = (bin, argv, opts) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stdin = new EventEmitter();
    c.killed = null;
    c.kill = (sig) => { c.killed = sig; setImmediate(() => c.emit('exit', null)); };
    c.stdin.write = (line) => {
      const req = JSON.parse(line);
      requests.push(req);
      if (silent) return true;
      setImmediate(() => {
        if (startupError) return c.stdout.emit('data', JSON.stringify({ id: null, ok: false, error: startupError }) + '\n');
        const r = replies[req.op] ?? { ok: false, error: 'LookupError: window not found' };
        // split the line in two chunks to exercise the line buffer
        const s = JSON.stringify({ ...r, id: req.id }) + '\n';
        c.stdout.emit('data', s.slice(0, 7));
        c.stdout.emit('data', s.slice(7));
      });
      return true;
    };
    calls.push({ bin, argv, opts, child: c });
    return c;
  };
  return { spawn, calls, requests };
}

const WIN = { pid: 123, title: 'Untitled - Editor', rect: { x: 100, y: 50, w: 1000, h: 800 } };

test('fitInset/toLayout: CSD shadow inset from the frame size, never negative', () => {
  assert.deepEqual(fitInset({ w: 1040, h: 840 }, { w: 1000, h: 800 }), { x: 20, y: 20 });
  assert.deepEqual(fitInset({ w: 1000, h: 800 }, { w: 1000, h: 800 }), { x: 0, y: 0 });
  assert.deepEqual(fitInset({ w: 900, h: 700 }, { w: 1000, h: 800 }), { x: 0, y: 0 });
  assert.deepEqual(fitInset(null, { w: 1, h: 1 }), { x: 0, y: 0 });
  assert.deepEqual(toLayout({ x: 30, y: 30, w: 60, h: 30 }, WIN.rect, { x: 20, y: 20 }), { x: 110, y: 60, w: 60, h: 30 });
});

test('createAtspi: lazy start with python3 -I, minimal env, no shell', async () => {
  const f = fakeSpawn();
  const a = createAtspi({ spawn: f.spawn, env: { PATH: '/usr/bin', HOME: '/h', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', OPENAI_API_KEY: 'sk-x' } });
  assert.equal(f.calls.length, 0, 'not started until used');
  assert.equal(await a.ping(), 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].bin, '/usr/bin/python3');
  assert.deepEqual(f.calls[0].argv, ['-I', SIDECAR_PATH]);
  assert.equal(f.calls[0].opts.shell, false);
  assert.deepEqual(Object.keys(f.calls[0].opts.env).sort(), ['DBUS_SESSION_BUS_ADDRESS', 'HOME', 'PATH']);
  a.close();
});

test('snapshot: layout px, renumbered, clipped to the window, focus and password facts', async () => {
  const f = fakeSpawn();
  const a = createAtspi({ spawn: f.spawn, env: {} });
  const s = await a.snapshot(WIN);
  assert.equal(s.ok, true);
  assert.deepEqual(f.requests[0], { id: 1, op: 'snapshot', pid: 123, title: 'Untitled - Editor', max: 300 });
  assert.deepEqual(s.nodes.map((n) => [n.n, n.role, n.name, n.rect]), [
    [1, 'push button', 'Save', { x: 110, y: 60, w: 60, h: 30 }],
    [2, 'password text', 'Password', { x: 110, y: 110, w: 200, h: 30 }],
    [3, 'text', 'Body', { x: 100, y: 150, w: 1000, h: 600 }],
  ]);
  assert.equal(s.nodes[1].password, true);
  assert.equal(s.focused, 3);
  assert.equal(s.passwordVisible, true);
  assert.deepEqual(s.passwordRects, [{ x: 110, y: 110, w: 200, h: 30 }]);
  assert.ok(!JSON.stringify(s).includes('hasText'), 'the client does not pass on extra fields');
  a.close();
});

test('snapshot: a missing app or a bad window gives ok:false, never throws', async () => {
  const f = fakeSpawn({ replies: { snapshot: { ok: false, error: 'LookupError: no accessible application for that process' } } });
  const a = createAtspi({ spawn: f.spawn, env: {} });
  const s = await a.snapshot(WIN);
  assert.equal(s.ok, false);
  assert.match(s.error, /no accessible application/);
  assert.equal((await a.snapshot({ pid: -1, title: '', rect: WIN.rect })).ok, false);
  assert.equal((await a.snapshot({ pid: 1, title: '', rect: { x: 0, y: 0, w: 0, h: 10 } })).ok, false);
  a.close();
});

test('elementAt: converts the layout point to window coordinates with the inset', async () => {
  const f = fakeSpawn();
  const a = createAtspi({ spawn: f.spawn, env: {} });
  const n = await a.elementAt(WIN, { x: 120, y: 70 });
  // no snapshot yet: one frame request first, then at with (120-100+20, 70-50+20)
  assert.deepEqual(f.requests.map((r) => r.op), ['frame', 'at']);
  assert.equal(f.requests[1].x, 40);
  assert.equal(f.requests[1].y, 40);
  assert.deepEqual(n.rect, { x: 110, y: 60, w: 60, h: 30 });
  assert.equal(n.name, 'Save');
  await a.elementAt(WIN, { x: 121, y: 70 });
  assert.equal(f.requests.filter((r) => r.op === 'frame').length, 1, 'inset cached');
  await assert.rejects(a.elementAt(WIN, { x: NaN, y: 1 }), (e) => e.code === 'INVALID_REQUEST');
  a.close();
});

test('doAction: ref checked, expect role and name sent, result passed back', async () => {
  const f = fakeSpawn();
  const a = createAtspi({ spawn: f.spawn, env: {} });
  const r = await a.doAction({ ref: '123:0:0.0', role: 'push button', name: 'Save' }, 0);
  assert.deepEqual(r, { action: 'click', done: true });
  assert.deepEqual(f.requests[0], { id: 1, op: 'action', ref: '123:0:0.0', index: 0, expect: { role: 'push button', name: 'Save' } });
  for (const bad of ['', '123', '1:2:3;rm', 'x:0:1', { ref: '1:0:"' }]) {
    await assert.rejects(a.doAction(bad, 0), (e) => e.code === 'INVALID_REQUEST');
  }
  await assert.rejects(a.doAction('1:0:0', 9), (e) => e.code === 'INVALID_REQUEST');
  a.close();
});

test('a hung sidecar times out and is restarted on the next call; startup failure rejects', async () => {
  const f = fakeSpawn({ silent: true });
  const a = createAtspi({ spawn: f.spawn, env: {}, timeoutMs: 20 });
  await assert.rejects(a.ping(), /timeout/);
  assert.equal(f.calls[0].child.killed, 'SIGKILL');
  await assert.rejects(a.ping(), /timeout/);
  assert.equal(f.calls.length, 2, 'a fresh sidecar');
  a.close();

  const g = fakeSpawn({ startupError: 'atspi unavailable: No module named gi' });
  const b = createAtspi({ spawn: g.spawn, env: {} });
  await assert.rejects(b.ping(), /No module named gi/);
  b.close();
});

test('sidecar: Python syntax check', { skip: !hasPy && 'no python3' }, () => {
  execFileSync(PY, ['-I', '-B', '-c', 'import sys; compile(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1], "exec")', SIDECAR_PATH]);
});

// A fake gi.repository.Atspi: a desktop with two apps; pid 123 has one frame.
const FAKE_BUS_PY = String.raw`
import sys, types, json, io, importlib.machinery, importlib.util
sys.dont_write_bytecode = True

class Ext:
    def __init__(s, x, y, w, h): s.x, s.y, s.width, s.height = x, y, w, h
class SS:
    def __init__(s, st): s.st = st
    def get_states(s): return list(s.st)
class Act:
    def __init__(s, names): s.names = list(names); s.done = []
    def get_n_actions(s): return len(s.names)
    def get_action_name(s, i): return s.names[i]
    def do_action(s, i): s.done.append(i); return True
class Txt:
    def __init__(s, n): s.n = n
    def get_character_count(s): return s.n
class Node:
    def __init__(s, role, name="", rect=(0, 0, 0, 0), states=("showing", "visible"), actions=None, text=None, children=(), pid=None):
        s.role, s.name, s.rect, s.st, s.children, s.pid = role, name, rect, states, list(children), pid
        s.act = Act(actions) if actions is not None else None
        s.txt = Txt(text) if text is not None else None
    def get_role_name(s): return s.role
    def get_name(s): return s.name
    def get_state_set(s): return SS(s.st)
    def get_extents(s, ct):
        assert ct == "WINDOW", ct
        return Ext(*s.rect)
    def get_action_iface(s): return s.act
    def get_text_iface(s): return s.txt
    def get_child_count(s): return len(s.children)
    def get_child_at_index(s, i): return s.children[i] if 0 <= i < len(s.children) else None
    def get_process_id(s): return s.pid

save = Node("push button", "Save", (30, 30, 60, 30), ("showing", "visible", "focusable", "enabled"), ["click"])
erase = Node("push button", "Erase disk", (100, 30, 60, 30), ("showing", "visible"), ["delete everything"])
pw = Node("password text", "Password", (30, 80, 200, 30), ("showing", "visible", "editable"), [], text=7)
body = Node("text", "Body", (20, 120, 1000, 600), ("showing", "visible", "editable", "focused"), [], text=1234)
hidden = Node("push button", "Hidden", (30, 700, 60, 30), ("visible",), ["click"])
panel = Node("panel", "", (0, 0, 1040, 840), ("showing", "visible"), None, children=[save, erase, pw, body, hidden])
frame = Node("frame", "Untitled - Editor", (0, 0, 1040, 840), ("showing", "visible", "active"), None, children=[panel])
other = Node("application", "other", pid=99, children=[Node("frame", "Secret", (0, 0, 10, 10), children=[Node("push button", "Other app", (1, 1, 5, 5), actions=["click"])])])
app = Node("application", "editor", pid=123, children=[frame])
desktop = Node("desktop frame", "main", children=[other, app])

fake = types.ModuleType("gi.repository.Atspi")
fake.CoordType = types.SimpleNamespace(WINDOW="WINDOW")
fake.get_desktop = lambda i: desktop
gi = types.ModuleType("gi")
gi.require_version = lambda *a: None
repo = types.ModuleType("gi.repository")
repo.Atspi = fake
gi.repository = repo
sys.modules["gi"], sys.modules["gi.repository"], sys.modules["gi.repository.Atspi"] = gi, repo, fake

loader = importlib.machinery.SourceFileLoader("hands_atspi", sys.argv[1])
spec = importlib.util.spec_from_loader("hands_atspi", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

reqs = [
    {"id": 1, "op": "ping"},
    {"id": 2, "op": "snapshot", "pid": 123, "title": "Untitled - Editor"},
    {"id": 3, "op": "at", "pid": 123, "title": "Untitled - Editor", "x": 40, "y": 40},
    {"id": 4, "op": "action", "ref": "123:0:0.0", "index": 0, "expect": {"role": "push button", "name": "Save"}},
    {"id": 5, "op": "action", "ref": "123:0:0.1", "index": 0, "expect": {"role": "push button", "name": "Erase disk"}},
    {"id": 6, "op": "action", "ref": "123:0:0.0", "index": 0, "expect": {"role": "push button", "name": "Open"}},
    {"id": 7, "op": "snapshot", "pid": 555, "title": ""},
    {"id": 8, "op": "nope"},
    {"id": 9, "op": "frame", "pid": 123, "title": "Untitled - Editor"},
    {"id": 10, "op": "action", "ref": "123:0:0.4", "index": 0, "expect": {"role": "push button", "name": "Hidden"}},
]
sys.stdin = io.StringIO("\n".join(json.dumps(r) for r in reqs) + "\nnot json\n")
out = io.StringIO()
sys.stdout = out
code = mod.main()
sys.stdout = sys.__stdout__
print(json.dumps({"code": code, "lines": [json.loads(l) for l in out.getvalue().splitlines()], "saveDone": save.act.done, "eraseDone": erase.act.done}))
`;

test('sidecar against a fake AT-SPI bus: snapshot, at, action allowlist, privacy', { skip: !hasPy && 'no python3' }, () => {
  const raw = execFileSync(PY, ['-I', '-B', '-c', FAKE_BUS_PY, SIDECAR_PATH], { encoding: 'utf8' });
  const { code, lines, saveDone, eraseDone } = JSON.parse(raw);
  assert.equal(code, 0);
  const by = Object.fromEntries(lines.filter((l) => l.id !== null).map((l) => [l.id, l]));
  assert.deepEqual(by[1], { version: 1, id: 1, ok: true });

  const snap = by[2];
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.frame, { w: 1040, h: 840 });
  assert.deepEqual(snap.nodes.map((n) => [n.n, n.role, n.name, n.ref]), [
    [1, 'push button', 'Save', '123:0:0.0'],
    [2, 'push button', 'Erase disk', '123:0:0.1'],
    [3, 'password text', 'Password', '123:0:0.2'],
    [4, 'text', 'Body', '123:0:0.3'],
  ], 'hidden nodes and the other app are not listed');
  assert.deepEqual(snap.nodes[0].rect, { x: 30, y: 30, w: 60, h: 30 });
  assert.deepEqual(snap.nodes[0].actions, ['click']);
  assert.equal(snap.focused, 4);
  assert.equal(snap.passwordVisible, true);
  assert.deepEqual(snap.passwordRects, [{ x: 30, y: 80, w: 200, h: 30 }]);
  assert.ok(!raw.includes('Other app') && !raw.includes('Secret'), 'nothing from another process');

  assert.equal(by[3].node.name, 'Save');
  assert.equal(by[3].node.ref, '123:0:0.0');
  assert.deepEqual(by[4], { action: 'click', done: true, id: 4, ok: true });
  assert.deepEqual(saveDone, [0]);
  assert.equal(by[5].ok, false);
  assert.match(by[5].error, /PermissionError: action not allowed/);
  assert.deepEqual(eraseDone, [], 'an action outside the allowlist never runs');
  assert.match(by[6].error, /element changed/);
  assert.match(by[7].error, /no accessible application/);
  assert.match(by[8].error, /unknown op/);
  assert.deepEqual(by[9].frame, { w: 1040, h: 840 });
  assert.match(by[10].error, /not showing/);
  assert.ok(lines.some((l) => l.id === null && l.ok === false), 'bad JSON is answered, the loop goes on');
});
