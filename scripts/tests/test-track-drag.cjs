// DOM-перетаскивание треков — последнее непокрытое взаимодействие интерфейса:
// модель reorderTracks проверяет test-track-reorder, а обработчики списка
// (marks, guard file-drag, dragleave кнопки удаления, dragend) не проверял
// никто. Ровно такой код вкладок в своих тестах нашёл два реальных бага.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const rendererSource = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');

function block(start, end) {
  const from = rendererSource.indexOf(start);
  const to = rendererSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in renderer: ${start}`);
  return rendererSource.slice(from, to);
}

function harness() {
  class FakeElement {
    constructor(tag, { index = null, rect = { top: 0, height: 40 } } = {}) {
      this.tagName = tag;
      this.children = [];
      this.classes = new Set();
      this.listeners = new Map();
      this.dataset = {};
      this.textContent = '';
      this.rect = rect;
      if (index !== null) this.dataset.index = String(index);
    }
    get classList() {
      const classes = this.classes;
      return {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        toggle: (name, force) => {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name); else classes.delete(name);
          return on;
        },
        contains: name => classes.has(name)
      };
    }
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(handler);
    }
    emit(type, event = {}) {
      for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
    }
    closest(selector) {
      // Строки списка — сами цели .track; кнопка удаления ведёт к своей строке.
      if (selector === '.track' && this.classes.has('track')) return this;
      if (this.parent) return this.parent.closest(selector);
      return null;
    }
    contains(node) { return node === this || this.children.includes(node); }
    getBoundingClientRect() { return this.rect; }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
  }

  const list = new FakeElement('div');
  const rows = [0, 1, 2].map(index => {
    const row = new FakeElement('div', { index });
    row.classes.add('track');
    list.appendChild(row);
    return row;
  });
  // Кнопка удаления внутри средней строки: dragleave на неё — не уход со строки.
  const removeButton = new FakeElement('button');
  rows[1].appendChild(removeButton);

  const reorderCalls = [];
  const context = vm.createContext({
    console: { error() {}, warn() {}, info() {}, log() {} },
    list,
    reorderTracks: (...args) => { reorderCalls.push(args); return Promise.resolve(); }
  });

  const run = code => vm.runInContext(code, context);
  vm.runInContext(block('function dragContainsFiles(', 'libraryPanel.addEventListener('), context);
  vm.runInContext(block('let draggedTrackIndex = null;', 'async function reorderTracks('), context);

  // Фейковый querySelectorAll: наборы селекторов в нарезанном коде известны
  // (буквальные строки из clearTrackDropMarks и dragend).
  list.querySelectorAll = selector => {
    if (selector === '.track.drop-before, .track.drop-after') {
      return rows.filter(row => row.classes.has('drop-before') || row.classes.has('drop-after'));
    }
    if (selector === '.track.dragging') {
      return rows.filter(row => row.classes.has('dragging'));
    }
    return [];
  };

  const dragTransfer = (types = ['text/plain']) => ({
    effectAllowed: '',
    dropEffect: '',
    data: new Map(),
    types,
    setData(type, value) { this.data.set(type, value); },
    getData(type) { return this.data.get(type) || ''; }
  });

  return {
    run,
    rows,
    removeButton,
    reorderCalls,
    draggedIndex: () => run('draggedTrackIndex'),
    // События приходят на контейнер: closest() в обработчике сам найдёт строку.
    emitOn: (row, type, event) => list.emit(type, event),
    dragTransfer
  };
}

test('dragstart captures the row index and marks it dragging', () => {
  const h = harness();
  const transfer = h.dragTransfer();
  h.emitOn(h.rows[2], 'dragstart', { target: h.rows[2], dataTransfer: transfer });

  assert.equal(h.draggedIndex(), 2);
  assert.equal(h.rows[2].classes.has('dragging'), true);
  assert.equal(transfer.effectAllowed, 'move');
  assert.equal(transfer.getData('text/plain'), '2');
});

test('a file drag never starts a row reorder', () => {
  const h = harness();
  h.emitOn(h.rows[1], 'dragstart', { target: h.rows[1], dataTransfer: h.dragTransfer(['Files']) });

  assert.equal(h.draggedIndex(), null, 'files are imported, not reordered');
  assert.equal(h.rows[1].classes.has('dragging'), false);
});

test('dragover marks the insertion point by cursor half', () => {
  const h = harness();
  h.emitOn(h.rows[0], 'dragstart', { target: h.rows[0], dataTransfer: h.dragTransfer() });

  // Верхняя половина третьей строки — вставка перед ней.
  h.emitOn(h.rows[2], 'dragover', { target: h.rows[2], clientY: 10, preventDefault() {}, dataTransfer: h.dragTransfer() });
  assert.equal(h.rows[2].classes.has('drop-before'), true);
  assert.equal(h.rows[2].classes.has('drop-after'), false);

  // Нижняя половина — вставка после неё.
  h.emitOn(h.rows[2], 'dragover', { target: h.rows[2], clientY: 35, preventDefault() {}, dataTransfer: h.dragTransfer() });
  assert.equal(h.rows[2].classes.has('drop-after'), true);
  assert.equal(h.rows[2].classes.has('drop-before'), false);

  // Метка живёт только на целевой строке.
  assert.equal(h.rows[1].classes.has('drop-before') || h.rows[1].classes.has('drop-after'), false);
});

test('the dragged row itself receives no insertion mark', () => {
  const h = harness();
  h.emitOn(h.rows[1], 'dragstart', { target: h.rows[1], dataTransfer: h.dragTransfer() });
  h.emitOn(h.rows[1], 'dragover', { target: h.rows[1], clientY: 20, preventDefault() {}, dataTransfer: h.dragTransfer() });

  assert.equal(h.rows[1].classes.has('drop-before') || h.rows[1].classes.has('drop-after'), false);
});

test('a dragleave towards the remove button keeps the insertion mark', () => {
  const h = harness();
  h.emitOn(h.rows[0], 'dragstart', { target: h.rows[0], dataTransfer: h.dragTransfer() });
  h.emitOn(h.rows[1], 'dragover', { target: h.rows[1], clientY: 35, preventDefault() {}, dataTransfer: h.dragTransfer() });

  // Курсор ушёл на кнопку удаления внутри той же строки — метка остаётся.
  h.emitOn(h.rows[1], 'dragleave', { target: h.rows[1], relatedTarget: h.removeButton });
  assert.equal(h.rows[1].classes.has('drop-after'), true);

  // Уход со строки гасит все метки.
  h.emitOn(h.rows[1], 'dragleave', { target: h.rows[1], relatedTarget: null });
  assert.equal(h.rows[1].classes.has('drop-after'), false);
});

test('drop reorders from the dragged index to the target', () => {
  const h = harness();
  h.emitOn(h.rows[0], 'dragstart', { target: h.rows[0], dataTransfer: h.dragTransfer() });
  h.emitOn(h.rows[2], 'dragover', { target: h.rows[2], clientY: 35, preventDefault() {}, dataTransfer: h.dragTransfer() });

  h.emitOn(h.rows[2], 'drop', { target: h.rows[2], clientY: 35, preventDefault() {}, dataTransfer: h.dragTransfer() });
  assert.deepEqual(h.reorderCalls, [[0, 2, true]], 'drop-on-lower-half inserts after the target');
  assert.equal(h.rows[2].classes.has('drop-after'), false, 'marks are cleared on drop');
});

test('a drop onto the dragged row itself is a no-op', () => {
  const h = harness();
  h.emitOn(h.rows[1], 'dragstart', { target: h.rows[1], dataTransfer: h.dragTransfer() });
  h.emitOn(h.rows[1], 'drop', { target: h.rows[1], clientY: 20, preventDefault() {}, dataTransfer: h.dragTransfer() });
  assert.deepEqual(h.reorderCalls, []);
});

test('dragend clears the dragging row, the marks and the index', () => {
  const h = harness();
  h.emitOn(h.rows[1], 'dragstart', { target: h.rows[1], dataTransfer: h.dragTransfer() });
  h.emitOn(h.rows[2], 'dragover', { target: h.rows[2], clientY: 35, preventDefault() {}, dataTransfer: h.dragTransfer() });
  assert.equal(h.rows[2].classes.has('drop-after'), true);

  // Обработчик висит на контейнере: dragend приходит без конкретной строки.
  h.run('list.emit("dragend", {})');
  assert.equal(h.rows[1].classes.has('dragging'), false);
  assert.equal(h.rows[2].classes.has('drop-after'), false);
  assert.equal(h.draggedIndex(), null, 'a failed drag must not leave a stale index');
});