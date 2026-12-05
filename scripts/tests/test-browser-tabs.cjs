// Вкладки встроенного браузера — ядро микшера и единственный крупный блок
// без тестов: создание, переключение, закрытие, порядок вкладок, индикатор
// звука и статусы захвата. Функции нарезаются из renderer.js и исполняются с
// фейковым DOM и фейковым window.hdab; i18n берётся настоящий, чтобы подписи
// и статусы проверялись так же, как их видит интерфейс.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const rendererSource = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');
const i18nSource = fs.readFileSync(path.join(root, 'src/i18n.js'), 'utf8');

// Нарезка исходника с проверкой границ: переименованный маркер роняет тест,
// а не оставляет пустой срез, который исполняется вхолостую.
function block(start, end) {
  const from = rendererSource.indexOf(start);
  const to = rendererSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in renderer: ${start}`);
  return rendererSource.slice(from, to);
}

function harness() {
  // --- Фейковый DOM: ровно тот API, которого касается код вкладок ---
  class FakeElement {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.parent = null;
      this.attributes = {};
      this.dataset = {};
      this.classes = new Set();
      this.listeners = new Map();
      this.textContent = '';
      this.title = '';
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.draggable = false;
      this.style = {};
      this.rect = { top: 0, height: 40, left: 0, width: 200 };
      this.webContentsId = tag === 'webview' ? 700 + nextWebContentsId++ : null;
      this.canGoBackValue = false;
    }
    set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
    get className() { return [...this.classes].join(' '); }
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
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    append(...kids) { kids.forEach(kid => this.appendChild(kid)); }
    insertBefore(node, reference) {
      // Настоящий insertBefore переносит узел: без удаления со старого места
      // повторная вставка дублировала бы его в списке.
      const existing = this.children.indexOf(node);
      if (existing >= 0) this.children.splice(existing, 1);
      node.parent = this;
      const at = reference ? this.children.indexOf(reference) : -1;
      if (at >= 0) this.children.splice(at, 0, node); else this.children.push(node);
      return node;
    }
    remove() {
      if (this.parent) {
        const at = this.parent.children.indexOf(this);
        if (at >= 0) this.parent.children.splice(at, 1);
        this.parent = null;
      }
    }
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(handler);
    }
    emit(type, event = {}) {
      for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
    }
    insertAdjacentHTML() {}
    getBoundingClientRect() { return this.rect; }
    contains(node) { return node === this || this.children.includes(node); }
    getWebContentsId() { return this.webContentsId; }
    canGoBack() { return this.canGoBackValue; }
    focus() {}
    select() {}
  }

  let nextWebContentsId = 0;
  const elementsById = new Map();
  const element = id => {
    if (!elementsById.has(id)) elementsById.set(id, new FakeElement('div'));
    return elementsById.get(id);
  };
  // Список вкладок изначально содержит кнопку «Новая вкладка»: новые вкладки
  // встают именно перед ней.
  element('browser-tabs').appendChild(element('new-browser-tab'));
  const navItems = [new FakeElement('button'), new FakeElement('button')];
  const documentStub = {
    activeElement: null,
    documentElement: { lang: 'ru' },
    getElementById: element,
    createElement: tag => new FakeElement(tag),
    querySelector: () => null,
    querySelectorAll: selector => (selector === '.nav' ? navItems : [])
  };

  // --- Мост window.hdab: фиксируем обращения к захвату ---
  const captureIpc = { start: [], stop: [], volume: [] };
  const sourceCallbacks = { ended: [], restored: [] };
  const navigations = [];
  let nextCaptureResult = () => Promise.resolve({ ok: true, message: 'capture-active' });
  const hdab = {
    startBrowserAudioCapture: (id, gain) => {
      captureIpc.start.push({ id, gain });
      return nextCaptureResult();
    },
    stopBrowserAudioCapture: id => { captureIpc.stop.push(id); return Promise.resolve({ ok: true }); },
    setBrowserAudioVolume: value => { captureIpc.volume.push(value); return Promise.resolve({ ok: true }); },
    onCaptureSourceEnded: callback => sourceCallbacks.ended.push(callback),
    onCaptureSourceRestored: callback => sourceCallbacks.restored.push(callback),
    onImportProgress() {}, onDiscordStatus() {}, onYtDlpProgress() {}, onUpdateStatus() {}
  };

  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    window: { hdab },
    document: documentStub,
    console: { error() {}, warn() {}, info() {}, log() {} },
    setTimeout: (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: id => timers.delete(id),
    Date,
    setDiscordConnectionMode() {},
    navigateToTab: () => navigations.push('browser'),
    playerBar: new FakeElement('div')
  });

  // Настоящий i18n: подписи вкладок и статусы захвата проверяются как в UI.
  vm.runInContext(i18nSource, context);
  vm.runInContext(`
    const i18n = window.hdabI18n;
    const t = (key, args) => i18n.t(key, args);
    const DEFAULT_BROWSER_URL = ${JSON.stringify((rendererSource.match(/const DEFAULT_BROWSER_URL = '([^']+)';/) || [])[1])};
    // Состояние вкладок живёт здесь же: срезы читают и пишут эти имена.
    const browserTabs = [];
    let activeBrowserTabId = null;
    let nextBrowserTabId = 1;
    let draggedTabId = null;
    let lastTabDropAt = 0;
    let activeSection = 'local';
    // Кэши узлы, которые нарезанный код берёт из document при загрузке.
    const audio = { volume: 1 };
    const browserUrlInput = document.getElementById('browser-url');
    const browserBackButton = document.getElementById('browser-back');
    const browserViewFrame = document.getElementById('browser-view-frame');
    const browserEmptyState = document.getElementById('browser-empty');
    const browserTabsList = document.getElementById('browser-tabs');
    const newBrowserTabButton = document.getElementById('new-browser-tab');
    const browserAudioStatus = document.getElementById('browser-audio-status');
    const volumeControl = document.getElementById('volume');
  `, context);

  // Статусы, захват, общая громкость и помощники вкладок.
  vm.runInContext(block('function getActiveBrowserTab() {', 'function setMasterVolume('), context);
  vm.runInContext(block('function setMasterVolume(', 'async function ensureBrowserAudioCapture('), context);
  vm.runInContext(block('async function ensureBrowserAudioCapture(', 'function createBrowserTabState('), context);
  // Создание, перетаскивание и закрытие.
  vm.runInContext(block('function createBrowserTabState(', 'function activateBrowserTab('), context);
  // Активация, кнопка «Назад», пустое состояние и выбор вкладки.
  vm.runInContext(block('function activateBrowserTab(', 'const libraryPanel'), context);
  // Подсветка навигации (без неё закрытие и реордер неполны).
  vm.runInContext(block('function updateNavHighlight() {', 'function navigateToTab('), context);
  vm.runInContext('globalThis.createBrowserTab = createBrowserTab; globalThis.updateNavHighlight = updateNavHighlight;', context);

  const run = code => vm.runInContext(code, context);
  const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  const firePendingTimers = () => {
    for (const [id, timer] of [...timers.entries()]) {
      timers.delete(id);
      timer.callback();
    }
  };

  return {
    captureIpc,
    sourceCallbacks,
    navigations,
    hdab,
    timers,
    document: documentStub,
    element,
    navItems,
    createTab: url => run(`createBrowserTab(${JSON.stringify(url)})`),
    tabs: () => run('browserTabs'),
    // Массив из песочницы принадлежит другому realm: сравнивать его через
    // deepEqual нельзя, разворачиваем в массив этого файла.
    tabIds: () => [...run('browserTabs')].map(tab => tab.id),
    activeTabId: () => run('activeBrowserTabId'),
    nextTabId: () => run('nextBrowserTabId'),
    lastDropAt: () => run('lastTabDropAt'),
    setLastDropAt: value => run(`lastTabDropAt = ${value}`),
    setCaptureResult: impl => { nextCaptureResult = impl; },
    run,
    flush,
    firePendingTimers,
    i18n: () => run('window.hdabI18n')
  };
}

const dragTransfer = () => ({
  effectAllowed: '',
  dropEffect: '',
  data: new Map(),
  setData(type, value) { this.data.set(type, value); },
  getData(type) { return this.data.get(type) || ''; }
});

test('the master volume reaches the mixer even without captured tabs', () => {
  const h = harness();
  h.run('setMasterVolume(0.25)');

  assert.equal(h.run('audio.volume'), 0.25);
  assert.deepEqual(h.captureIpc.volume, [0.25],
    'the main process holds the master value for future captures');
});

test('the master volume follows the local player and the mixer together', () => {
  const h = harness();
  h.run('setMasterVolume(1)');
  h.run('setMasterVolume(0.6)');
  assert.deepEqual(h.captureIpc.volume, [1, 0.6]);
  assert.equal(h.run('audio.volume'), 0.6);
});

test('a non-numeric volume change is ignored entirely', () => {
  const h = harness();
  h.run('setMasterVolume("loud")');
  assert.deepEqual(h.captureIpc.volume, [], 'a broken slider value must not reach the mixer');
  assert.equal(h.run('audio.volume'), 1, 'and must not move the local player');
});

test('a new tab builds its webview, nav item and listeners', () => {
  const h = harness();
  const tab = h.createTab('https://example.com');

  assert.equal(h.tabs().length, 1);
  assert.equal(h.nextTabId(), 2, 'ids grow monotonically');
  assert.equal(tab.view.getAttribute('src'), 'https://example.com');
  assert.equal(tab.wrapper.className, 'browser-tab-view');

  // Навигационный элемент встаёт над кнопкой «Новая вкладка».
  const list = h.element('browser-tabs');
  assert.equal(list.children[0], tab.navItem);
  assert.equal(list.children[1], h.element('new-browser-tab'));
  assert.equal(tab.navItem.dataset.browserTab, '1');
  // Крестик закрытия — часть вкладки: кнопки создания он не заменяет.
  assert.ok(
    tab.navItem.children.some(child => child.className === 'browser-tab-close'),
    'the tab keeps its close button'
  );

  // Все события, от которых зависит захват и индикатор звука.
  for (const type of ['dom-ready', 'media-started-playing', 'media-paused', 'page-title-updated', 'did-navigate']) {
    assert.ok(tab.view.listeners.has(type), `webview must listen for ${type}`);
  }
  // Пока заголовок не пришёл, подпись — позиция в списке.
  assert.equal(tab.labelElement.textContent, h.i18n().t('browserTabDefault', { n: 1 }));
  assert.deepEqual(h.captureIpc.start, [], 'capture waits for dom-ready');
});

test('dom-ready starts the capture once and syncs the volume', async () => {
  const h = harness();
  h.element('volume').value = '0.5';
  const tab = h.createTab();

  tab.view.emit('dom-ready');
  await h.flush();
  assert.deepEqual(h.captureIpc.start, [{ id: tab.view.getWebContentsId(), gain: 0.5 }]);
  assert.deepEqual(h.captureIpc.volume, [0.5], 'the slider value is pushed to the mixer');
  assert.equal(tab.captureRequested, true);
  assert.equal(tab.captureBusy, false);

  tab.view.emit('dom-ready');
  await h.flush();
  assert.equal(h.captureIpc.start.length, 1, 'a second dom-ready must not re-request capture');
});

test('a retrying result keeps the reconnect status on the tab', async () => {
  const h = harness();
  h.setCaptureResult(() => Promise.resolve({ ok: false, retrying: true, message: 'reconnecting-now' }));
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  await h.flush();

  assert.equal(tab.statusState.kind, 'raw');
  assert.equal(tab.statusState.raw, 'reconnecting-now');
  assert.equal(tab.captureRequested, true, 'the main process owns the retry, the renderer must not double it');
});

test('a failed capture arms exactly one retry timer', async () => {
  const h = harness();
  h.setCaptureResult(() => Promise.reject(new Error('capture refused')));
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  await h.flush();

  assert.equal(tab.captureRequested, false);
  assert.equal(tab.statusState.key, 'browserRetrying');
  assert.equal(h.timers.size, 1);
  assert.equal([...h.timers.values()][0].delay, 1500);

  h.setCaptureResult(() => Promise.resolve({ ok: true, message: 'capture-active' }));
  h.firePendingTimers();
  await h.flush();
  assert.equal(h.captureIpc.start.length, 2, 'the timer re-runs the capture request');
});

test('a non-retrying failure keeps captureRequested false and arms the renderer retry', async () => {
  const h = harness();
  h.setCaptureResult(() => Promise.resolve({ ok: false, retrying: false, message: 'tab is gone' }));
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  await h.flush();

  assert.equal(tab.captureRequested, false, 'nobody promised a reconnect, the tab stays retryable');
  assert.equal(tab.statusState.kind, 'key');
  assert.equal(tab.statusState.key, 'browserRetrying');
  assert.equal(tab.statusState.args.error, 'tab is gone');
  assert.equal(h.timers.size, 1, 'the renderer schedules its own retry');

  h.setCaptureResult(() => Promise.resolve({ ok: true, message: 'capture-active' }));
  h.firePendingTimers();
  await h.flush();
  assert.equal(h.captureIpc.start.length, 2, 'the armed timer re-runs the capture request');
  assert.equal(tab.captureRequested, true);
});

test('an applicationClosing refusal shows the message without arming a retry', async () => {
  const h = harness();
  h.setCaptureResult(() => Promise.resolve({ ok: false, retrying: false, code: 'applicationClosing', message: 'Приложение закрывается.' }));
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  await h.flush();

  assert.equal(tab.captureRequested, false);
  assert.equal(h.timers.size, 0, 'no retry loop while the app is closing');
  assert.equal(tab.statusState.kind, 'raw');
  assert.equal(tab.statusState.raw, h.i18n().t('applicationClosing'));
});

test('playing media lights the speaker on that tab only', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();

  first.view.emit('media-started-playing');
  assert.equal(first.navItem.classes.has('is-playing'), true);
  assert.equal(second.navItem.classes.has('is-playing'), false);

  first.view.emit('media-paused');
  assert.equal(first.navItem.classes.has('is-playing'), false);
});

test('a page title replaces the default label and follows the list position', () => {
  const h = harness();
  const first = h.createTab();
  h.createTab();
  assert.equal(first.labelElement.textContent, h.i18n().t('browserTabDefault', { n: 1 }));

  first.view.emit('page-title-updated', { title: '  Live set  ' });
  assert.equal(first.labelElement.textContent, 'Live set');
  assert.equal(first.selectButton.title, 'Live set');

  // Позиция, а не постоянный номер: после реордера подписи перенумеровываются.
  h.run('reorderBrowserTabs(2, 1, false)');
  const second = h.tabs()[0];
  assert.equal(second.labelElement.textContent, h.i18n().t('browserTabDefault', { n: 1 }));
});

test('activating a tab hides only inactive pages and syncs the address bar', () => {
  const h = harness();
  const first = h.createTab('https://one.example');
  const second = h.createTab('https://two.example');
  h.run('navigateToTab("browser")');

  h.run(`activateBrowserTab(${second.id})`);
  assert.equal(h.activeTabId(), second.id);
  assert.equal(second.wrapper.classes.has('hidden'), false);
  assert.equal(first.wrapper.classes.has('hidden'), true);
  assert.equal(h.element('browser-url').value, 'https://two.example', 'both pages stay loaded');

  // Навигация страницы активной вкладки пишется в адресную строку.
  second.view.emit('did-navigate', { url: 'https://two.example/watch', isMainFrame: true });
  assert.equal(h.element('browser-url').value, 'https://two.example/watch');
  // Неактивная вкладка адресную строку не трогает.
  first.view.emit('did-navigate', { url: 'https://one.example/other', isMainFrame: true });
  assert.equal(h.element('browser-url').value, 'https://two.example/watch');
});

test('closing a tab stops its capture and activates the neighbour on the left', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  const third = h.createTab();
  h.run(`activateBrowserTab(${second.id})`);
  h.run(`browserTabs[1].captureId = 555`);

  h.run(`closeBrowserTab(${second.id})`);
  assert.deepEqual(h.captureIpc.stop, [555], 'the closed tab must stop its capture');
  assert.equal(h.activeTabId(), first.id);
  assert.equal(h.tabs().length, 2);
  assert.equal(h.element('browser-tabs').children.includes(second.navItem), false);
  assert.equal(h.element('browser-view-frame').children.includes(second.wrapper), false);
  assert.equal(third.labelElement.textContent, h.i18n().t('browserTabDefault', { n: 2 }));

  // Закрытие последней вкладки возвращает панель в пустое состояние.
  h.run(`closeBrowserTab(${first.id})`);
  h.run(`closeBrowserTab(${third.id})`);
  assert.equal(h.activeTabId(), null);
  assert.equal(h.element('browser-empty').classes.has('hidden'), false);
  assert.equal(h.element('browser-url').disabled, true);
  assert.deepEqual(h.captureIpc.stop, [555], 'a tab without captureId must not call stop');
});

test('reorder keeps model and DOM in one order', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  const third = h.createTab();

  h.run(`reorderBrowserTabs(${first.id}, ${third.id}, true)`);
  assert.deepEqual(h.tabIds(), [second.id, third.id, first.id]);
  const list = h.element('browser-tabs');
  const navOrder = list.children.slice(0, 3).map(node => h.tabs().find(tab => tab.navItem === node).id);
  assert.deepEqual(navOrder, [second.id, third.id, first.id], 'the DOM must follow the model');

  // Перенос на себя и на отсутствующую вкладку — no-op.
  const order = h.tabIds();
  h.run(`reorderBrowserTabs(${first.id}, ${first.id}, true)`);
  h.run('reorderBrowserTabs(999, 1, false)');
  assert.deepEqual(h.tabIds(), order);
});

test('a click synthesised right after a drag must not switch tabs', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  h.run(`activateBrowserTab(${first.id})`);

  // Перетаскивание первой вкладки на вторую.
  first.navItem.emit('dragstart', { dataTransfer: dragTransfer() });
  second.navItem.emit('dragover', { clientY: 5, preventDefault() {}, dataTransfer: dragTransfer() });
  assert.equal(second.navItem.classes.has('drop-before'), true, 'the upper half marks drop-before');
  second.navItem.emit('drop', { clientY: 5, preventDefault() {}, dataTransfer: dragTransfer() });
  assert.deepEqual(h.tabIds(), [first.id, second.id]);
  assert.ok(h.lastDropAt() > 0, 'the drop time is remembered');

  // Синтезированный клик после drop (detail === 0 и свежая отметка) игнорируется.
  second.selectButton.emit('click', { detail: 0 });
  assert.equal(h.activeTabId(), first.id);

  // Настоящий клик позже открывает вкладку.
  h.setLastDropAt(Date.now() - 5000);
  second.selectButton.emit('click', { detail: 1 });
  assert.equal(h.activeTabId(), second.id);
  assert.deepEqual(h.navigations, ['browser']);
});

test('a keyboard Enter without a preceding drag activates the tab', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  h.run(`activateBrowserTab(${first.id})`);
  h.setLastDropAt(Date.now() - 5000);

  // Enter с клавиатуры приходит с detail === 0: прежняя проверка detail
  // блокировала активацию вкладки без мыши.
  second.selectButton.emit('click', { detail: 0 });
  assert.equal(h.activeTabId(), second.id);
  assert.deepEqual(h.navigations, ['browser']);
});

test('a drag that leaves towards a child button keeps the insertion mark', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  first.navItem.emit('dragstart', { dataTransfer: dragTransfer() });

  second.navItem.emit('dragover', { clientY: 35, preventDefault() {}, dataTransfer: dragTransfer() });
  assert.equal(second.navItem.classes.has('drop-after'), true);

  // Уход курсора на дочернюю кнопку — не уход с вкладки.
  second.navItem.emit('dragleave', { relatedTarget: second.selectButton });
  assert.equal(second.navItem.classes.has('drop-after'), true, 'a child must not clear the mark');

  // Уход с вкладки гасит маркер.
  second.navItem.emit('dragleave', { relatedTarget: null });
  assert.equal(second.navItem.classes.has('drop-after'), false);
});

test('capture source ended and restored move the tab status', () => {
  const h = harness();
  const tab = h.createTab();
  h.run('browserTabs[0].captureId = 700');

  h.sourceCallbacks.ended[0](700);
  assert.equal(tab.statusState.key, 'browserCaptureRestoring');

  h.sourceCallbacks.restored[0](700);
  assert.equal(tab.statusState.key, 'browserCaptureRestored');
  assert.equal(tab.captureRequested, true);

  // Событие чужого источника вкладку не трогает.
  h.sourceCallbacks.ended[0](999);
  assert.equal(tab.statusState.key, 'browserCaptureRestored');
});

test('a renderer crash resets the tab capture state', () => {
  const h = harness();
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  h.run('browserTabs[0].captureRequested = true');

  tab.view.emit('render-process-gone');
  assert.equal(tab.domReady, false);
  assert.equal(tab.captureRequested, false);
  assert.equal(tab.playing, false);
  assert.equal(tab.statusState.key, 'browserRestarting');
});