// Lane B: Set-of-Mark (lib/perceive/som.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { marksFromDom, marksFromAtspi, renderMarks, scaleMarks, sensitiveRects, passwordBoxes } from '../lib/perceive/som.mjs';

const SNAP = {
  viewport: { w: 1000, h: 800 },
  elements: [
    [1, 'button', 'Share', {}],
    [2, 'link', 'Docs', {}],
    [3, 'heading', 'Board', {}],
    [4, 'textbox', 'Search', { value: 'x' }],
    [5, 'button', 'Off screen', {}],
    [6, 'textbox', 'Card number', { value: '[redacted]' }],
    [7, 'cell', 'Salary [redacted]', {}],
    [8, 'button', 'Tiny', {}],
  ],
  _index: new Map([
    [1, { rect: { x: 100, y: 50, w: 80, h: 30 }, attrs: { tag: 'button' } }],
    [2, { rect: { x: -20, y: 10, w: 60, h: 20 }, attrs: { tag: 'a' } }],
    [3, { rect: { x: 0, y: 0, w: 1000, h: 40 }, attrs: { tag: 'h1' } }],
    [4, { rect: { x: 300, y: 700, w: 400, h: 200 }, attrs: { tag: 'input', type: 'search' } }],
    [5, { rect: { x: 100, y: 900, w: 80, h: 30 }, attrs: { tag: 'button' } }],
    [6, { rect: { x: 10, y: 600, w: 200, h: 30 }, attrs: { tag: 'input' } }],
    [7, { rect: { x: 10, y: 650, w: 200, h: 30 }, attrs: { tag: 'td' } }],
    [8, { rect: { x: 10, y: 10, w: 2, h: 2 }, attrs: { tag: 'button' } }],
  ]),
};

test('marksFromDom: snapshot numbers, image px, clipped to the image, structure and tiny boxes skipped', () => {
  const marks = marksFromDom(SNAP, { clip: { x: 0, y: 0, w: 1000, h: 800 }, scale: 0.5 });
  assert.deepEqual(marks.map((m) => m.n), [1, 2, 4, 6, 7]);
  assert.deepEqual(marks[0], { n: 1, x: 50, y: 25, w: 40, h: 15, role: 'button', name: 'Share' });
  assert.deepEqual(marks[1], { n: 2, x: 0, y: 5, w: 20, h: 10, role: 'link', name: 'Docs' }, 'clipped at the left');
  assert.deepEqual(marks[2], { n: 4, x: 150, y: 350, w: 200, h: 50, role: 'textbox', name: 'Search' }, 'clipped at the bottom');
  // default clip is the viewport, default scale 1
  assert.equal(marksFromDom(SNAP).length, 5);
  // a clip offset moves the marks
  const off = marksFromDom(SNAP, { clip: { x: 100, y: 50, w: 200, h: 100 }, scale: 1 });
  assert.deepEqual(off.map((m) => [m.n, m.x, m.y]), [[1, 0, 0]]);
  assert.deepEqual(marksFromDom(null), []);
});

test('marksFromAtspi: layout or window-relative rects, only showing+visible controls, password names hidden', () => {
  const nodes = [
    { n: 1, role: 'push button', name: 'Save', states: ['showing', 'visible', 'enabled'], rect: { x: 1100, y: 250, w: 60, h: 30 } },
    { n: 2, role: 'frame', name: 'Editor', states: ['showing', 'visible'], rect: { x: 1000, y: 200, w: 800, h: 600 } },
    { n: 3, role: 'push button', name: 'Gone', states: ['visible'], rect: { x: 1100, y: 300, w: 60, h: 30 } },
    { n: 4, role: 'password text', name: 'secret?', rect: { x: 1200, y: 400, w: 100, h: 30 } },
    { n: 'x', role: 'push button', name: 'bad', rect: { x: 0, y: 0, w: 10, h: 10 } },
    { n: 5, role: 'entry', name: 'Name', rect: null },
  ];
  const rect = { x: 1000, y: 200, w: 800, h: 600 };
  const marks = marksFromAtspi(nodes, { rect, scale: 2 });
  assert.deepEqual(marks, [
    { n: 1, x: 200, y: 100, w: 120, h: 60, role: 'push button', name: 'Save' },
    { n: 4, x: 400, y: 400, w: 200, h: 60, role: 'password text', name: '' },
  ]);
  const rel = marksFromAtspi([{ n: 9, role: 'entry', name: 'A', rect: { x: 10, y: 20, w: 30, h: 40 } }], { rect, scale: 1, relative: true });
  assert.deepEqual(rel[0], { n: 9, x: 10, y: 20, w: 30, h: 40, role: 'entry', name: 'A' });
});

test('renderMarks: one line per mark, names quoted and cleaned, capped', () => {
  const text = renderMarks([
    { n: 1, x: 50, y: 25, w: 40, h: 15, role: 'button', name: 'Share' },
    { n: 2, x: 0, y: 5, w: 20, h: 10, role: 'link', name: 'Say "hi"\nnow https://evil.example/x?q=1' },
  ]);
  assert.equal(text, '[1] button "Share" at 50,25 40x15\n[2] link "Say \\"hi\\" now evil.example" at 0,5 20x10');
  const many = Array.from({ length: 160 }, (_, i) => ({ n: i + 1, x: 0, y: 0, w: 5, h: 5, role: 'button', name: '' }));
  const lines = renderMarks(many).split('\n');
  assert.equal(lines.length, 151);
  assert.equal(lines.at(-1), '(10 more marks not listed)');
  assert.equal(renderMarks(many, { max: 2 }).split('\n').length, 3);
  assert.equal(renderMarks([]), '');
});

test('scaleMarks scales boxes and keeps numbers', () => {
  assert.deepEqual(scaleMarks([{ n: 3, x: 100, y: 40, w: 20, h: 2, role: 'r', name: 'n' }], 0.75),
    [{ n: 3, x: 75, y: 30, w: 15, h: 2, role: 'r', name: 'n' }]);
});

test('sensitiveRects: password inputs and redacted values or names', () => {
  const snap = {
    elements: [[1, 'textbox', 'Password', {}], [2, 'textbox', 'Card', { value: '[redacted]' }], [3, 'cell', 'Salary [redacted]', {}], [4, 'button', 'Go', {}]],
    _index: new Map([
      [1, { rect: { x: 1, y: 2, w: 3, h: 4 }, attrs: { tag: 'input', type: 'password' } }],
      [2, { rect: { x: 5, y: 6, w: 7, h: 8 }, attrs: { tag: 'input' } }],
      [3, { rect: { x: 9, y: 10, w: 11, h: 12 }, attrs: { tag: 'td' } }],
      [4, { rect: { x: 0, y: 0, w: 9, h: 9 }, attrs: { tag: 'button' } }],
    ]),
  };
  assert.deepEqual(sensitiveRects(snap), [{ x: 1, y: 2, w: 3, h: 4 }, { x: 5, y: 6, w: 7, h: 8 }, { x: 9, y: 10, w: 11, h: 12 }]);
  assert.deepEqual(sensitiveRects(null), []);
});

test('passwordBoxes: rects to black out; text refuses the capture', () => {
  const empty = passwordBoxes([{ role: 'password text', rect: { x: 1, y: 1, w: 9, h: 9 }, text: '' }, { role: 'entry', rect: { x: 0, y: 0, w: 1, h: 1 } }]);
  assert.deepEqual(empty, { rects: [{ x: 1, y: 1, w: 9, h: 9 }], withText: false });
  assert.equal(passwordBoxes([{ role: 'password text', rect: null, chars: 4 }]).withText, true);
  assert.equal(passwordBoxes([{ role: 'password text', text: '••••' }]).withText, true);
});
