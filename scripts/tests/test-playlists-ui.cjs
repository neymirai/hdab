// Интерфейс плейлистов: чипы, выбор вида, создание/переименование/удаление
// и меню «Добавить в плейлист». Логика вырезана из renderer.js одним блоком
// и работает против фейкового DOM и фейкового моста: ни один настоящий
// вызов в базу не уходит.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const rendererSource = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');

const BLOCK_START = 'function activePlaylist() {';
const BLOCK_END = 'function setConnectionStatus(';

function playlistBlock() {
  const from = rendererSource.indexOf(BLOCK_START);
  const to = rendererSource.indexOf(BLOCK_END, from);
  assert.ok(from >= 0 && to > from, `Missing playlist block boundaries: ${BLOCK_START}`);
  return rendererSource.slice(from, to);
}

class FakeElement {
  constructor(tag, id) {
    this.tagName = tag;
    this.id = id || '';
    this.children = [];
    this.classes = new Set();
    this.listeners = new Map();
    this.attributes = new Map();
    this.dataset = {};
    this.hidden = false;
    this.value = '';
    this.type = '';
    this.title = '';
    this.style = {};
    this.rect = { top: 100, left: 50, right: 90, bottom: 130, width: 40, height: 30 };
    this.focused = 0;
    this._text = '';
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
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  // Текст собирается из детей: подписи чипа и пунктов меню живут в span-ах.
  // Собственный текст — у листьев, которым прямая запись и нужна.
  get textContent() {
    return this.children.length ? this.children.map(child => child.textContent).join('') : this._text;
  }
  set textContent(value) { this._text = String(value); this.children = []; }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  remove() { this.removed = true; }
  contains(node) {
    if (node === this) return true;
    return this.children.some(child => child.contains ? child.contains(node) : false);
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  emit(type, event = {}) {
    for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  insertAdjacentHTML() {}
  getBoundingClientRect() { return this.rect; }
  focus() { this.focused += 1; }
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const found = child.find ? child.find(predicate) : null;
      if (found) return found;
    }
    return null;
  }
}

function harness({ playlists = [], tracks = [] } = {}) {
  const registry = new Map();
  const element = id => {
    if (!registry.has(id)) registry.set(id, new FakeElement('div', id));
    return registry.get(id);
  };
  const created = [];
  const documentStub = {
    getElementById: element,
    createElement: tag => {
      const node = new FakeElement(tag);
      created.push(node);
      return node;
    },
    addEventListener() {}
  };

  const bridgeCalls = {
    createPlaylist: [],
    renamePlaylist: [],
    deletePlaylist: [],
    setPlaylistTracks: []
  };
  const alerts = [];
  const renders = [];
  const bridge = {
    createPlaylist: async name => {
      bridgeCalls.createPlaylist.push(name);
      return { id: `pl-${bridgeCalls.createPlaylist.length}`, name, createdAt: 'now', trackCount: 0, trackIds: [] };
    },
    renamePlaylist: async (playlistId, name) => {
      bridgeCalls.renamePlaylist.push({ playlistId, name });
      return { ok: true, id: playlistId, name };
    },
    deletePlaylist: async playlistId => {
      bridgeCalls.deletePlaylist.push(playlistId);
      return { ok: true, removed: true };
    },
    setPlaylistTracks: async (playlistId, trackIds) => {
      bridgeCalls.setPlaylistTracks.push({ playlistId, trackIds: [...trackIds] });
      return { ok: true, playlistId, trackIds: [...trackIds] };
    }
  };

  const context = vm.createContext({
    window: { hdab: bridge, innerWidth: 900, innerHeight: 700 },
    document: documentStub,
    console: { error() {}, warn() {}, info() {}, log() {} },
    t: key => key,
    i18n: { runtimeMessage: message => message },
    showAppAlert: async message => { alerts.push(message()); },
    // По умолчанию подтверждения и имена согласуются: диалог подтверждает,
    // промпт отдаёт строку из очереди, пустая очередь — отмена.
    showAppDialog: async () => true,
    showAppPrompt: async () => false,
    renderTracks: () => { renders.push(1); },
    playlists,
    tracks,
    activePlaylistId: null,
    current: 0,
    // Ссылки на узлы объявлены в renderer.js вне вырезаемого блока: их держит
    // песочница, как и состояние tracks/playlists.
    playlistsBar: element('playlists-bar'),
    libraryTitle: element('library-title'),
    createPlaylistButton: element('create-playlist'),
    renamePlaylistButton: element('rename-playlist'),
    deletePlaylistButton: element('delete-playlist'),
    playlistMenu: element('playlist-menu'),
    playlistMenuItems: element('playlist-menu-items')
  });
  vm.runInContext(playlistBlock(), context);
  // Мост в песочницу: аргументы-объекты (кнопки-якори) пересекают границу
  // миров как ссылки, поэтому API отдаёт настоящие элементы.
  vm.runInContext(`
    globalThis.__api = {
      open: (id, element) => openPlaylistMenu(id, element),
      toggle: (id, playlistId) => toggleTrackInPlaylist(id, playlistId),
      select: id => selectPlaylist(id),
      create: id => createPlaylistWithPrompt(id),
      rename: () => renameActivePlaylist(),
      remove: id => deletePlaylistById(id)
    };
  `, context);
  const run = code => vm.runInContext(code, context);
  const api = global => global.__api;

  // Меню имеет настоящие размеры в отличие от иконок-чипов.
  element('playlist-menu').rect = { top: 200, left: 200, right: 436, bottom: 400, width: 236, height: 200 };

  return {
    context,
    run,
    element,
    created,
    alerts,
    renders,
    bridgeCalls,
    api: () => api(context),
    playlistsBar: () => element('playlists-bar'),
    menu: () => element('playlist-menu'),
    libraryTitle: () => element('library-title'),
    trackCount: () => element('track-count'),
    renameButton: () => element('rename-playlist'),
    deleteButton: () => element('delete-playlist'),
    chips: () => [...element('playlists-bar').children],
    menuItems: () => [...element('playlist-menu-items').children],
    renderPlaylists: () => run('renderPlaylists()'),
    activePlaylistId: () => run('activePlaylistId'),
    current: () => run('current')
  };
}

function playlistFixture(id, name, trackIds) {
  return { id, name, createdAt: '2026-01-01T00:00:00.000Z', trackCount: trackIds.length, trackIds };
}

test('the playlists bar draws the library chip first and one chip per playlist', () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', ['t1', 't2']), playlistFixture('pl-2', 'Альбом', [])],
    tracks: [{ id: 't1' }, { id: 't2' }, { id: 't3' }]
  });
  h.renderPlaylists();

  const chips = h.chips();
  assert.equal(chips.length, 3, 'the library chip precedes the playlists');
  assert.equal(chips[0].getAttribute('aria-pressed'), 'true', 'the library view is selected by default');
  assert.equal(chips[0].className, 'playlist-chip active');
  assert.equal(chips[0].textContent, 'allTracks3');

  assert.equal(chips[1].dataset.playlistChip, 'pl-1');
  assert.equal(chips[1].classes.has('active'), false);
  const select = chips[1].children.find(child => child.dataset.playlistSelect === 'pl-1');
  assert.ok(select, 'the chip exposes a select button');
  // Класс кнопке обязателен: без него Chromium рисует ей свой фон кнопки —
  // белый прямоугольник под именем плейлиста.
  assert.equal(select.className, 'playlist-chip-select', 'the select button must carry its class');
  assert.equal(select.textContent, 'Вечернее2');
  const remove = chips[1].children.find(child => child.dataset.removePlaylist === 'pl-1');
  assert.ok(remove, 'the chip exposes a remove button');

  assert.equal(h.libraryTitle().textContent, 'allTracks');
  assert.equal(h.trackCount().textContent, '3');
  assert.equal(h.renameButton().hidden, true, 'rename waits for a playlist');
  assert.equal(h.deleteButton().hidden, true, 'delete waits for a playlist');
});

test('the active playlist names the panel and reveals its buttons', () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', ['t2'])],
    tracks: [{ id: 't1' }, { id: 't2' }]
  });
  h.api().select('pl-1');
  assert.equal(h.activePlaylistId(), 'pl-1');
  assert.equal(h.libraryTitle().textContent, 'Вечернее');
  assert.equal(h.trackCount().textContent, '1', 'the counter shows the playlist contents');
  assert.equal(h.renameButton().hidden, false);
  assert.equal(h.deleteButton().hidden, false);
  assert.equal(h.chips()[1].classes.has('active'), true);

  // Возврат к виду библиотеки: заголовок и счётчик снова про библиотеку.
  h.api().select(null);
  assert.equal(h.activePlaylistId(), null);
  assert.equal(h.libraryTitle().textContent, 'allTracks');
  assert.equal(h.trackCount().textContent, '2');
  assert.equal(h.renameButton().hidden, true);
});

test('an unknown playlist id falls back to the library view', () => {
  const h = harness({ playlists: [playlistFixture('pl-1', 'Вечернее', ['t1'])], tracks: [{ id: 't1' }] });
  h.api().select('ghost');
  assert.equal(h.activePlaylistId(), null, 'a deleted playlist must not block the view');
});

test('selecting a playlist keeps the playing track selected', () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', ['t2'])],
    tracks: [{ id: 't1' }, { id: 't2' }]
  });
  h.run('current = 1');
  h.api().select('pl-1');
  assert.equal(h.current(), 0, 'the playing track stays selected inside the playlist');

  h.api().select(null);
  assert.equal(h.current(), 1, 'the library view restores the selection');
});

test('creating a playlist names it, selects it and can seed the first track', async () => {
  const h = harness({ playlists: [], tracks: [{ id: 't1' }] });
  h.run('showAppPrompt = async () => "Вечернее"');
  await h.api().create('t1');
  assert.deepEqual(h.bridgeCalls.createPlaylist, ['Вечернее']);
  assert.deepEqual(h.bridgeCalls.setPlaylistTracks, [{ playlistId: 'pl-1', trackIds: ['t1'] }],
    'the track the menu was opened for lands in the new playlist');
  assert.equal(h.activePlaylistId(), 'pl-1', 'the new playlist opens immediately');
  assert.equal(h.context.playlists.length, 1);
  assert.equal(h.context.playlists[0].trackIds[0], 't1');
});

test('a playlist created without a track stays empty', async () => {
  const h = harness({ playlists: [], tracks: [] });
  h.run('showAppPrompt = async () => "Новое"');
  await h.api().create(null);
  assert.deepEqual(h.bridgeCalls.createPlaylist, ['Новое']);
  assert.deepEqual(h.bridgeCalls.setPlaylistTracks, [], 'an empty playlist writes nothing');
  assert.equal(h.activePlaylistId(), 'pl-1');
});

test('a cancelled name creates nothing', async () => {
  const h = harness({ playlists: [], tracks: [] });
  await h.api().create('t1');
  assert.deepEqual(h.bridgeCalls.createPlaylist, []);
  assert.equal(h.activePlaylistId(), null);
});

test('a failed creation reports the error', async () => {
  const h = harness({ playlists: [], tracks: [] });
  h.run('window.hdab.createPlaylist = async () => { throw new Error("база недоступна"); }');
  h.run('showAppPrompt = async () => "Вечернее"');
  await h.api().create('t1');
  assert.deepEqual(h.alerts, ['playlistCreateFailed']);
  assert.equal(h.context.playlists.length, 0);
});

test('renaming sends the current name to the prompt and updates the view', async () => {
  const h = harness({ playlists: [playlistFixture('pl-1', 'Вечернее', ['t1'])], tracks: [{ id: 't1' }] });
  h.api().select('pl-1');
  h.run('var prompts = []; showAppPrompt = async (options) => { prompts.push(options); return "Новое имя"; }');
  await h.api().rename();
  assert.equal(h.run('prompts[0].titleKey'), 'playlistRenameTitle');
  assert.equal(h.run('prompts[0].value'), 'Вечернее', 'the prompt pre-fills the current name');
  assert.deepEqual(h.bridgeCalls.renamePlaylist, [{ playlistId: 'pl-1', name: 'Новое имя' }]);
  assert.equal(h.context.playlists[0].name, 'Новое имя');
  assert.equal(h.libraryTitle().textContent, 'Новое имя');
});

test('deleting asks first and then removes only the chosen playlist', async () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', ['t1']), playlistFixture('pl-2', 'Альбом', [])],
    tracks: [{ id: 't1' }]
  });
  h.api().select('pl-2');
  // Отказ оставляет всё на месте.
  h.run('showAppDialog = async () => false');
  await h.api().remove('pl-2');
  assert.deepEqual(h.bridgeCalls.deletePlaylist, [], 'a cancelled deletion reaches no bridge');
  assert.equal(h.context.playlists.length, 2);

  h.run('showAppDialog = async () => true');
  await h.api().remove('pl-2');
  assert.deepEqual(h.bridgeCalls.deletePlaylist, ['pl-2']);
  assert.deepEqual(h.context.playlists.map(playlist => playlist.id), ['pl-1']);
  assert.equal(h.activePlaylistId(), null, 'the view falls back to the library');
});

test('the add menu lists every playlist with its membership pressed', () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', ['t1']), playlistFixture('pl-2', 'Альбом', [])],
    tracks: [{ id: 't1' }, { id: 't2' }]
  });
  h.api().open('t1', h.element('playlist-menu-new'));

  assert.equal(h.menu().classList.contains('hidden'), false);
  const items = h.menuItems();
  assert.equal(items.length, 2);
  assert.equal(items[0].textContent, 'Вечернее1');
  assert.equal(items[0].getAttribute('aria-pressed'), 'true', 'the member playlist reads as pressed');
  assert.equal(items[1].getAttribute('aria-pressed'), 'false');
});

test('an empty library explains that there are no playlists yet', () => {
  const h = harness({ playlists: [], tracks: [] });
  h.api().open('t1', h.element('playlist-menu-new'));
  assert.equal(h.menuItems()[0].textContent, 'playlistMenuEmpty');
});

test('toggling a track appends it, and toggling again removes it', async () => {
  const h = harness({ playlists: [playlistFixture('pl-1', 'Вечернее', ['t1'])], tracks: [{ id: 't1' }, { id: 't2' }] });
  h.api().open('t2', h.element('playlist-menu-new'));

  await h.api().toggle('t2', 'pl-1');
  assert.deepEqual(h.bridgeCalls.setPlaylistTracks, [{ playlistId: 'pl-1', trackIds: ['t1', 't2'] }],
    'adding appends to the existing order');
  assert.deepEqual(h.context.playlists[0].trackIds, ['t1', 't2']);
  assert.equal(h.menu().classList.contains('hidden'), true, 'a successful toggle closes the menu');

  h.api().open('t1', h.element('playlist-menu-new'));
  await h.api().toggle('t1', 'pl-1');
  assert.deepEqual(h.bridgeCalls.setPlaylistTracks[1], { playlistId: 'pl-1', trackIds: ['t2'] },
    'removing filters the id out, keeping the rest');
  assert.equal(h.context.playlists[0].trackCount, 1);
});

test('a failed membership write keeps the contents and reports the error', async () => {
  const h = harness({ playlists: [playlistFixture('pl-1', 'Вечернее', ['t1'])], tracks: [{ id: 't1' }, { id: 't2' }] });
  h.run('window.hdab.setPlaylistTracks = async () => { throw new Error("база недоступна"); }');
  await h.api().toggle('t2', 'pl-1');
  assert.deepEqual(h.context.playlists[0].trackIds, ['t1'], 'a failed write changes nothing');
  assert.deepEqual(h.alerts, ['playlistSaveFailed']);
  assert.equal(h.menu().classList.contains('hidden'), false, 'the menu stays open for a retry');
});

test('clicking the same add button closes the menu', () => {
  const h = harness({ playlists: [playlistFixture('pl-1', 'Вечернее', [])], tracks: [{ id: 't1' }] });
  const button = h.element('playlist-menu-new');
  h.api().open('t1', button);
  assert.equal(h.menu().classList.contains('hidden'), false);
  h.api().open('t1', button);
  assert.equal(h.menu().classList.contains('hidden'), true, 'a second click on the same anchor closes');
});

test('the menu stays inside the window', () => {
  const h = harness({ playlists: [playlistFixture('pl-1', 'Вечернее', [])], tracks: [{ id: 't1' }] });
  const button = h.element('playlist-menu-new');
  button.rect = { top: 660, left: 820, right: 860, bottom: 700, width: 40, height: 40 };
  h.api().open('t1', button);
  const left = Number(h.menu().style.left.replace('px', ''));
  const top = Number(h.menu().style.top.replace('px', ''));
  assert.ok(left >= 8 && left <= 900 - 236, 'the menu does not leave the left edge');
  assert.ok(top >= 8 && top <= 700, 'the menu does not leave the bottom edge');
});
