// Модальный диалог приложения: фокус, Escape, фон и очередь. Правка добавила
// удержание фокуса (Tab) внутри диалога — нативный <dialog> его не даёт, и
// фокус уходил на страницу под модальным окном.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const rendererSource = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');

const DIALOG_BLOCK_START = "const appDialog = document.getElementById('app-dialog');";
const DIALOG_BLOCK_END = 'function setDiscordMessageKey(';

function block() {
  const from = rendererSource.indexOf(DIALOG_BLOCK_START);
  const to = rendererSource.indexOf(DIALOG_BLOCK_END, from);
  assert.ok(from >= 0 && to > from, 'Missing source boundaries in renderer (dialog block)');
  return rendererSource.slice(from, to);
}

function harness() {
  // --- Фейковый DOM ровно для блока диалога ---
  const registry = new Map();
  const element = id => {
    if (!registry.has(id)) {
      const node = new EventEmitter();
      node.id = id;
      node.textContent = '';
      node.title = '';
      node.hidden = false;
      node.isConnected = true;
      node.style = {};
      node.focus = () => { documentStub.activeElement = node; focused.push(node); };
      node.showModal = () => { modalShown += 1; };
      node.close = () => { modalClosed += 1; };
      node.getBoundingClientRect = () => ({ top: 0, left: 0, right: 400, bottom: 300 });
      // Код диалога пользуется DOM-событиями, тест — EventEmitter.
      node.addEventListener = (type, handler) => node.on(type, handler);
      node.removeEventListener = (type, handler) => node.off(type, handler);
      registry.set(id, node);
    }
    return registry.get(id);
  };
  const documentStub = {
    activeElement: null,
    getElementById: element
  };

  let modalShown = 0;
  let modalClosed = 0;
  const focused = [];

  const context = vm.createContext({
    document: documentStub,
    t: key => key,
    console: { error() {}, warn() {}, info() {}, log() {} }
  });
  vm.runInContext(block(), context);
  const run = code => vm.runInContext(code, context);
  const dialog = () => element('app-dialog');
  const cancelButton = () => element('app-dialog-cancel');
  const confirmButton = () => element('app-dialog-confirm');

  return {
    run,
    dialog,
    cancelButton,
    confirmButton,
    document: documentStub,
    focused,
    modalShown: () => modalShown,
    modalClosed: () => modalClosed,
    // showAppAlert принимает функцию сообщения: оно вычисляется заново при
    // смене языка, поэтому renderAppDialog зовёт options.message().
    openAlert: () => run("showAppAlert(() => 'Что-то пошло не так')"),
    openConfirm: () => run("showAppDialog({ message: () => 'Удалить трек?', confirm: true })"),
    pressTab: ({ shiftKey = false } = {}) => {
      let prevented = false;
      dialog().emit('keydown', { key: 'Tab', shiftKey, preventDefault: () => { prevented = true; } });
      return prevented;
    },
    pressEscape: () => {
      let prevented = false;
      dialog().emit('cancel', { preventDefault: () => { prevented = true; } });
      return prevented;
    }
  };
}

test('an alert opens the dialog and focuses its single button', () => {
  const h = harness();
  h.openAlert();
  assert.equal(h.modalShown(), 1);
  assert.equal(h.cancelButton().hidden, true, 'an alert hides Cancel');
  assert.equal(h.focused.at(-1), h.confirmButton(), 'focus starts on OK');
});

test('a confirm focuses Cancel so Enter does not destroy by default', () => {
  const h = harness();
  h.openConfirm();
  assert.equal(h.cancelButton().hidden, false);
  assert.equal(h.focused.at(-1), h.cancelButton(), 'the safe button gets focus');
});

test('Tab keeps the focus inside the dialog', () => {
  const h = harness();
  h.openAlert();
  const prevented = h.pressTab();
  assert.equal(prevented, true, 'Tab on the last button must not leave the dialog');
  assert.equal(h.focused.at(-1), h.confirmButton());

  h.pressTab({ shiftKey: true });
  assert.equal(h.focused.at(-1), h.confirmButton(), 'Shift+Tab on the first button stays inside');
});

test('a confirm dialog cycles focus between its two buttons', () => {
  const h = harness();
  h.openConfirm();
  assert.equal(h.focused.at(-1), h.cancelButton());

  // Промежуточный Tab — забота браузера: обработчик вмешивается только на
  // границах, поэтому переход Cancel → Confirm ему не перехватывать.
  assert.equal(h.pressTab(), false, 'an intermediate Tab belongs to the browser');
  h.confirmButton().focus(); // браузер сам перевёл фокус на Confirm

  const prevented = h.pressTab();
  assert.equal(prevented, true, 'Tab on the last button wraps inside the dialog');
  assert.equal(h.focused.at(-1), h.cancelButton());

  h.pressTab({ shiftKey: true });
  assert.equal(h.focused.at(-1), h.confirmButton(), 'Shift+Tab on the first button wraps to the last');
});

test('Escape closes the dialog as a cancellation', async () => {
  const h = harness();
  const confirmed = h.openConfirm();
  const prevented = h.pressEscape();
  assert.equal(prevented, true, 'the native Escape is handled by the app');
  assert.equal(h.modalClosed(), 1);
  assert.equal(await confirmed, false);
});

test('focus returns to the element that opened the dialog', async () => {
  const h = harness();
  const opener = h.dialog();
  h.document.activeElement = opener;
  const confirmed = h.openConfirm();
  assert.equal(h.focused.at(-1), h.cancelButton());

  h.cancelButton().emit('click');
  assert.equal(await confirmed, false);
  assert.equal(h.document.activeElement, opener, 'the page gets its focus back');
});

test('dialogs queue instead of stealing each other', async () => {
  const h = harness();
  const first = h.openAlert();
  const second = h.openAlert();
  assert.equal(h.modalShown(), 1, 'the second dialog waits');

  h.dialog().emit('cancel', { preventDefault() {} });
  assert.equal(await first, false);
  assert.equal(h.modalShown(), 2, 'the queued dialog opens after the first closes');
  h.dialog().emit('cancel', { preventDefault() {} });
  assert.equal(await second, false);
});