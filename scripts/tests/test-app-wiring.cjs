// Сквозная проверка проводов: грузит НАСТОЯЩИЙ src/main.js с моком Electron и
// вызывает реальный IPC-обработчик discord:connect. Нарезанные по маркерам
// тесты и статические контракты такой обрыв не видят: именно отсутствующий
// require в домене голоса ронял connect с ReferenceError.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
// Тест запускает настоящий main.js: автопроверка компонентов не должна уходить
// в сеть, даже если набор запущен вручную, а не через run-tests.
process.env.HDAB_DISABLE_COMPONENT_UPDATES = '1';
const APP_CHANNELS = [
  'files:pick', 'files:import-dropped', 'library:load', 'library:remove', 'library:reorder',
  'audio-capture:start-browser', 'audio-capture:stop-browser', 'audio-capture:set-browser-volume',
  'ytdlp:download',
  'app-language:load', 'app-language:save', 'discord:settings:load', 'discord:discover',
  'discord:connect', 'discord:disconnect',
  'updates:state', 'updates:check'
];

// Electron вне приложения недоступен: мок покрывает ровно тот API, который
// main.js и домены трогают при инициализации.
function mockElectron(userData) {
  const handlers = new Map();
  const created = [];
  let startupError = null;

  class BrowserWindow extends EventEmitter {
    constructor(options = {}) {
      super();
      this.options = options;
      this.webContents = new EventEmitter();
      this.webContents.id = 42;
      this.webContents.session = {
        setPermissionRequestHandler() {}, setPermissionCheckHandler() {}
      };
      this.webContents.isDestroyed = () => false;
      this.webContents.getURL = () => 'file:///index.html';
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.send = () => {};
      this.destroyed = false;
      created.push(this);
    }
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    setMenu() {}
    show() {}
    focus() {}
    isMinimized() { return false; }
    restore() {}
    isDestroyed() { return this.destroyed; }
  }

  const app = new EventEmitter();
  app.commandLine = { appendSwitch() {} };
  app.requestSingleInstanceLock = () => true;
  app.getPath = name => (name === 'userData' ? userData : userData);
  app.getAppPath = () => root;
  app.getVersion = () => '1.0.0';
  app.getName = () => 'Hjvfy Discord Audio Bot';
  app.isPackaged = false;
  app.quit = () => {};
  let readyResolve;
  app.whenReady = () => new Promise(resolve => { readyResolve = resolve; });

  return {
    electron: {
      app,
      BrowserWindow,
      ipcMain: {
        handle: (channel, fn) => handlers.set(channel, fn),
        on() {}, once() {}, removeHandler() {}, removeAllListeners() {}
      },
      // Ошибка запуска показывается диалогом: мок запоминает её, чтобы тест упал
      // сразу с текстом, а не повис на ожидании окна.
      dialog: { showErrorBox: (...args) => { startupError = args.join(' '); } },
      webContents: { fromId: () => null },
      protocol: { registerSchemesAsPrivileged() {}, handle() {} },
      session: {
        defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }
      },
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: value => Buffer.from(String(value)),
        decryptString: value => String(value)
      }
    },
    handlers,
    created,
    getStartupError() { return startupError; },
    resolveReady() { if (readyResolve) readyResolve(); }
  };
}

// discord.js остаётся настоящим, кроме Client: логин должен отказать сразу и
// без сети, чтобы проверка была детерминированной.
function stubDiscordClient() {
  const real = require('discord.js');
  const tokenError = Object.assign(new Error('invalid token'), { code: 'TokenInvalid' });
  class FakeClient {
    constructor(options) { this.options = options; this.user = { id: 'bot', tag: 'bot#0001' }; }
    login() { return Promise.reject(tokenError); }
    async destroy() {}
    on() {}
    once() {}
  }
  return { ...real, Client: FakeClient };
}

// Загрузчик требований остаётся пропатченным до конца набора: main.js зовёт
// require('electron') и внутри асинхронного whenReady, после возврата-loader
// настоящий модуль Electron отдал бы строку пути вместо API.
const originalLoad = Module._load;
test.after(() => { Module._load = originalLoad; });

function loadApplication() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-wiring-'));
  const mocked = mockElectron(userData);
  const discord = stubDiscordClient();
  const audioCapturePath = path.join(root, 'src', 'domains', 'audio-capture.js');
  const mainPath = path.join(root, 'src', 'main.js');

  Module._load = function patched(request, ...rest) {
    if (request === 'electron') return mocked.electron;
    if (request === 'discord.js') return discord;
    const loaded = originalLoad.call(this, request, ...rest);
    // Окно захвата не поднимаем: остальной API аудио-домена остаётся настоящим.
    if (String(request).endsWith('domains/audio-capture.js')) {
      return Object.assign({}, loaded, {
        createCaptureManager: () => ({
          waitUntilReady: () => Promise.resolve(),
          get captureWindow() { return null; },
          addSource: () => Promise.resolve(),
          stopSource() {}, setGain() {},
          get sources() { return []; }
        }),
        startIdleWatchdog() {}, stopIdleWatchdog() {}
      });
    }
    return loaded;
  };

  // Каждая загрузка — свежее приложение: кеш исходников проекта чистится
  // целиком, иначе домены держат мок и состояние предыдущего теста.
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(root)) delete require.cache[key];
  }
  require(mainPath);

  return { ...mocked, userData };
}

// Окно создаётся в конце инициализации, а инициализация базы (sql-wasm) может
// занять больше секунды: ждём появления окна, а не фиксированную паузу.
// Ошибка инициализации (диалог запуска) роняет тест сразу, с текстом.
async function waitForWindow(app, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!app.created.length && Date.now() < deadline) {
    if (app.getStartupError()) assert.fail(app.getStartupError());
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!app.created.length && app.getStartupError()) assert.fail(app.getStartupError());
  return app.created[0];
}
async function settleStartup(app) {
  app.resolveReady();
  await new Promise(resolve => setImmediate(resolve));
  return waitForWindow(app);
}

test('main.js registers every IPC channel', () => {
  const app = loadApplication();
  assert.deepEqual([...app.handlers.keys()].sort(), [...APP_CHANNELS].sort());
});

test('background exceptions are logged, not shown as a crash dialog', () => {
  loadApplication();
  // Обрыв TLS-сокета уже закрытой сессии иначе показывал диалог Electron.
  assert.ok(
    process.listenerCount('uncaughtException') >= 1,
    'uncaughtException must be handled'
  );
  assert.ok(
    process.listenerCount('unhandledRejection') >= 1,
    'unhandledRejection must be handled'
  );
});

test('discord:connect runs through the real domains and reports a rejected token', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  assert.ok(window, 'createWindow must produce a window');
  const connect = app.handlers.get('discord:connect');
  assert.equal(typeof connect, 'function', 'discord:connect must be registered');

  const result = await connect(
    { sender: window.webContents },
    { token: 'probe-token', guildId: 'guild', channelId: 'channel' }
  );
  // Путь прошёл: чистка сессии, вход, отказ токена и маппинг ошибки — всё
  // через настоящие домены. Раньше здесь падал setDiscordClient.
  assert.equal(result.ok, false);
  assert.equal(result.code, 'discordTokenInvalid');
});

test('discord:discover rejects an invalid token through the real domain', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const discover = app.handlers.get('discord:discover');
  const result = await discover(
    { sender: window.webContents },
    { token: 'probe-token' }
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'discordTokenInvalid');
});