#!/usr/bin/env node
// hands: the Maslow Hands engine and its command line (DESIGN.md §2 Lane 6).
//
//   hands serve                         run the engine (maslow-hands.service); a packaged desktop
//                                       engine exits 75 to be restarted after a package upgrade
//   hands status                        engine status as JSON
//   hands start "<goal>" [--mode guide|do|dry_run] [--watch] [--typed]
//                                       --typed: a goal typed at this screen (wave 3 §6), never a voice start
//   hands steer "<text>" [RUN]          add an instruction to the running task (wave 3 §1.6)
//   hands stop [RUN]                    stop the active run (or RUN)
//   hands watch                         print run events as JSON lines
//   hands mcp                           stdio MCP server for outside clients
//   hands connections [--json]          the one list of outside servers (Maslow Connect's, then
//                                       Hands' own Canva and Miro) as JSON; no engine needed
//   hands probe [args]                  read-only Chrome probe (bin/hands-probe.mjs)
//   hands answer RUN CONFIRM allow|cancel   dev only (HANDS_DEV=1 engine, dry_run settings)
//
// Use bin/hands (sh), which pins Node 26 and caps its heap.

import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MODES, RUN_ID_RE, CONFIRM_ID_RE, STEER_MAX_CHARS } from '../lib/protocol.mjs';
import { socketPath } from '../lib/paths.mjs';
import { request, stream } from '../lib/server/socket.mjs';

const USAGE = `usage: hands serve | status | start "<goal>" [--mode guide|do|dry_run] [--watch] [--typed]
             | steer "<text>" [RUN] | stop [RUN] | watch | mcp | connections | probe [args]`;
const DEV_USAGE = '       hands answer RUN CONFIRM allow|cancel   (HANDS_DEV=1, dry_run only)';
const END_TYPES = new Set(['done', 'failed', 'stopped']);

/**
 * Parse the command line (after `hands`).
 * @param {string[]} argv
 * @param {{dev?:boolean}} [o]
 * @returns {{cmd:string, goal?:string, mode?:string, watch?:boolean, typed?:boolean, text?:string, run?:string,
 *            confirm?:string, allow?:boolean, rest?:string[]} | {error:string}}
 */
export function parseArgs(argv, { dev = false } = {}) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'serve':
    case 'status':
    case 'watch':
    case 'mcp':
      return rest.length ? { error: `${cmd} takes no arguments` } : { cmd };
    case 'connections':
      return rest.length && !(rest.length === 1 && rest[0] === '--json') ? { error: 'connections takes only --json' } : { cmd };
    case 'probe':
      return { cmd, rest };
    case 'start': {
      let goal;
      let mode = 'guide';
      let watch = false;
      let typed = false;
      for (let k = 0; k < rest.length; k++) {
        const a = rest[k];
        if (a === '--watch') watch = true;
        else if (a === '--typed') typed = true;
        else if (a === '--mode' || a.startsWith('--mode=')) {
          mode = a.includes('=') ? a.slice(7) : rest[++k];
          if (!MODES.includes(mode)) return { error: `--mode must be one of ${MODES.join('|')}` };
        } else if (goal === undefined && !a.startsWith('--')) goal = a;
        else return { error: `unknown argument ${a}` };
      }
      if (!goal || !goal.trim()) return { error: 'start needs a goal' };
      return { cmd, goal, mode, watch, typed };
    }
    case 'steer': {
      const [text, id, ...more] = rest;
      if (more.length || typeof text !== 'string' || !text.trim()) return { error: 'steer "<text>" [RUN]' };
      if (text.trim().length > STEER_MAX_CHARS) return { error: `steer text is at most ${STEER_MAX_CHARS} characters` };
      if (id !== undefined && !RUN_ID_RE.test(id)) return { error: 'steer takes one run id' };
      return { cmd, text: text.trim(), run: id };
    }
    case 'stop':
      if (rest.length > 1 || (rest[0] && !RUN_ID_RE.test(rest[0]))) return { error: 'stop takes one run id' };
      return { cmd, run: rest[0] };
    case 'answer': {
      if (!dev) return { error: 'answer is a development command (HANDS_DEV=1)' };
      const [run, confirm, word] = rest;
      if (rest.length !== 3 || !RUN_ID_RE.test(run) || !CONFIRM_ID_RE.test(confirm) || !['allow', 'cancel'].includes(word)) {
        return { error: 'answer RUN CONFIRM allow|cancel' };
      }
      return { cmd, run, confirm, allow: word === 'allow' };
    }
    default:
      return { error: cmd ? `unknown command ${cmd}` : 'no command' };
  }
}

const print = (o) => process.stdout.write(JSON.stringify(o) + '\n');

/** Run one parsed command. Resolves with the exit code. */
export async function run(args, { env = process.env } = {}) {
  const path = socketPath(env);
  const call = async (req) => {
    const r = await request(req, { path });
    print(r.ok ? r.result : { error: r.error });
    return r;
  };
  switch (args.cmd) {
    case 'serve': {
      // 2026-12-25: a packaged desktop engine restarts itself on a package upgrade (between runs).
      // The install's stamp is taken first, before the engine code is imported, so an upgrade
      // that lands while the engine is starting still counts as one.
      const { startInstallWatch, installStamp } = await import('../lib/server/install-watch.mjs');
      const { handsRoot } = await import('../lib/paths.mjs');
      const started = installStamp(handsRoot());
      const { createEngine } = await import('../lib/engine.mjs');
      const engine = createEngine({ env });
      await engine.start();
      let quitting = null;
      const quit = (code = 0) => (quitting ??= engine.stop().finally(() => process.exit(code)));
      process.once('SIGTERM', () => quit(0));
      process.once('SIGINT', () => quit(0));
      const { info } = await import('../lib/log.mjs');
      startInstallWatch({ engine, exit: (code) => quit(code), started, log: { info } });
      return new Promise(() => {}); // runs until a signal (or an upgrade)
    }
    case 'status':
      return (await call({ op: 'status' })).ok ? 0 : 1;
    case 'start': {
      const origin = args.typed ? { by: 'typed', surface: 'cli' } : { by: 'cli' };
      const r = await call({ op: 'start', goal: args.goal, mode: args.mode, target: 'demo', origin });
      if (!r.ok) return 1;
      return args.watch ? follow({ op: 'subscribe', run: r.result.run }, path) : 0;
    }
    case 'steer': {
      let id = args.run;
      if (!id) {
        const s = await request({ op: 'status' }, { path });
        id = s.ok ? s.result?.run?.id : undefined;
        if (!id) {
          print({ error: s.ok ? { code: 'NO_RUN', message: 'no active run' } : s.error });
          return 1;
        }
      }
      return (await call({ op: 'steer', run: id, text: args.text, by: 'cli' })).ok ? 0 : 1;
    }
    case 'stop': {
      let id = args.run;
      if (!id) {
        const s = await request({ op: 'status' }, { path });
        id = s.ok ? s.result?.run?.id : undefined;
        if (!id) {
          print({ error: s.ok ? { code: 'NO_RUN', message: 'no active run' } : s.error });
          return 1;
        }
      }
      return (await call({ op: 'stop', run: id, by: 'cli' })).ok ? 0 : 1;
    }
    case 'watch':
      return follow({ op: 'subscribe', run: '*' }, path, { forever: true });
    case 'mcp': {
      const { main } = await import('../lib/mcp.mjs');
      main({ env });
      return new Promise(() => {});
    }
    case 'connections': {
      // connections v1 (lib/connect/connect.mjs): read only; Connect's list through its trusted binary
      const { readConnectList, mergedConnections, connectState } = await import('../lib/connect/connect.mjs');
      const { load, providerFor } = await import('../lib/settings.mjs');
      const { loadCatalog } = await import('../lib/mcpc/catalog.mjs');
      const { accountTierOk } = await import('../lib/risk/floor.mjs');
      const s = load({ env });
      let catalog = null;
      try {
        catalog = loadCatalog();
      } catch { /* no catalog: Connect's rows only */ }
      const servers = Array.isArray(s.settings?.mcpServers) ? s.settings.mcpServers : [];
      // the owner's brain decides whether Connect tools are offered at all (risk/policy ACCOUNT_TIER;
      // owner 2026-12-27: a paid or local brain, or the owner's Claude Code plan on the desktop)
      const tierOk = accountTierOk(providerFor(s.settings, 'owner'), { audience: 'owner', profile: s.settings?.profile });
      print(mergedConnections({ connect: await readConnectList(), catalog, servers, profile: s.settings?.profile, state: connectState(), tierOk }));
      return 0;
    }
    case 'probe': {
      const script = fileURLToPath(new URL('./hands-probe.mjs', import.meta.url));
      return new Promise((resolve) => {
        const p = spawn(process.execPath, [script, ...args.rest], { stdio: 'inherit', env });
        p.on('exit', (code) => resolve(code ?? 1));
      });
    }
    case 'answer':
      return (await call({ op: 'answer', run: args.run, confirm: args.confirm, allow: args.allow, by: 'cli' })).ok ? 0 : 1;
    default:
      return 2;
  }
}

/** Print events of a subscription until the run ends (or forever). */
function follow(req, path, { forever = false } = {}) {
  return new Promise((resolve) => {
    let code = 0;
    const s = stream(req, {
      path,
      onMessage: (m) => {
        if (typeof m.ok === 'boolean' && !m.ok) {
          print({ error: m.error });
          code = 1;
          s.close();
          return;
        }
        if (m.type) print(m);
        if (!forever && END_TYPES.has(m.type)) {
          code = m.type === 'done' ? 0 : 1;
          s.close();
        }
      },
      onClose: () => resolve(code),
    });
  });
}

async function main() {
  const dev = process.env.HANDS_DEV === '1';
  const args = parseArgs(process.argv.slice(2), { dev });
  if (args.error) {
    process.stderr.write(`hands: ${args.error}\n${USAGE}\n${dev ? DEV_USAGE + '\n' : ''}`);
    process.exit(2);
  }
  try {
    process.exitCode = await run(args);
  } catch (e) {
    // A too-long socket path names itself; other errors print their code only.
    process.stderr.write(`hands: ${e?.code === 'SOCKET_PATH_TOO_LONG' ? e.message : e?.code ?? e?.name ?? 'error'}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
