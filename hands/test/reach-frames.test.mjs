import { test } from 'node:test';
import assert from 'node:assert/strict';

import { sameSite, frameDocuments, crossSiteLines, frameOriginMap, FRAME_STYLES } from '../lib/cdp/frames.mjs';

test('sameSite: equal hosts, subdomains, unrelated sites, schemes', () => {
  assert.equal(sameSite('https://www.canva.com', 'https://www.canva.com'), true);
  assert.equal(sameSite('https://canva.com', 'https://www.canva.com'), true);
  assert.equal(sameSite('https://docs.google.com', 'https://google.com/x'), true);
  assert.equal(sameSite('https://a.example.com', 'https://b.example.com'), false, 'siblings are not merged');
  assert.equal(sameSite('https://example.com', 'https://notexample.com'), false, 'suffix without a dot');
  assert.equal(sameSite('https://evil.com', 'https://example.com'), false);
  assert.equal(sameSite('http://example.com', 'https://example.com'), false, 'http vs https');
  assert.equal(sameSite('https://example.com:8443', 'https://example.com'), true, 'ports are ignored');
  assert.equal(sameSite('https://EXAMPLE.com', 'https://example.com.'), true, 'case and trailing dot');
});

test('sameSite: opaque, non-web, IP and single-label hosts', () => {
  assert.equal(sameSite('null', 'null'), false);
  assert.equal(sameSite('', 'https://a.com'), false);
  assert.equal(sameSite(undefined, 'https://a.com'), false);
  assert.equal(sameSite('about:blank', 'https://a.com'), false);
  assert.equal(sameSite('data:text/html,x', 'data:text/html,x'), false);
  assert.equal(sameSite('file:///etc/passwd', 'file:///etc/passwd'), false);
  assert.equal(sameSite('http://127.0.0.1:8069', 'http://127.0.0.1:3000'), true);
  assert.equal(sameSite('http://10.0.0.1', 'http://1.10.0.0.1'), false);
  assert.equal(sameSite('http://localhost', 'http://a.localhost'), false, 'single label only matches itself');
  assert.equal(sameSite('http://localhost:1', 'http://localhost:2'), true);
  assert.equal(sameSite('http://[::1]:8080', 'http://[::1]:80'), true);
  assert.equal(sameSite('https://com', 'https://evil.com'), false);
});

test('sameSite: R1-F5 ports on request, shared suffixes never match their tenants', () => {
  // ports: true (frames): two services on one host are two sites.
  assert.equal(sameSite('https://example.com:8443', 'https://example.com', { ports: true }), false);
  assert.equal(sameSite('https://example.com:443', 'https://example.com', { ports: true }), true, 'default port');
  assert.equal(sameSite('http://localhost:3000', 'http://localhost:9000', { ports: true }), false);
  assert.equal(sameSite('http://127.0.0.1:8069', 'http://127.0.0.1:3000', { ports: true }), false);
  assert.equal(sameSite('http://[::1]:8080', 'http://[::1]:80', { ports: true }), false);
  assert.equal(sameSite('http://localhost:3000/a', 'http://localhost:3000', { ports: true }), true);
  assert.equal(sameSite('https://cdn.app.example.com:8443', 'https://app.example.com:8443', { ports: true }), true);
  // Shared suffixes, with or without ports.
  for (const [a, b] of [['https://user.github.io', 'https://github.io'], ['https://shop.co.uk', 'https://co.uk'],
    ['https://x.blogspot.com', 'https://blogspot.com'], ['https://a.com.au', 'https://com.au'], ['https://app.vercel.app', 'https://vercel.app']]) {
    assert.equal(sameSite(a, b), false, `${a} vs ${b}`);
    assert.equal(sameSite(a, b, { ports: true }), false, `${a} vs ${b} (ports)`);
  }
  assert.equal(sameSite('https://github.io', 'https://github.io'), true, 'a host is still itself');
  assert.equal(sameSite('https://www.shop.co.uk', 'https://shop.co.uk'), true, 'below the shared suffix the rule holds');
  assert.equal(sameSite('https://docs.example.uk', 'https://example.uk'), true, 'a plain two-label .uk host is not a shared suffix');
});

test('frameDocuments and crossSiteLines: R1-F5 a frame on another port of the page host is not read', () => {
  const dom = domWith([{ parent: 0, owner: [0, 0, 100, 100], url: 'https://app.example.com:8443/w', frameId: 'P' }]);
  assert.deepEqual(frameDocuments(dom, { pageOrigin: 'https://app.example.com' }), []);
  const tree = { frame: { id: 'M', url: 'https://app.example.com/' }, childFrames: [
    { frame: { id: 'P', url: 'https://app.example.com:8443/w', securityOrigin: 'https://app.example.com:8443' } },
  ] };
  assert.deepEqual(crossSiteLines(tree, 'https://app.example.com'), ['[frame from app.example.com:8443, not readable]']);
});

// A DOMSnapshot with a page document and frame documents.
// frames: [{parent, owner:[x,y,w,h] in parent doc coords, url, styles?:[bl,bt,pl,pt], scroll?:[x,y], frameId}]
function domWith(frames, { pageUrl = 'https://app.example.com/x', pageScroll = [0, 0] } = {}) {
  const strings = [];
  const sid = (v) => {
    const k = strings.indexOf(v);
    if (k !== -1) return k;
    strings.push(v);
    return strings.length - 1;
  };
  const docs = [{ documentURL: sid(pageUrl), frameId: sid('MAIN'), nodes: { parentIndex: [-1], contentDocumentIndex: { index: [], value: [] } },
    layout: { nodeIndex: [0], bounds: [[0, 0, 800, 600]], styles: [[]] }, scrollOffsetX: pageScroll[0], scrollOffsetY: pageScroll[1] }];
  for (const f of frames) {
    const parent = docs[f.parent];
    const owner = parent.nodes.parentIndex.length;
    parent.nodes.parentIndex.push(0);
    parent.layout.nodeIndex.push(owner);
    parent.layout.bounds.push(f.owner);
    parent.layout.styles.push((f.styles ?? ['0px', '0px', '0px', '0px']).map(sid));
    const di = docs.length;
    parent.nodes.contentDocumentIndex.index.push(owner);
    parent.nodes.contentDocumentIndex.value.push(di);
    docs.push({ documentURL: sid(f.url), frameId: sid(f.frameId ?? `F${di}`), nodes: { parentIndex: [-1], contentDocumentIndex: { index: [], value: [] } },
      layout: { nodeIndex: [0], bounds: [[0, 0, f.owner[2], f.owner[3]]], styles: [[]] },
      scrollOffsetX: f.scroll?.[0] ?? 0, scrollOffsetY: f.scroll?.[1] ?? 0 });
  }
  return { documents: docs, strings };
}

test('frameDocuments: same-site frames are kept with their content-box offset; others skipped', () => {
  const dom = domWith([
    { parent: 0, owner: [100, 200, 300, 150], url: 'https://app.example.com/editor', styles: ['2px', '3px', '4px', '5px'] },
    { parent: 0, owner: [0, 0, 300, 250], url: 'https://ads.tracker.net/ad' },
    { parent: 0, owner: [10, 10, 50, 50], url: 'https://cdn.app.example.com/w' },
  ]);
  const got = frameDocuments(dom, { pageOrigin: 'https://app.example.com' });
  assert.deepEqual(got.map((f) => f.index), [1, 3]);
  assert.deepEqual(got[0].offset, { x: 100 + 2 + 4, y: 200 + 3 + 5 });
  assert.deepEqual(got[0].clip, { x: 100, y: 200, w: 300, h: 150 });
  assert.equal(got[0].origin, 'https://app.example.com');
  assert.equal(got[0].frameId, 'F1');
});

test('frameDocuments: device-px scale and page scroll are taken out', () => {
  const dom = domWith([{ parent: 0, owner: [200, 400, 600, 300], url: 'https://app.example.com/f' }], { pageScroll: [0, 100] });
  const [f] = frameDocuments(dom, { pageOrigin: 'https://app.example.com', scale: 2 });
  assert.deepEqual(f.offset, { x: 100, y: 150 });
});

test('frameDocuments: nested same-site frames add up; at most maxFrames', () => {
  const dom = domWith([
    { parent: 0, owner: [100, 100, 400, 400], url: 'https://app.example.com/a' },
    { parent: 1, owner: [10, 20, 100, 100], url: 'https://app.example.com/b', scroll: [0, 0] },
  ]);
  const got = frameDocuments(dom, { pageOrigin: 'https://app.example.com' });
  assert.deepEqual(got.map((f) => f.index), [1, 2]);
  assert.deepEqual(got[1].offset, { x: 110, y: 120 });
  const many = domWith(Array.from({ length: 7 }, (_, i) => ({ parent: 0, owner: [i * 10, 0, 10, 10], url: 'https://app.example.com/' + i })));
  assert.equal(frameDocuments(many, { pageOrigin: 'https://app.example.com' }).length, 4);
  assert.equal(frameDocuments(many, { pageOrigin: 'https://app.example.com', maxFrames: 2 }).length, 2);
  assert.equal(frameDocuments(many, { pageOrigin: 'https://app.example.com', maxFrames: 0 }).length, 0);
});

test('frameDocuments: about:blank uses the frame tree origin when given', () => {
  const dom = domWith([{ parent: 0, owner: [0, 0, 100, 100], url: 'about:blank', frameId: 'BLANK' }]);
  assert.equal(frameDocuments(dom, { pageOrigin: 'https://app.example.com' }).length, 0);
  const origins = new Map([['BLANK', 'https://app.example.com']]);
  assert.equal(frameDocuments(dom, { pageOrigin: 'https://app.example.com', frameOrigins: origins }).length, 1);
});

test('frameDocuments: a frame fully outside its parent frame is skipped; empty input is safe', () => {
  const dom = domWith([
    { parent: 0, owner: [0, 0, 100, 100], url: 'https://app.example.com/a' },
    { parent: 1, owner: [500, 500, 50, 50], url: 'https://app.example.com/b' },
  ]);
  assert.deepEqual(frameDocuments(dom, { pageOrigin: 'https://app.example.com' }).map((f) => f.index), [1]);
  assert.deepEqual(frameDocuments(null, { pageOrigin: 'https://a.com' }), []);
  assert.deepEqual(frameDocuments({ documents: [{}], strings: [] }, { pageOrigin: 'https://a.com' }), []);
});

test('crossSiteLines and frameOriginMap', () => {
  const tree = {
    frame: { id: 'MAIN', url: 'https://app.example.com/', securityOrigin: 'https://app.example.com' },
    childFrames: [
      { frame: { id: 'A', url: 'https://ads.tracker.net/x', securityOrigin: 'https://ads.tracker.net' } },
      { frame: { id: 'B', url: 'https://cdn.app.example.com/x', securityOrigin: 'https://cdn.app.example.com' } },
      { frame: { id: 'C', url: 'about:blank', securityOrigin: '://' } },
      { frame: { id: 'D', url: 'https://ads.tracker.net/y', securityOrigin: 'https://ads.tracker.net' },
        childFrames: [{ frame: { id: 'E', url: 'https://www.youtube.com/embed/1', securityOrigin: 'https://www.youtube.com' } }] },
    ],
  };
  assert.deepEqual(crossSiteLines(tree, 'https://app.example.com'), [
    '[frame from ads.tracker.net, not readable]',
    '[frame from www.youtube.com, not readable]',
  ]);
  assert.deepEqual(crossSiteLines(null, 'https://a.com'), []);
  const m = frameOriginMap(tree);
  assert.equal(m.get('B'), 'https://cdn.app.example.com');
  assert.equal(m.get('E'), 'https://www.youtube.com');
  assert.equal(FRAME_STYLES.length, 4);
});
