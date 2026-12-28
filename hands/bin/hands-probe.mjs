#!/usr/bin/env node
// hands-probe: read-only first look at demo Chrome (DESIGN.md §2 Lane 1, §9 H21 step 1).
// Prints the gate result, the page targets, the window map, and for one
// workspace the element list Hands would send and its token count.
//
// Read-only: no Input.*, no navigation, no title-nonce tie breaking, no
// screenshots. Usage: hands-probe [--workspace N] [--json] [--no-elements]

import { pathToFileURL } from 'node:url';
import { check as gateCheck } from '../lib/cdp/gate.mjs';
import { CdpClient } from '../lib/cdp/client.mjs';
import { mapWindows, pickTarget, hypr } from '../lib/cdp/windows.mjs';
import { snapshot, render, estimateTokens } from '../lib/cdp/snapshot.mjs';
import { frameOffset } from '../lib/cdp/coords.mjs';
import { loadAllowlist } from '../lib/connectors/odoo.mjs';
import { sensitiveFields } from '../lib/connectors/odoo-policy.mjs';

const USAGE = 'usage: hands-probe [--workspace N] [--json] [--no-elements]';

/**
 * @param {string[]} argv arguments after the script name
 * @returns {{workspace?: number, json: boolean, elements: boolean, help: boolean, error?: string}}
 */
export function parseArgs(argv) {
  const out = { json: false, elements: true, help: false };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === '--json') out.json = true;
    else if (a === '--no-elements') out.elements = false;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--workspace' || a.startsWith('--workspace=')) {
      const v = a.includes('=') ? a.slice(12) : argv[++k];
      if (!/^\d{1,2}$/.test(v ?? '')) return { ...out, error: '--workspace needs a number' };
      out.workspace = Number(v);
    } else return { ...out, error: `unknown argument ${a}` };
  }
  return out;
}

const pathOnly = (url) => {
  try {
    const u = new URL(url);
    return u.origin + u.pathname; // never the query or fragment
  } catch {
    return '';
  }
};

/**
 * Run the probe. Every dependency is injectable for tests.
 * @param {{workspace?: number, elements?: boolean}} opts
 * @param {{gate?: Function, connect?: Function, mapWindows?: Function, hypr?: Function,
 *          snapshot?: Function, now?: () => number, sensitive?: () => Iterable<string>}} [deps]
 * @returns {Promise<object>} report; `ok:false` with `stage` when it stopped early
 */
export async function runProbe(opts = {}, deps = {}) {
  const gate = deps.gate ?? gateCheck;
  const connect = deps.connect ?? ((url) => CdpClient.connect(url));
  const map = deps.mapWindows ?? mapWindows;
  const hyprFn = deps.hypr ?? hypr;
  const snap = deps.snapshot ?? snapshot;
  const now = deps.now ?? (() => performance.now());
  // The output reaches whoever runs the probe (often a Claude Code session, i.e. a
  // provider), so it is redacted exactly like what Hands sends (§8.6).
  const sensitiveOf = deps.sensitive ?? (() => sensitiveFields(loadAllowlist()));

  const g = await gate();
  const report = { ok: false, gate: g };
  if (!g.ok) return { ...report, stage: 'gate' };

  const client = await connect(g.wsUrl);
  try {
    const { targetInfos = [] } = await client.send('Target.getTargets');
    report.targets = targetInfos.filter((t) => t.type === 'page').map((t) => ({ targetId: t.targetId, title: t.title, url: pathOnly(t.url) }));
    const wmap = await map(client, { demoPid: g.pid, hypr: hyprFn });
    report.windows = wmap.windows.map((w) => ({ ...w, url: w.url && pathOnly(w.url) }));

    let active;
    try {
      active = (await hyprFn('activeworkspace'))?.id;
    } catch {
      active = undefined;
    }
    const ws = opts.workspace ?? active;
    report.workspace = ws;
    const pick = pickTarget(wmap, { workspace: ws, activeWorkspace: active, requireVisible: false });
    if (!pick.ok) return { ...report, stage: 'pick', pick };

    const session = await client.attach(pick.window.targetId);
    try {
      const t0 = now();
      let sensitive;
      try {
        sensitive = sensitiveOf();
      } catch {
        // No allowlist: print counts only, never element text.
        sensitive = null;
      }
      const s = await snap(session, { viewportOnly: true, sensitive: sensitive ?? [] });
      const ms = Math.round(now() - t0);
      const text = render(s);
      report.page = {
        url: pathOnly(s.url),
        title: s.title,
        login: s.login,
        canvas: s.canvas,
        elements: s.elements.length,
        tokens: estimateTokens(text),
        ms,
        offset: frameOffset(s.frame.metrics, pick.window),
        metrics: s.frame.metrics,
      };
      if (opts.elements !== false && sensitive) report.text = text;
      if (!sensitive) report.note = 'allowlist unreadable: element text withheld';
    } finally {
      await session.detach().catch(() => {});
    }
    report.ok = true;
    return report;
  } finally {
    client.close();
  }
}

/**
 * Human-readable report.
 * @param {object} r report from runProbe
 * @returns {string}
 */
export function formatReport(r) {
  const out = [];
  const g = r.gate;
  out.push(g.ok ? `gate: OK port ${g.port} pid ${g.pid}` : `gate: FAIL ${g.reason}`);
  if (r.targets) out.push(`targets: ${r.targets.length} page`);
  for (const w of r.windows ?? []) {
    const m = w.targetId ? `-> ${w.url || w.targetId}` : w.ambiguous ? '(ambiguous)' : '(unmapped)';
    out.push(`  ws${w.workspace} ${w.slot ?? '-'} ${JSON.stringify(w.title)} ${m}`);
  }
  if (r.pick && !r.pick.ok) out.push(`workspace ${r.workspace ?? '?'}: ${r.pick.code} ${r.pick.reason}`);
  if (r.page) {
    const p = r.page;
    out.push(`ws${r.workspace} ${p.url}  elements ${p.elements}  tokens ~${p.tokens}  ${p.ms} ms${p.login ? '  login page' : ''}${p.canvas ? '  canvas' : ''}`);
    out.push(`offset: titlebar ${Math.round(p.offset.offY)} px  side ${Math.round(p.offset.offX)} px  zoom ${p.offset.zoom}  vv ${p.metrics.vs}`);
  }
  if (r.text) out.push('', r.text);
  return out.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.error) {
    if (args.error) process.stderr.write(args.error + '\n');
    process.stderr.write(USAGE + '\n');
    process.exit(args.help ? 0 : 2);
  }
  try {
    const r = await runProbe(args);
    process.stdout.write((args.json ? JSON.stringify(r, null, 2) : formatReport(r)) + '\n');
    process.exit(r.ok ? 0 : 1);
  } catch (e) {
    process.stderr.write(`hands-probe: ${e?.code ?? e?.name ?? 'error'}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
