// Split one knowledge file into search chunks (WAVE1-FULL-PRODUCT.md §5.1, Lane D).
//
// Chunks follow headings and hold at most `max` characters of body text. Wave 1
// reads Markdown (.md, .markdown), reStructuredText (.rst, the Odoo docs) and
// plain text (.txt). PDF is not supported. Pure: no file or database access.
// 2026-12-26: Obsidian `[[wikilinks]]` read as their text (`[[Note|alias]]` → alias,
// `[[Note#Part]]` → "Note Part"; an embedded image `![[x.png]]` is dropped).
//
// A chunk is `{title, section, body}`:
// - title: the document title (front matter `title:`, else the first top
//   heading, else `opts.name`, else "Untitled");
// - section: the heading path under the title, joined with " › " ('' at the top);
// - body: plain text, markup reduced, paragraphs separated by a blank line.

export const CHUNK_MAX = 1200;
/** Longest title or section kept, in characters. */
export const HEADING_MAX = 160;
export const KB_EXTS = Object.freeze(['.md', '.markdown', '.rst', '.txt']);

const SEP = ' › ';

/**
 * @param {string} text file contents
 * @param {{ext?:string, max?:number, name?:string}} [opts]
 *   ext: '.md' | '.markdown' | '.rst' | '.txt' (with or without the dot; default '.md');
 *   name: fallback title (for example the file name without extension).
 * @returns {{title:string, section:string, body:string}[]}
 */
export function chunkFile(text, { ext = '.md', max = CHUNK_MAX, name = '' } = {}) {
  const e = String(ext || '.md').toLowerCase().replace(/^(?!\.)/, '.');
  if (!KB_EXTS.includes(e)) throw new Error(`chunkFile: unsupported extension ${e}`);
  const lim = Number.isInteger(max) && max >= 200 ? max : CHUNK_MAX;
  let src = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  let fmTitle = '';
  if (e === '.md' || e === '.markdown') {
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(src);
    if (fm) {
      const t = /^title:\s*(.+)$/m.exec(fm[1]);
      if (t) fmTitle = fmValue(t[1]);
      src = src.slice(fm[0].length);
    }
  }

  const sections = e === '.rst' ? splitRst(src) : e === '.txt' ? [{ level: 0, heading: '', lines: src.split('\n') }] : splitMarkdown(src);

  // Title: front matter, else the first heading of the shallowest level when
  // it is the first heading in the file (a document H1), else the name.
  let title = clean(fmTitle);
  let titleIdx = -1;
  if (!title) {
    const firstHead = sections.findIndex((s) => s.level > 0);
    const minLevel = Math.min(...sections.filter((s) => s.level > 0).map((s) => s.level));
    if (firstHead >= 0 && sections[firstHead].level === minLevel
        && sections.filter((s) => s.level === minLevel).length === 1) {
      title = clean(sections[firstHead].heading);
      titleIdx = firstHead;
    }
  }
  if (!title && e === '.txt') {
    const first = sections[0].lines.findIndex((l) => l.trim());
    if (first >= 0 && sections[0].lines[first].trim().length <= 100) {
      title = clean(sections[0].lines[first]);
      sections[0].lines.splice(first, 1);
    }
  }
  if (!title) title = clean(name) || 'Untitled';
  title = cap(title, HEADING_MAX);

  const out = [];
  const path = []; // [{level, heading}]
  sections.forEach((s, i) => {
    if (s.level > 0 && i !== titleIdx) {
      while (path.length && path[path.length - 1].level >= s.level) path.pop();
      path.push({ level: s.level, heading: clean(s.heading) });
    }
    const section = cap(path.map((p) => p.heading).filter(Boolean).join(SEP), HEADING_MAX);
    const body = e === '.rst' ? rstText(s.lines) : e === '.txt' ? s.lines.join('\n') : mdText(s.lines);
    for (const piece of pack(paragraphs(body), lim)) out.push({ title, section, body: piece });
  });
  return out;
}

// ---------------------------------------------------------------- Markdown

function splitMarkdown(src) {
  const lines = src.split('\n');
  const out = [{ level: 0, heading: '', lines: [] }];
  let fence = null;
  // WAVE2 §3.4: a `hands-rule` block is enforcement data (lib/policy), not prose; it is left out of
  // the indexed text. It ends only at a bare fence of its own character, at least as long.
  let rule = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(l);
    if (rule) {
      if (f && f[1][0] === rule[0] && f[1].length >= rule.length && !l.slice(f[0].length).trim()) {
        rule = null;
      }
      continue;
    }
    if (f && !fence && /^hands-rule$/.test(l.slice(f[0].length).trim().split(/\s+/)[0] ?? '')) {
      rule = f[1];
      continue;
    }
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      out[out.length - 1].lines.push(l);
      continue;
    }
    if (!fence) {
      const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
      if (h) {
        out.push({ level: h[1].length, heading: stripWikilinks(h[2]), lines: [] });
        continue;
      }
      // Setext: "Title\n=====" / "Title\n-----" (only after a non-empty, non-list line)
      const next = lines[i + 1];
      const prev = i > 0 ? lines[i - 1] : '';
      if (l.trim() && !prev.trim() && next !== undefined && /^\s{0,3}(=+|-{2,})\s*$/.test(next)
          && !/^\s*([-*+]|\d+\.)\s/.test(l)) {
        out.push({ level: next.trim()[0] === '=' ? 1 : 2, heading: l.trim(), lines: [] });
        i++;
        continue;
      }
    }
    out[out.length - 1].lines.push(l);
  }
  return out;
}

/** A front matter value: a JSON-quoted string (hands-kb writes those), else the text without outer quotes. */
function fmValue(v) {
  const t = v.trim();
  if (t.startsWith('"')) {
    try {
      const j = JSON.parse(t);
      if (typeof j === 'string') return j;
    } catch { /* plain YAML quoting */ }
  }
  return t.replace(/^["']|["']$/g, '');
}

const WIKI_IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|pdf|mp4|webm|mp3)$/i;

/** Obsidian links as plain words: `[[target|alias]]` → alias, `[[target#part]]` → "target part". */
export function stripWikilinks(s) {
  return String(s)
    .replace(/!\[\[([^\]\n]*)\]\]/g, (m, t) => (WIKI_IMAGE.test(t.split('|')[0].trim()) ? '' : wikiText(t)))
    .replace(/\[\[([^\]\n]*)\]\]/g, (m, t) => wikiText(t));
}

function wikiText(t) {
  const bar = t.indexOf('|');
  if (bar >= 0 && t.slice(bar + 1).trim()) return t.slice(bar + 1).trim();
  return t.slice(0, bar >= 0 ? bar : undefined).replace(/#\^?/g, ' ').replace(/\s+/g, ' ').trim();
}

function mdText(lines) {
  return lines
    .filter((l) => !/^\s{0,3}(`{3,}|~{3,})/.test(l))
    .map((l) => stripWikilinks(l)
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<\/?[a-z][^>]*>/gi, '')
      .replace(/(\*\*|__)(.+?)\1/g, '$2')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^\s{0,3}>\s?/, '')
      .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/, ''))
    .join('\n');
}

// ---------------------------------------------------------------- reStructuredText

const RST_ADORN = /^([=\-~^"'`#*+_:.<>])\1{2,}\s*$/;

function splitRst(src) {
  const lines = src.split('\n');
  const out = [{ level: 0, heading: '', lines: [] }];
  const styles = []; // adornment styles in the order first seen: 'o=' (over+under) or 'u-'
  const levelOf = (style) => {
    let n = styles.indexOf(style);
    if (n < 0) {
      styles.push(style);
      n = styles.length - 1;
    }
    return Math.min(n + 1, 6);
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    // overline + title + underline
    if (RST_ADORN.test(l) && lines[i + 1]?.trim() && RST_ADORN.test(lines[i + 2] ?? '') && lines[i + 2].trim()[0] === l.trim()[0]
        && !RST_ADORN.test(lines[i + 1])) {
      out.push({ level: levelOf(`o${l.trim()[0]}`), heading: lines[i + 1].trim(), lines: [] });
      i += 2;
      continue;
    }
    // title + underline (underline at least as long as the title, minus a little slack)
    const next = lines[i + 1];
    if (l.trim() && !/^\s/.test(l) && next !== undefined && RST_ADORN.test(next) && !RST_ADORN.test(l)
        && next.trim().length >= Math.min(l.trim().length, 3)) {
      out.push({ level: levelOf(`u${next.trim()[0]}`), heading: l.trim(), lines: [] });
      i++;
      continue;
    }
    out[out.length - 1].lines.push(l);
  }
  return out;
}

/** Inline roles kept as text: :guilabel:`Save`, :ref:`text <target>`, :menuselection:`A --> B`. */
function rstInline(s) {
  return s
    .replace(/:menuselection:`([^`]+)`/g, (_, m) => m.split(/\s*-->\s*/).join(SEP))
    .replace(/:[a-z:]+:`([^`<]*?)\s*<[^>`]*>`/g, '$1')
    .replace(/:[a-z:]+:`([^`]+)`/g, '$1')
    .replace(/`([^`<]+?)\s*<[^>`]+>`_{1,2}/g, '$1')
    .replace(/``([^`]+)``/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\|([a-z0-9_-]+)\|/gi, '$1');
}

/** Directives whose bodies are kept (notes, tips, warnings); all others are dropped with their options. */
const RST_KEEP = /^(note|tip|warning|important|caution|seealso|example|admonition|attention|hint|danger)$/;

function rstText(lines) {
  const out = [];
  let skipIndent = -1;
  for (const l of lines) {
    const ind = l.length - l.trimStart().length;
    if (skipIndent >= 0) {
      if (!l.trim()) {
        out.push('');
        continue;
      }
      if (ind > skipIndent) continue;
      skipIndent = -1;
    }
    const d = /^(\s*)\.\.\s+([a-z0-9_-]+)::\s*(.*)$/i.exec(l);
    if (d) {
      if (RST_KEEP.test(d[2].toLowerCase())) {
        if (d[3].trim()) out.push(rstInline(d[3].trim()));
      } else skipIndent = d[1].length;
      continue;
    }
    if (/^\s*\.\.(\s|$)/.test(l)) { // comment, target or substitution definition
      skipIndent = ind;
      continue;
    }
    if (/^\s+:[a-z-]+:/.test(l)) continue; // directive option left over
    if (/^:[a-z-]+:(\s|$)/.test(l)) continue; // field list (file metadata such as :show-content:)
    out.push(rstInline(l.trim()));
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- packing

function clean(s) {
  return String(s ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[*_`#]+/g, '').replace(/\s+/g, ' ').trim();
}

function cap(s, n) {
  const a = Array.from(s);
  return a.length <= n ? s : `${a.slice(0, n - 1).join('').trimEnd()}…`;
}

/** Non-empty paragraphs, each with its lines joined by single spaces (list items keep their own line). */
function paragraphs(text) {
  return String(text).split(/\n\s*\n/).map((p) => p.split('\n').map((l) => l.trim()).filter(Boolean)
    .reduce((acc, l) => {
      if (!acc.length || /^([-*+•]|\d+[.)]|#\.)\s/.test(l)) acc.push(l);
      else acc[acc.length - 1] += ` ${l}`;
      return acc;
    }, []).join('\n').replace(/[ \t]+/g, ' ').trim()).filter(Boolean);
}

/** Greedy packing of paragraphs into pieces ≤ max; an oversized paragraph is cut at sentence, then word, boundaries. */
function pack(paras, max) {
  const out = [];
  let cur = '';
  const push = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = '';
  };
  for (const p of paras) {
    for (const piece of p.length <= max ? [p] : cutLong(p, max)) {
      if (cur && cur.length + 2 + piece.length > max) push();
      cur = cur ? `${cur}\n\n${piece}` : piece;
    }
  }
  push();
  return out;
}

function cutLong(p, max) {
  const out = [];
  let rest = p;
  while (rest.length > max) {
    const win = rest.slice(0, max);
    let at = Math.max(win.lastIndexOf('. '), win.lastIndexOf('\n'), win.lastIndexOf('? '), win.lastIndexOf('! '));
    if (at < max * 0.4) at = win.lastIndexOf(' ');
    if (at < max * 0.4) at = max - 1;
    out.push(rest.slice(0, at + 1).trim());
    rest = rest.slice(at + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}
