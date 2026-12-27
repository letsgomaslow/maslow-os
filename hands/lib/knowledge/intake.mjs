// Knowledge intake (2026-12-26, owner: the knowledge base is core): a web page or a file the owner
// chose becomes one Markdown file in the device's knowledge folders, then the index is rebuilt.
//
//   ${XDG_DATA_HOME:-~/.local/share}/maslow-hands/kb/
//     notes/<slug>.md, references/<slug>.md     what was added (front matter title/source/fetched)
//     intake.json                               0600 {v:1, items:[{slug, kind, file, title, source, addedAt}]}
//
// A page is fetched over https only: every redirect must stay on https, the body is capped at
// MAX_FETCH_BYTES, and a literal private or loopback host is refused. 2026-12-26 review: a name is
// resolved first and refused when any address it has is private or loopback (127.0.0.1.nip.io,
// localtest.me), and the connection is pinned to the address that was checked (pinnedFetch), so a
// name cannot change its answer between the check and the connect. A page is only ever a note or a
// reference (URL_KINDS): never a policy or procedure, whose hits label Allow cards. A file that
// is a symlink, or whose real path is in a secret folder or the Hands state, is refused. HTML becomes Markdown with a
// small converter (htmlToMarkdown): scripts, styles, navigation, headers, footers and forms are
// dropped; <main> or <article> is kept when the page has one. A PDF becomes text with
// `pdftotext -layout`. Nothing here runs inside a run: bin/hands-kb is the only caller.

import * as nodeFs from 'node:fs';
import { execFile as nodeExecFile } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { stateDir } from '../paths.mjs';
import { SECRET_DIRS } from '../desktop/commands.mjs';
import { join, basename, extname, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { safeText } from '../log.mjs';
import { isPrivateHost } from '../settings.mjs';
import { isLoopbackHost } from '../risk/floor.mjs';
import { kbDataDir, KB_DIR_NAMES, MAX_FILE_BYTES } from './kb.mjs';

/** The kinds intake writes, and the default. */
export const INTAKE_KINDS = Object.freeze(['note', 'reference', 'procedure', 'policy']);
export const DEFAULT_INTAKE_KIND = 'note';
/** What a fetched page may become (a page is never a policy or a procedure). */
export const URL_KINDS = Object.freeze(['note', 'reference']);
/** Largest page body read. */
export const MAX_FETCH_BYTES = 5 * 1024 * 1024;
/** Largest PDF taken. */
export const MAX_PDF_BYTES = 50 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
export const FETCH_TIMEOUT_MS = 30_000;
export const PDF_TIMEOUT_MS = 90_000;
export const MAX_ITEMS = 2000;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const TITLE_MAX = 160;
const TEXT_EXTS = ['.md', '.markdown', '.txt', '.rst'];

export class IntakeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new IntakeError(code, message);
};

// ---------------------------------------------------------------- HTML → Markdown

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™',
  middot: '·', bull: '•', deg: '°', euro: '€', pound: '£', times: '×', larr: '←', rarr: '→', shy: '' };

/** HTML entities as characters (named: the common ones; numeric: all but controls). */
export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});?/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(n) || n > 0x10ffff || (n < 32 && n !== 9 && n !== 10) || (n >= 0xd800 && n <= 0xdfff)) return ' ';
      return String.fromCodePoint(n);
    }
    const v = NAMED[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

/** Elements dropped with everything inside them. */
const DROP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'math', 'iframe', 'object', 'canvas', 'nav',
  'header', 'footer', 'aside', 'form', 'button', 'select', 'textarea', 'dialog', 'head', 'video', 'audio', 'picture']);
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'figure', 'figcaption', 'address', 'details', 'summary',
  'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'caption', 'center', 'body', 'html', 'hgroup', 'fieldset']);

function attr(attrs, name) {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(attrs);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '') : null;
}

/** An http(s) address for a link, resolved against the page; null for anything else (javascript:, data:, #). */
function linkUrl(href, base) {
  if (!href || href.startsWith('#')) return null;
  try {
    const u = new URL(href, base);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * HTML as Markdown: headings, paragraphs, lists, links, emphasis, code, quotes and table rows.
 * Robust rather than exact: unknown tags are ignored, broken nesting is tolerated.
 * @param {string} html
 * @param {{base?:string}} [o]  the page address, for relative links
 * @returns {{title:string, markdown:string}}
 */
export function htmlToMarkdown(html, { base } = {}) {
  let src = String(html ?? '').replace(/\r\n?/g, '\n');
  const tm = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  let title = tm ? cleanLine(decodeEntities(tm[1].replace(/<[^>]*>/g, ''))) : '';
  src = src.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<!doctype[^>]*>/gi, '');
  // the page's own content when it says where that is
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(src) ?? /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(src)
    ?? /<div\b[^>]*\brole\s*=\s*["']?main\b[^>]*>([\s\S]*)/i.exec(src);
  // a header inside the page's own content is its title block, kept; elsewhere it is site chrome
  let dropped = DROP;
  if (main && main[1].replace(/<[^>]*>/g, '').trim().length > 200) {
    src = main[1];
    dropped = new Set([...DROP].filter((t) => t !== 'header'));
  }

  const out = [];
  let line = '';
  let drop = 0;
  const dropStack = [];
  let pre = 0;
  const lists = [];
  let quote = 0;
  let link = null; // {href, start}
  let cells = null;
  const prefix = () => `${'> '.repeat(quote)}`;
  const flush = () => {
    // a nested list item keeps its indent; other leading space is noise from the markup
    const ind = pre ? '' : /^( +)(?:-|\d+\.) /.exec(line)?.[1] ?? '';
    const t = pre ? line : ind + line.replace(/[ \t]+/g, ' ').trim();
    if (t) out.push(prefix() + t);
    line = '';
  };
  const blank = () => {
    flush();
    if (out.length && out[out.length - 1] !== '') out.push('');
  };
  const text = (t) => {
    if (drop) return;
    const d = decodeEntities(t);
    if (pre) {
      const parts = d.split('\n');
      parts.forEach((p, i) => {
        if (i > 0) {
          out.push(line);
          line = '';
        }
        line += p;
      });
      return;
    }
    line += d.replace(/\s+/g, ' ');
  };

  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let at = 0;
  let m;
  while ((m = tagRe.exec(src))) {
    text(src.slice(at, m.index));
    at = tagRe.lastIndex;
    const close = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] ?? '';
    if (dropped.has(tag)) {
      if (close) {
        const i = dropStack.lastIndexOf(tag);
        if (i >= 0) {
          dropStack.length = i;
          drop = dropStack.length;
        }
      } else if (!/\/\s*$/.test(attrs)) {
        dropStack.push(tag);
        drop = dropStack.length;
      }
      continue;
    }
    if (drop) continue;
    if (/^h[1-6]$/.test(tag)) {
      if (close) {
        const t = line.replace(/\s+/g, ' ').trim();
        line = '';
        if (t) out.push(`${'#'.repeat(Number(tag[1]))} ${t.replace(/^#+\s*/, '')}`, '');
      } else blank();
      continue;
    }
    switch (tag) {
      case 'br':
        if (pre) text('\n');
        else flush();
        break;
      case 'hr':
        blank();
        out.push('---', '');
        break;
      case 'pre':
        if (close) {
          if (pre) {
            out.push(line);
            line = '';
            out.push('```', '');
            pre = 0;
          }
        } else {
          blank();
          out.push('```');
          pre = 1;
        }
        break;
      case 'code':
        if (!pre) line += '`';
        break;
      case 'strong':
      case 'b':
        line += '**';
        break;
      case 'em':
      case 'i':
        line += '_';
        break;
      case 'blockquote':
        blank();
        quote = close ? Math.max(0, quote - 1) : quote + 1;
        break;
      case 'ul':
      case 'ol':
        if (close) lists.pop();
        else lists.push({ ordered: tag === 'ol', n: 0 });
        // a list inside a list item continues it; the outermost one is its own paragraph
        if (lists.length > (close ? 0 : 1)) flush();
        else blank();
        break;
      case 'li':
        if (close) flush();
        else {
          flush();
          const l = lists[lists.length - 1];
          const depth = Math.max(0, lists.length - 1);
          line = `${'  '.repeat(depth)}${l?.ordered ? `${++l.n}.` : '-'} `;
        }
        break;
      case 'a':
        if (close) {
          if (link && line.length >= link.start) {
            const label = line.slice(link.start).replace(/\s+/g, ' ').trim();
            line = line.slice(0, link.start) + (label && link.href ? `[${label.replace(/[[\]]/g, '')}](${link.href})` : label);
            link = null;
          }
        } else {
          const href = linkUrl(attr(attrs, 'href'), base);
          link = href ? { href, start: line.length } : null;
        }
        break;
      case 'img': {
        const alt = cleanLine(attr(attrs, 'alt') ?? '');
        if (alt) line += ` ${alt} `;
        break;
      }
      case 'tr':
        if (close) {
          if (cells) {
            const row = cells.concat(line.replace(/\s+/g, ' ').trim()).filter((c) => c !== '');
            line = '';
            if (row.length) out.push(prefix() + row.join(' | '));
          }
          cells = null;
        } else {
          flush();
          cells = [];
        }
        break;
      case 'td':
      case 'th':
        if (!close && cells) {
          const c = line.replace(/\s+/g, ' ').trim();
          if (c || cells.length) cells.push(c);
          line = '';
        }
        break;
      default:
        // other block elements end the paragraph (not inside a table row); inline and void ones add nothing
        if (BLOCK.has(tag) && !cells) blank();
    }
  }
  text(src.slice(at));
  if (pre) {
    out.push(line, '```');
    line = '';
  }
  flush();
  // a page without a <title>: its first heading
  if (!title) title = cleanLine((out.find((l) => /^#{1,6} /.test(l)) ?? '').replace(/^#+\s*/, ''));
  const markdown = out.join('\n').replace(/\*\*\s*\*\*/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return { title: cap(title, TITLE_MAX), markdown };
}

function cleanLine(s) {
  return String(s ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function cap(s, n) {
  const a = Array.from(s);
  return a.length <= n ? s : `${a.slice(0, n - 1).join('').trimEnd()}…`;
}

// ---------------------------------------------------------------- fetch

/**
 * One page over https: redirects followed by hand (at most MAX_REDIRECTS, each to https), the body
 * read up to `max` bytes (more is refused, never cut), a 30 s limit for the whole fetch.
 * @param {string} url
 * @param {{fetch?:typeof fetch, max?:number, timeoutMs?:number}} [o]
 * @returns {Promise<{url:string, type:string, text:string}>}
 */
export async function fetchPage(url, { fetch: f = pinnedFetch, max = MAX_FETCH_BYTES, timeoutMs = FETCH_TIMEOUT_MS, lookup = dnsLookup } = {}) {
  let u = httpsUrl(url);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; ; hop++) {
    // every hop's name is resolved and checked (pinnedFetch connects to the address checked here again)
    await publicAddress(u.hostname, { lookup });
    let res;
    try {
      res = await f(u.href, { redirect: 'manual', signal, lookup, headers: { accept: 'text/html,text/plain,text/markdown;q=0.9,*/*;q=0.1', 'user-agent': 'MaslowHands-kb/1' } });
    } catch (e) {
      if (e instanceof IntakeError) throw e;
      fail('FETCH_FAILED', `could not fetch the page (${safeText(e?.cause?.code ?? e?.name ?? 'error', 30)})`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      try { await res.body?.cancel?.(); } catch { /* nothing to drop */ }
      if (!loc) fail('FETCH_FAILED', `redirect without a location (${res.status})`);
      if (hop + 1 > MAX_REDIRECTS) fail('TOO_MANY_REDIRECTS', 'too many redirects');
      let next;
      try {
        next = new URL(loc, u);
      } catch {
        fail('BAD_REDIRECT', 'the page redirects to a bad address');
      }
      if (next.protocol !== 'https:') fail('NOT_HTTPS', 'the page redirects away from https');
      u = httpsUrl(next.href);
      continue;
    }
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch { /* nothing to drop */ }
      fail('HTTP_ERROR', `the site answered ${res.status}`);
    }
    const type = String(res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (type && !/^(text\/(html|plain|markdown|x-markdown)|application\/xhtml\+xml)$/.test(type)) {
      try { await res.body?.cancel?.(); } catch { /* nothing to drop */ }
      fail('UNSUPPORTED_TYPE', `not a web page (${safeText(type, 40)})`);
    }
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > max) {
      try { await res.body?.cancel?.(); } catch { /* nothing to drop */ }
      fail('TOO_LARGE', 'the page is too large');
    }
    const buf = await readCapped(res, max);
    return { url: u.href, type: type || 'text/html', text: new TextDecoder('utf-8', { fatal: false }).decode(buf) };
  }
}

async function readCapped(res, max) {
  if (!res.body?.getReader) {
    const b = Buffer.from(await res.arrayBuffer());
    if (b.length > max) fail('TOO_LARGE', 'the page is too large');
    return b;
  }
  const reader = res.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      try { await reader.cancel(); } catch { /* gone */ }
      fail('TOO_LARGE', 'the page is too large');
    }
    parts.push(value);
  }
  return Buffer.concat(parts.map((p) => Buffer.from(p)));
}

/** A private, loopback, link-local or unspecified address (v4 or v6, mapped included). */
export function privateAddress(ip) {
  const a = String(ip ?? '').toLowerCase();
  if (!isIP(a)) return true;
  // isPrivateHost counts every ::ffff: mapped address; multicast and broadcast are never a page
  return isLoopbackHost(a) || isPrivateHost(a) || /^(22[4-9]|2[3-5]\d)\./.test(a) || a.startsWith('ff');
}

/**
 * Resolve a host name and refuse it when any of its addresses is private or loopback.
 * @returns {Promise<{address:string, family:number}>} the first address (what pinnedFetch connects to)
 * @throws {IntakeError} PRIVATE_HOST, FETCH_FAILED
 */
export function publicAddress(hostname, { lookup = dnsLookup } = {}) {
  const host = String(hostname ?? '').replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    lookup(host, { all: true, verbatim: true }, (err, list) => {
      if (err || !Array.isArray(list) || !list.length) {
        reject(new IntakeError('FETCH_FAILED', `could not find ${safeText(host, 60)}`));
        return;
      }
      if (list.some((x) => privateAddress(x?.address))) {
        reject(new IntakeError('PRIVATE_HOST', 'local and private addresses are refused'));
        return;
      }
      resolve({ address: list[0].address, family: list[0].family });
    });
  });
}

/**
 * fetch() for intake, over node:https with a lookup that checks the address again at connect time,
 * so the socket goes to an address publicAddress accepted (no DNS rebinding in between). Redirects
 * are never followed here (fetchPage follows them by hand). Returns a WHATWG Response.
 */
export function pinnedFetch(href, { signal, headers = {}, lookup = dnsLookup } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(href);
    const pinned = (host, opts, cb) => {
      publicAddress(host, { lookup }).then((a) => {
        if (opts?.all) cb(null, [{ address: a.address, family: a.family }]);
        else cb(null, a.address, a.family);
      }, (e) => cb(e));
    };
    const req = httpsRequest(u, { method: 'GET', headers, lookup: pinned, signal }, (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 599) {
        res.resume();
        reject(new IntakeError('FETCH_FAILED', `the site answered ${status}`));
        return;
      }
      const body = status === 204 || status === 304 ? null : Readable.toWeb(res);
      resolve(new Response(body, { status, headers: h }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A URL Hands may fetch: https, a host name, no user:password@, not a literal private or loopback host. */
export function httpsUrl(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    fail('BAD_URL', 'not a web address');
  }
  if (u.protocol !== 'https:') fail('NOT_HTTPS', 'only https addresses are fetched');
  if (!u.hostname) fail('BAD_URL', 'not a web address');
  if (u.username || u.password) fail('BAD_URL', 'an address with a user name or password is refused');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || isLoopbackHost(host) || isPrivateHost(host)) fail('PRIVATE_HOST', 'local and private addresses are refused');
  return u;
}

// ---------------------------------------------------------------- PDF

/**
 * A PDF as text through `pdftotext -layout` (poppler). Page breaks become blank lines.
 * @returns {Promise<string>}
 * @throws {IntakeError} PDFTOTEXT_MISSING, PDF_FAILED
 */
export function pdfText(path, { execFile = nodeExecFile, timeoutMs = PDF_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile('pdftotext', ['-layout', '-enc', 'UTF-8', '--', path, '-'], { timeout: timeoutMs, maxBuffer: 4 * MAX_FILE_BYTES, encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        if (err.code === 'ENOENT') reject(new IntakeError('PDFTOTEXT_MISSING', 'pdftotext is not installed'));
        else reject(new IntakeError('PDF_FAILED', `pdftotext could not read it (${safeText(err.code ?? err.signal ?? 'error', 20)})`));
        return;
      }
      resolve(String(stdout));
    });
  });
}

/** pdftotext text as Markdown: trailing spaces off, page breaks and runs of blank lines as one blank line, no line read as markup. */
export function pdfMarkdown(text) {
  return String(text).replace(/\r\n?/g, '\n').replace(/\f/g, '\n\n').split('\n')
    .map((l) => l.replace(/[ \t]+$/, '').replace(/^(\s*)(#|>|---|```|~~~|=+\s*$)/, '$1\\$2'))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------- the store

/** Whether a file's real path is in a secret folder (desktop/commands SECRET_DIRS) or the Hands state. */
function secretPlace(fs, path, env) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const file = real(path);
  const home = env.HOME;
  const places = [...(home ? SECRET_DIRS.map((d) => `${home}/${d}`) : []), stateDir(env), '/root'];
  return places.some((p) => {
    const r = real(p);
    return file === r || file.startsWith(`${r}/`) || file === p || file.startsWith(`${p}/`);
  });
}

/** A file name from a title or address: lower-case words joined by dashes, at most 60 characters. */
export function slugify(s) {
  const t = String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return t || 'item';
}

/**
 * The intake store over the device's knowledge folders.
 * @param {{env?:object, fs?:typeof nodeFs, clock?:{now():number}, root?:string}} [o]
 */
export function createIntake({ env = process.env, fs = nodeFs, clock = Date, root = kbDataDir(env) } = {}) {
  const manifest = join(root, 'intake.json');
  const nowIso = () => new Date(clock.now()).toISOString();

  function read() {
    try {
      const j = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (j?.v === 1 && Array.isArray(j.items)) return j.items.filter((x) => x && SLUG_RE.test(x.slug) && INTAKE_KINDS.includes(x.kind));
    } catch { /* none yet, or broken: start again */ }
    return [];
  }
  function write(items) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const tmp = `${manifest}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ v: 1, items })}\n`, { mode: 0o600 });
    fs.renameSync(tmp, manifest);
  }
  const dirOf = (kind) => join(root, KB_DIR_NAMES[kind]);
  const exists = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  function freeSlug(base, items, kind, ext) {
    const taken = new Set(items.map((x) => x.slug));
    for (let i = 1; i < 1000; i++) {
      const s = i === 1 ? base : `${base.slice(0, 60)}-${i}`;
      if (!taken.has(s) && !exists(join(dirOf(kind), `${s}${ext}`))) return s;
    }
    return fail('FULL', 'no free name');
  }
  function put({ kind, title, source, body, ext = '.md', front = true, stampKey = 'fetched' }) {
    if (!INTAKE_KINDS.includes(kind)) fail('BAD_KIND', `kind must be one of ${INTAKE_KINDS.join(', ')}`);
    const items = read();
    if (items.length >= MAX_ITEMS) fail('FULL', `at most ${MAX_ITEMS} items`);
    const slug = freeSlug(slugify(title || source), items, kind, ext);
    const at = nowIso();
    const head = front ? `---\ntitle: ${JSON.stringify(title || slug)}\nsource: ${JSON.stringify(source)}\n${stampKey}: ${at}\n---\n\n` : '';
    const content = `${head}${body.trim()}\n`;
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) fail('TOO_LARGE', 'the text is too large to index (2 MB)');
    const dir = dirOf(kind);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${slug}${ext}`);
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, file);
    const item = { slug, kind, file, title: title || slug, source, addedAt: at };
    write([...items, item]);
    return item;
  }

  return {
    root,
    /** Fetch an https page and keep it as Markdown. */
    async addUrl(url, { kind = DEFAULT_INTAKE_KIND, fetch: f, lookup } = {}) {
      // a web page is the person's note or reference, never a policy or procedure (review #7)
      if (!URL_KINDS.includes(kind)) fail('BAD_KIND', `a web page is kept as ${URL_KINDS.join(' or ')}`);
      const page = await fetchPage(url, { ...(f ? { fetch: f } : {}), ...(lookup ? { lookup } : {}) });
      let title;
      let body;
      if (page.type === 'text/html' || page.type === 'application/xhtml+xml') {
        ({ title, markdown: body } = htmlToMarkdown(page.text, { base: page.url }));
      } else {
        body = page.text;
        title = cleanLine(body.split('\n').find((l) => l.trim()) ?? '').replace(/^#+\s*/, '').slice(0, 100);
      }
      if (!body.trim()) fail('EMPTY', 'the page has no text');
      const u = new URL(page.url);
      return put({ kind, title: title || cleanLine(`${u.hostname}${u.pathname}`), source: page.url, body });
    },
    /** Copy a Markdown, text or reStructuredText file in; a PDF goes through pdftotext. */
    async addFile(path, { kind = DEFAULT_INTAKE_KIND, execFile } = {}) {
      let st;
      try {
        st = fs.lstatSync(path);
      } catch {
        fail('NOT_FOUND', 'no such file');
      }
      // review #7: never through a link, and never out of a secret folder (or one reached by a link)
      if (st.isSymbolicLink()) fail('SYMLINK', 'a link is refused; add the file itself');
      if (!st.isFile()) fail('NOT_A_FILE', 'not a file');
      if (secretPlace(fs, path, env)) fail('SECRET_PATH', 'that folder holds keys or Hands state and is never read');
      const ext = extname(path).toLowerCase();
      const name = basename(path, extname(path));
      const nameTitle = cleanLine(name.replace(/[-_]+/g, ' '));
      if (ext === '.pdf') {
        if (st.size > MAX_PDF_BYTES) fail('TOO_LARGE', 'the PDF is too large (50 MB)');
        const md = pdfMarkdown(await pdfText(path, { execFile }));
        if (!md.trim()) fail('EMPTY', 'the PDF has no text (a scan?)');
        const first = cleanLine(md.split('\n').find((l) => l.trim()) ?? '').replace(/^\\/, '');
        const title = first && first.length <= 100 ? first : nameTitle;
        return put({ kind, title, source: path, body: md, stampKey: 'added' });
      }
      if (!TEXT_EXTS.includes(ext)) fail('UNSUPPORTED_TYPE', 'only .md, .txt, .rst and .pdf files are taken');
      if (st.size > MAX_FILE_BYTES) fail('TOO_LARGE', 'the file is too large to index (2 MB)');
      const text = fs.readFileSync(path, 'utf8').replace(/^﻿/, '');
      if (!text.trim()) fail('EMPTY', 'the file is empty');
      if (ext === '.md' || ext === '.markdown') {
        const fm = /^---\n[\s\S]*?\n---\n/.exec(text.replace(/\r\n?/g, '\n'));
        const t = fm ? /^title:\s*(.+)$/m.exec(fm[0])?.[1]?.trim().replace(/^["']|["']$/g, '') : null;
        const h = /^\s{0,3}#\s+(.+)$/m.exec(text)?.[1];
        const title = cleanLine(t || h || nameTitle);
        // its own front matter is kept as it is; one is added when it has none
        return fm ? put({ kind, title, source: path, body: text, front: false })
          : put({ kind, title, source: path, body: text, stampKey: 'added' });
      }
      // .txt and .rst keep their extension (the chunker reads them as such); the manifest has title and source
      const first = cleanLine(text.split('\n').find((l) => l.trim()) ?? '');
      return put({ kind, title: first && first.length <= 100 ? first : nameTitle, source: path, body: text, ext, front: false });
    },
    /** What was added, whose file is still there. */
    list() {
      return read().filter((x) => exists(x.file)).map(({ slug, kind, title, source, addedAt }) => ({ slug, kind, title, source, addedAt }));
    },
    /** Remove one added item (its file and its manifest line). */
    remove(slug) {
      if (typeof slug !== 'string' || !SLUG_RE.test(slug)) fail('BAD_SLUG', 'not an item name');
      const items = read();
      const it = items.find((x) => x.slug === slug);
      if (!it) fail('NOT_FOUND', 'no such item');
      // only a file inside our own folders is ever removed
      if (dirname(it.file) === dirOf(it.kind)) fs.rmSync(it.file, { force: true });
      write(items.filter((x) => x !== it));
      return { slug, kind: it.kind, title: it.title };
    },
  };
}
