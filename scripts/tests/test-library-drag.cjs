// Перетаскивание файлов в библиотеку: оверлей «Отпустите файлы» должен
// гаснуть при любом уходе курсора, включая уход за пределы окна. Прежний
// счётчик глубины залипал, когда dragend не доходил до нашего обработчика
// (файл сброшен за окном приложения), и оверлей висел до следующего dragenter.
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
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.classes = new Set();
      this.listeners = new Map();
      this.textContent = '';
      this.disabled = false;
      this.value = '';
    }
    get classList() {
      const classes = this.classes;
      return {
        add: name => classes.add(name),
        remove: name => classes.delete(name),
        contains: name => classes.has(name)
      };
    }
    appendChild(child) { this.children.push(child); return child; }
    contains(node) { return node === this || this.children.includes(node); }
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(handler);
    }
    emit(type, event = {}) {
      for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
    }
  }

  const libraryPanel = new FakeElement('section');
  const childRow = new FakeElement('div');
  libraryPanel.appendChild(childRow);
  const outsider = new FakeElement('div');

  const imports = [];
  const windowListeners = [];
  const importActions = [];
  const context = vm.createContext({
    window: {
      hdab: {
        // Импорт адресуется плейлисту: каждый плейлист — своя библиотека.
        importDroppedPlaylistFiles: (playlistId, files) => {
          imports.push({ playlistId, files });
          return Promise.resolve({ files: [], errors: [] });
        }
      },
      addEventListener: (type, handler) => windowListeners.push({ type, handler }),
      __libraryPanel: libraryPanel
    },
    console: { error() {}, warn() {}, info() {}, log() {} },
    runMediaImport: (action, key) => { importActions.push({ action, key }); return Promise.resolve(); },
    // Брошенные файлы попадают в выбранный плейлист; в этом срезе он один.
    activePlaylist: () => ({ id: 'pl-1' }),
    t: key => key
  });

  const run = code => vm.runInContext(code, context);
  vm.runInContext('let libraryDragDepth = 0; const libraryPanel = window.__libraryPanel;', context);
  vm.runInContext(block('function dragContainsFiles(', 'window.addEventListener(\'dragend\''), context);
  vm.runInContext(block('window.addEventListener(\'dragend\', () => {', 'list.addEventListener(\'click\''), context);

  const fileDrag = () => ({
    dataTransfer: { types: ['Files'], dropEffect: '', files: [] },
    preventDefault() {},
    stopPropagation() {},
    relatedTarget: null
  });

  return {
    libraryPanel,
    childRow,
    outsider,
    imports,
    importActions,
    windowListeners,
    run,
    overlayActive: () => libraryPanel.classes.has('drag-over'),
    depth: () => run('libraryDragDepth'),
    fireDragEnd: () => {
      const listener = windowListeners.find(entry => entry.type === 'dragend');
      assert.ok(listener, 'the global dragend listener must be registered');
      listener.handler({});
    },
    fileDrag
  };
}

test('entering with files shows the drop overlay', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  assert.equal(h.overlayActive(), true);
  assert.equal(h.depth(), 1);
});

test('a drag without files never shows the overlay', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', { dataTransfer: { types: ['text/plain'] }, preventDefault() {} });
  assert.equal(h.overlayActive(), false);
  h.libraryPanel.emit('dragover', { dataTransfer: { types: ['text/plain'] }, preventDefault() {} });
  assert.equal(h.overlayActive(), false);
});

test('moving the cursor to a child keeps the overlay', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.libraryPanel.emit('dragleave', Object.assign(h.fileDrag(), { relatedTarget: h.childRow }));
  assert.equal(h.overlayActive(), true, 'a child is still inside the panel');
});

test('leaving the panel clears the overlay and the depth', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.libraryPanel.emit('dragleave', Object.assign(h.fileDrag(), { relatedTarget: h.outsider }));
  assert.equal(h.overlayActive(), false);
  assert.equal(h.depth(), 0);
});

test('a cursor that leaves the document clears the overlay too', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  // Уход за пределы окна: relatedTarget === null. Именно этот случай залипал,
  // потому что dragend доходил до источника вне нашего документа.
  h.libraryPanel.emit('dragleave', h.fileDrag());
  assert.equal(h.overlayActive(), false);
  assert.equal(h.depth(), 0);
});

test('dropping files imports them and clears the overlay', () => {
  const h = harness();
  const dropped = [{ name: 'song.mp3' }, { name: 'clip.mp4' }];
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.libraryPanel.emit('drop', Object.assign(h.fileDrag(), { dataTransfer: { types: ['Files'], files: dropped } }));

  assert.equal(h.overlayActive(), false);
  assert.equal(h.depth(), 0);
  assert.equal(h.importActions.length, 1);
  assert.equal(h.importActions[0].key, 'importingFiles');
  h.importActions[0].action();
  // Array.from внутри песочницы даёт массив другого realm: разворачиваем.
  assert.equal(h.imports.length, 1);
  assert.equal(h.imports[0].playlistId, 'pl-1', 'dropped files land in the selected playlist');
  assert.deepEqual([...h.imports[0].files], dropped);
});

test('an empty drop neither imports nor leaves the overlay', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.libraryPanel.emit('drop', h.fileDrag());
  assert.equal(h.importActions.length, 0);
  assert.equal(h.overlayActive(), false);
});

test('a dragend anywhere resets the overlay', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.fireDragEnd();
  assert.equal(h.overlayActive(), false);
  assert.equal(h.depth(), 0);
});