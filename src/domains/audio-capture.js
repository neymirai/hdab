/**
 * Домен захвата звука.
 *
 * Окно hdab-capture://internal/capture.html микширует источники (вкладки
 * браузера и локальный плеер) и отдаёт PCM-кадры. Main-процесс владеет окном
 * и связями: окно приходит инъекцией setMainWindow, пауза плеера — хуками
 * setPlayerHooks, а PCM-кадры менеджер получает единственным путём —
 * аргументом createCaptureManager.
 */

// Окно и IPC каналы захвата — единственный нужный здесь API Electron.
const { BrowserWindow, ipcMain, webContents } = require('electron');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { WebSocketServer } = require('ws');
// Тесты исполняют исходники через Module._compile, поэтому константы
// резолвим от фактического пути этого файла, а не от текущего каталога.
let CAPTURE_SCHEME = 'hdab-capture';
let CAPTURE_URL = 'hdab-capture://internal/capture.html';
let PCM_FRAME_BYTES = 960 * 2 * 2;
try {
  const captureConstants = require('../constants.js');
  CAPTURE_SCHEME = captureConstants.CAPTURE_SCHEME || CAPTURE_SCHEME;
  CAPTURE_URL = captureConstants.CAPTURE_URL || CAPTURE_URL;
  PCM_FRAME_BYTES = captureConstants.PCM_FRAME_BYTES || PCM_FRAME_BYTES;
} catch {}

// Инъекции из main-процесса.
let mainWindow = null;
let playerHooks = {
  suspend: () => {},
  resume: () => {}
};
let shutdownStarted = () => false;

function setMainWindow(window) {
  mainWindow = window || null;
}
function setPlayerHooks(hooks) {
  playerHooks = {
    suspend: hooks?.suspend || playerHooks.suspend,
    resume: hooks?.resume || playerHooks.resume
  };
}
function setShutdownGuard(provider) {
  shutdownStarted = typeof provider === 'function' ? provider : () => false;
}
function setCaptureStatusHook(hook) {
  captureStatusHook = typeof hook === 'function' ? hook : () => {};
}
function publishCaptureStatus(status, error = '') {
  captureStatusHook({ status, error });
}
const isWindowAlive = () => Boolean(mainWindow && !mainWindow.isDestroyed());
const mainContents = () => (isWindowAlive() ? mainWindow.webContents : null);

let captureManager = null;
const browserAudioBindings = new Map();
let browserAudioCaptureGain = 1;
let localAudioCaptureRetryTimer = null;
let localAudioCaptureRetryAttempts = 0;
let captureStatusHook = () => {};
const BROWSER_AUDIO_RECONNECT_BASE_MS = 350;
const BROWSER_AUDIO_RECONNECT_MAX_MS = 5_000;
const BROWSER_AUDIO_STABLE_MS = 30_000;
// Heartbeat WebSocket захвата: браузер отвечает на ping pong'ом автоматически
// (протокол WebSocket). Потерянный pong означает half-open TCP: событие close
// тогда не придёт никогда, кадры молча перестанут идти, и без heartbeat'а
// тишина в Discord была бы незаметна.
// Перезапуск окна при потере heartbeat — тот же путь, что и при capture:error.
const CAPTURE_HEARTBEAT_INTERVAL_MS = 5_000;
// Потолок backoff рестарта capture-окна: ранние попытки быстрые (восстановление
// после разового краша), при персистентном сбое окно не дёргается каждые 5 с.
const CAPTURE_RESTART_MAX_MS = 30_000;
// Лимита на число источников нет: звук всех вкладок микшируется в одном
// capture-окне, а не в отдельных стоках, поэтому десятки вкладок не
// растягивают окно и не расходуют ресурсы кратно.
function clampGain(value, fallback = 1) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback;
}

function detachBrowserAudioEvents(binding) {
  if (binding.reconnectTimer) {
    clearTimeout(binding.reconnectTimer);
    binding.reconnectTimer = null;
  }
  if (binding.stableTimer) {
    clearTimeout(binding.stableTimer);
    binding.stableTimer = null;
  }
  if (binding.handlers) {
    try {
      binding.contents.removeListener('audio-state-changed', binding.handlers.onAudioStateChanged);
      binding.contents.removeListener('media-started-playing', binding.handlers.onMediaStartedPlaying);
      binding.contents.removeListener('media-paused', binding.handlers.onMediaPaused);
      binding.contents.removeListener('did-finish-load', binding.handlers.onDidLoad);
      binding.contents.removeListener('destroyed', binding.handlers.onDestroyed);
    } catch {}
  }
  binding.handlers = null;
}

// Снимает привязку вкладки к захвату звука: вкладка закрыта, её WebContents
// уничтожен или приложение завершается. Сам источник в миксере останавливается
// отдельно через captureManager.stopSource().
function releaseBrowserAudioBinding(binding) {
  if (!binding) return;
  binding.released = true;
  binding.reconnectInFlight = null;
  detachBrowserAudioEvents(binding);
  if (browserAudioBindings.get(binding.id) === binding) browserAudioBindings.delete(binding.id);
  idleAudioState.playingTabs.delete(binding.id);
  scheduleAudioIdleCheck();
}

function clearAllBrowserAudioBindings(stopSources = false) {
  for (const binding of [...browserAudioBindings.values()]) {
    const sourceId = binding.id;
    releaseBrowserAudioBinding(binding);
    if (stopSources) captureManager?.stopSource(sourceId);
  }
}

function getBrowserReconnectDelay(binding) {
  const exponent = Math.min(binding.reconnectAttempts, 4);
  return Math.min(BROWSER_AUDIO_RECONNECT_MAX_MS, BROWSER_AUDIO_RECONNECT_BASE_MS * (2 ** exponent));
}

function scheduleBrowserAudioReconnect(binding, reason, requestedDelay = null) {
  if (!binding || binding.released || binding.contents.isDestroyed()) return;
  if (!captureManager || captureManager.destroyed) return;

  const sourceId = binding.id;
  if (captureManager.sources.has(sourceId) || captureManager.pendingSources.has(sourceId)) return;
  if (binding.reconnectInFlight) return;
  // Playback-started events can shorten a previously scheduled backoff so a
  // new video is not forced to wait for an old idle retry timer.
  if (binding.reconnectTimer) {
    if (requestedDelay === null) return;
    clearTimeout(binding.reconnectTimer);
    binding.reconnectTimer = null;
  }

  const delay = requestedDelay === null ? getBrowserReconnectDelay(binding) : Math.max(0, requestedDelay);

  binding.reconnectTimer = setTimeout(() => {
    binding.reconnectTimer = null;
    if (binding.released || binding.contents.isDestroyed()) return;
    if (captureManager.sources.has(sourceId) || captureManager.pendingSources.has(sourceId)) return;

    const contents = binding.contents;
    let reconnectError = null;
    const reconnectPromise = captureManager.addSource(contents, browserAudioCaptureGain)
      .then(() => {
        if (binding.released) {
          // Не останавливаем источник, если вкладка уже заново зарегистрирована.
          if (!browserAudioBindings.has(sourceId)) captureManager.stopSource(sourceId);
          return;
        }
        console.info(`Browser audio capture restored for WebContents ${sourceId} (${reason}).`);
      })
      .catch(error => {
        reconnectError = error;
      })
      .finally(() => {
        if (binding.released) return;
        binding.reconnectInFlight = null;
        if (reconnectError) {
          binding.reconnectAttempts += 1;
          console.warn(
            `Browser audio capture retry ${binding.reconnectAttempts} failed for WebContents ${sourceId}:`,
            reconnectError.message || reconnectError
          );
          scheduleBrowserAudioReconnect(binding, 'retry after capture error');
        }
      });

    binding.reconnectInFlight = reconnectPromise;
  }, delay);
}

// Регистрирует вкладку как источник звука (или возвращает уже существующую привязку).
function registerBrowserAudioBinding(contents) {
  const id = Number(contents.id);
  const existing = browserAudioBindings.get(id);
  if (existing && !existing.released && existing.contents === contents) return existing;
  if (existing) releaseBrowserAudioBinding(existing);

  const binding = {
    id,
    contents,
    released: false,
    playing: false,
    reconnectTimer: null,
    reconnectInFlight: null,
    reconnectAttempts: 0,
    stableTimer: null,
    handlers: null
  };
  binding.handlers = {
    onAudioStateChanged: event => {
      // Electron отдаёт audible внутри объекта события; старый второй аргумент
      // всегда был undefined, поэтому играющая вкладка считалась тишиной.
      const audible = typeof event?.audible === 'boolean' ? event.audible : contentsIsAudible(binding.contents);
      if (audible) {
        noteAudioActivity();
        binding.reconnectAttempts = 0;
        scheduleBrowserAudioReconnect(binding, 'audio-state-changed', 100);
      } else if (!binding.playing) {
        // Тишина в тихом участке видео — не повод считать вкладку остановленной:
        // решение принимает только состояние воспроизведения.
        scheduleAudioIdleCheck();
      }
    },
    onMediaStartedPlaying: () => {
      binding.playing = true;
      idleAudioState.playingTabs.add(binding.id);
      noteAudioActivity();
      binding.reconnectAttempts = 0;
      scheduleBrowserAudioReconnect(binding, 'media-started-playing', 100);
    },
    onMediaPaused: () => {
      binding.playing = false;
      if (!contentsIsAudible(binding.contents)) idleAudioState.playingTabs.delete(binding.id);
      scheduleAudioIdleCheck();
    },
    onDidLoad: () => {
      // Полная перезагрузка страницы останавливает медиа без media-paused.
      binding.playing = false;
      scheduleAudioIdleCheck();
    },
    onDestroyed: () => {
      if (binding.released) return;
      releaseBrowserAudioBinding(binding);
      captureManager?.stopSource(binding.id);
    }
  };
  contents.on('audio-state-changed', binding.handlers.onAudioStateChanged);
  contents.on('media-started-playing', binding.handlers.onMediaStartedPlaying);
  contents.on('media-paused', binding.handlers.onMediaPaused);
  contents.on('did-finish-load', binding.handlers.onDidLoad);
  contents.once('destroyed', binding.handlers.onDestroyed);
  browserAudioBindings.set(id, binding);
  // Вкладка могла уже играть до создания привязки — тогда событие audible
  // больше не придёт, поэтому начальное состояние берём у самого webContents.
  if (contentsIsAudible(contents)) {
    idleAudioState.playingTabs.add(id);
    noteAudioActivity();
  }
  return binding;
}

class AudioCaptureManager {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.sources = new Set();
    this.sourceRequestIds = new Map();
    this.desiredSources = new Map();
    this.pendingSources = new Map();
    this.serverReady = false;
    this.windowLoaded = false;
    this.windowReady = false;
    this.initSent = false;
    this.destroyed = false;
    this.captureWindow = null;
    this.captureSocket = null;
    this.restartTimer = null;
    this.restartAttempts = 0;
    this.heartbeatTimer = null;
    this.restoreSourcesAfterRestart = false;
    this.sourceRestoreTimer = null;
    this.sourceRestoreAttempts = 0;
    this.sourceRestoreInFlight = false;
    this.readyWaiters = [];
    this.lastCaptureFailure = null;
    this.socketToken = randomBytes(32).toString('hex');

    this.webSocketServer = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      // Worklet шлёт ровно один кадр 20 мс (stereo s16le) на сообщение; большее
      // сообщение — нарушение протокола, и сокет отбросит его сам.
      maxPayload: PCM_FRAME_BYTES,
      perMessageDeflate: false,
      verifyClient: ({ req }) => {
        try {
          const requestUrl = new URL(req.url, 'http://127.0.0.1');
          return requestUrl.searchParams.get('token') === this.socketToken;
        } catch {
          return false;
        }
      }
    });
    this.webSocketServer.on('connection', socket => {
      if (this.captureSocket && this.captureSocket !== socket && this.captureSocket.readyState === 1) {
        this.captureSocket.close(1012, 'Capture renderer replaced');
      }
      this.captureSocket = socket;
      socket.isAlive = true;
      socket.missedPongs = 0;
      socket.on('pong', () => {
        socket.isAlive = true;
        socket.missedPongs = 0;
      });
      socket.on('message', (data, isBinary) => {
        if (!isBinary || this.destroyed) return;
        this.onFrame(Buffer.isBuffer(data) ? data : Buffer.from(data));
      });
      socket.on('close', () => {
        if (this.captureSocket === socket) this.captureSocket = null;
      });
      socket.on('error', error => console.error('Audio capture WebSocket error:', error));
    });
    // Пока окно захвата живо, пингуем сокет: потеря pong перезапускает окно.
    this.heartbeatTimer = setInterval(() => this._heartbeatTick(), CAPTURE_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
    this.webSocketServer.once('listening', () => {
      this.serverReady = true;
      this._tryInitializeCaptureWindow();
    });
    this.webSocketServer.on('error', error => {
      console.error('Audio capture WebSocket server error:', error);
      if (!this.windowReady) this._rejectReadyWaiters(error);
    });

    ipcMain.on('capture:ready', this._handleCaptureReady);
    ipcMain.on('capture:error', this._handleCaptureError);
    ipcMain.on('capture:source-started', this._handleSourceStarted);
    ipcMain.on('capture:source-error', this._handleSourceError);
    ipcMain.on('capture:source-ended', this._handleSourceEnded);

    this._createCaptureWindow();
  }

  waitUntilReady(timeoutMs = 20_000) {
    if (this.destroyed) return Promise.reject(new Error('Аудиосистема уже закрыта.'));
    if (this.windowReady && this.captureWindow && !this.captureWindow.isDestroyed()) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter(item => item !== waiter);
        const lastFailure = this.lastCaptureFailure?.message
          ? ` Последняя ошибка: ${this.lastCaptureFailure.message}`
          : '';
        reject(new Error(`Скрытое окно аудиозахвата не завершило инициализацию за ${Math.round(timeoutMs / 1000)} секунд. Проверьте загрузку capture.html и AudioWorklet.${lastFailure}`));
      }, timeoutMs);
      this.readyWaiters.push(waiter);
    });
  }

  _resolveReadyWaiters() {
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  _rejectReadyWaiters(error) {
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  // Один тик heartbeat: если на прошлый ping не пришёл pong — сокет half-open,
  // режем его и перезапускаем окно захвата. Иначе audio идёт в никуда молча.
  // Режем только после ДВУХ пропущенных pong подряд: одиночный пропуск бывает,
  // когда главный процесс занят (например, синхронный экспорт базы) и событие
  // pong опаздывает, а ложный рестарт окна сам обрывает звук на время
  // восстановления. Настоящий half-open TCP не отвечает никогда и ловится
  // вторым тиком гарантированно.
  _heartbeatTick() {
    if (this.destroyed) return;
    const socket = this.captureSocket;
    if (!socket || socket.readyState !== 1) return;
    if (socket.isAlive === false) {
      socket.missedPongs = (socket.missedPongs || 0) + 1;
      if (socket.missedPongs < 2) {
        try { socket.ping(); } catch {}
        return;
      }
      console.error('Hjvfy Discord Audio Bot: audio capture WebSocket heartbeat lost; restarting the capture renderer.');
      try { socket.terminate(); } catch {}
      if (this.captureWindow) {
        this._handleCaptureWindowFailure(this.captureWindow, new Error('Audio capture WebSocket heartbeat lost.'));
      }
      return;
    }
    socket.isAlive = false;
    socket.missedPongs = 0;
    try { socket.ping(); } catch {}
  }

  _createCaptureWindow() {
    if (this.destroyed || (this.captureWindow && !this.captureWindow.isDestroyed())) return;

    this.windowLoaded = false;
    this.windowReady = false;
    this.initSent = false;

    const captureWindow = new BrowserWindow({
      width: 2,
      height: 2,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'audio', 'capture-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    this.captureWindow = captureWindow;

    captureWindow.webContents.once('did-finish-load', () => {
      if (this.captureWindow !== captureWindow || this.destroyed) return;
      this.windowLoaded = true;
      this._tryInitializeCaptureWindow();
    });
    captureWindow.webContents.on('render-process-gone', (_event, details) => {
      this._handleCaptureWindowFailure(
        captureWindow,
        new Error(`Audio capture renderer stopped: ${details.reason}`)
      );
    });
    captureWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (isMainFrame && errorCode !== -3) {
        this._handleCaptureWindowFailure(
          captureWindow,
          new Error(`Audio capture page failed to load (${errorCode}): ${errorDescription}`)
        );
      }
    });
    captureWindow.once('closed', () => {
      if (this.captureWindow !== captureWindow || this.destroyed) return;
      this._handleCaptureWindowFailure(
        captureWindow,
        new Error('Audio capture window closed unexpectedly.')
      );
    });

    captureWindow.loadURL(CAPTURE_URL).catch(error => {
      this._handleCaptureWindowFailure(captureWindow, error);
    });
  }

  _handleCaptureWindowFailure(captureWindow, error) {
    if (this.destroyed || this.captureWindow !== captureWindow) return;

    publishCaptureStatus('recovering', error?.message || String(error));
    console.error('Hjvfy Discord Audio Bot audio capture renderer failed; restarting it:', error);
    // A renderer exit is transient. Keep startup waiters alive while the
    // bounded restart loop recreates the hidden capture window. waitUntilReady
    // still rejects after its overall timeout if recovery never succeeds.
    this.lastCaptureFailure = error;
    this.captureWindow = null;
    this.windowLoaded = false;
    this.windowReady = false;
    this.initSent = false;
    this.restoreSourcesAfterRestart = this.desiredSources.size > 0;
    this.sources.clear();
    this.sourceRequestIds.clear();

    for (const [id, pending] of this.pendingSources) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingSources.delete(id);
    }

    if (this.captureSocket && this.captureSocket.readyState === 1) {
      try { this.captureSocket.close(1012, 'Restarting capture renderer'); } catch {}
    }
    this.captureSocket = null;

    try {
      if (!captureWindow.isDestroyed()) captureWindow.destroy();
    } catch {}

    this._scheduleCaptureWindowRestart(error.message || 'capture renderer failure');
  }

  _scheduleCaptureWindowRestart(reason) {
    if (this.destroyed || this.restartTimer) return;
    const exponent = Math.min(this.restartAttempts, 7);
    const delay = Math.min(CAPTURE_RESTART_MAX_MS, 350 * (2 ** exponent));
    this.restartAttempts += 1;
    console.warn(`Restarting audio capture renderer in ${delay} ms (${reason}).`);

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this._createCaptureWindow();
    }, delay);
  }

  _tryInitializeCaptureWindow() {
    if (
      !this.serverReady ||
      !this.windowLoaded ||
      this.initSent ||
      this.destroyed ||
      !this.captureWindow ||
      this.captureWindow.isDestroyed()
    ) return;

    const address = this.webSocketServer.address();
    if (!address || typeof address === 'string') return;

    this.initSent = true;
    this.captureWindow.webContents.send('capture:init', {
      port: address.port,
      token: this.socketToken
    });
  }

  _handleCaptureReady = event => {
    if (event.sender !== this.captureWindow?.webContents || this.destroyed) return;
    publishCaptureStatus('ready');
    this.windowReady = true;
    this.restartAttempts = 0;
    this.lastCaptureFailure = null;
    this._resolveReadyWaiters();

    if (this.restoreSourcesAfterRestart) {
      this.restoreSourcesAfterRestart = false;
      queueMicrotask(() => this._restoreDesiredSources());
    }

    if (idleAudioState.suspended) this.suspendCapture();
  };

  _handleCaptureError = (event, message) => {
    if (event.sender !== this.captureWindow?.webContents) return;
    publishCaptureStatus('failed', message || 'Unknown audio capture initialization error');
    const failedWindow = this.captureWindow;
    this._handleCaptureWindowFailure(
      failedWindow,
      new Error(message || 'Unknown audio capture initialization error')
    );
  };

  _handleSourceStarted = (event, id, requestId) => {
    if (event.sender !== this.captureWindow?.webContents) return;
    const sourceId = Number(id);
    // Источник мог стартовать уже после закрытия вкладки: addSource успел
    // пройти ожидание готовности, хотя stopSource уже удалил его из
    // desiredSources. Такой источник нужно сразу снять, иначе он удержит
    // уничтожаемый WebContents и оставит «зависшую» поверхность вкладки.
    if (!this.desiredSources.has(sourceId)) {
      this.stopSource(sourceId);
      return;
    }
    const pending = this.pendingSources.get(sourceId);
    if (!pending || pending.requestId !== requestId) {
      // A late response from an old request must not revive an ended source.
      this.captureWindow.webContents.send('capture:remove-source', sourceId, requestId);
      return;
    }
    this.sources.add(sourceId);
    this.sourceRequestIds.set(sourceId, requestId);
    if (isWindowAlive() && mainContents().id === sourceId) publishCaptureStatus('connected');
    clearTimeout(pending.timer);
    this.pendingSources.delete(sourceId);
    pending.resolve();
    // Пока источник ждал старта, его громкость могли изменить повторным
    // addSource: желаемое значение уже новое, а capture-окну ушло старое.
    const desired = this.desiredSources.get(sourceId);
    if (desired && desired.gain !== pending.gain) {
      this.captureWindow.webContents.send('capture:set-source-gain', sourceId, desired.gain);
    }
    const startedBinding = browserAudioBindings.get(sourceId);
    if (startedBinding) {
      if (startedBinding.stableTimer) clearTimeout(startedBinding.stableTimer);
      startedBinding.stableTimer = setTimeout(() => {
        startedBinding.stableTimer = null;
        startedBinding.reconnectAttempts = 0;
      }, BROWSER_AUDIO_STABLE_MS);
      if (isWindowAlive()) {
        mainContents().send('audio-capture:source-restored', sourceId);
      }
    }
  };

  _handleSourceError = (event, id, requestId, message) => {
    if (event.sender !== this.captureWindow?.webContents) return;
    const sourceId = Number(id);
    const isLocalSource = isWindowAlive() && mainContents().id === sourceId;
    const pending = this.pendingSources.get(sourceId);
    if (pending && pending.requestId === requestId) {
      clearTimeout(pending.timer);
      this.pendingSources.delete(sourceId);
      pending.reject(new Error(message || `Unable to capture audio source ${sourceId}`));
    } else if (this.sourceRequestIds.get(sourceId) !== requestId) {
      return;
    }
    this.sources.delete(sourceId);
    this.sourceRequestIds.delete(sourceId);
    if (isLocalSource) {
      publishCaptureStatus('failed', message || 'Local audio source failed');
      queueLocalAudioCaptureRetry(mainContents(), 350);
    }
    const failedBinding = browserAudioBindings.get(sourceId);
    if (failedBinding) {
      scheduleBrowserAudioReconnect(failedBinding, 'capture-source-error');
    }
  };

  _handleSourceEnded = (event, id, requestId) => {
    if (event.sender !== this.captureWindow?.webContents) return;
    const sourceId = Number(id);
    if (this.sourceRequestIds.get(sourceId) !== requestId) return;
    if (isWindowAlive() && mainContents().id === sourceId) {
      publishCaptureStatus('failed', 'Local audio source ended');
    }
    this.sources.delete(sourceId);
    this.sourceRequestIds.delete(sourceId);
    if (isWindowAlive()) {
      mainContents().send('audio-capture:source-ended', sourceId);
      if (mainContents().id === sourceId) {
        queueLocalAudioCaptureRetry(mainContents(), 350);
      }
    }
    const endedBinding = browserAudioBindings.get(sourceId);
    if (endedBinding) {
      if (endedBinding.stableTimer) {
        clearTimeout(endedBinding.stableTimer);
        endedBinding.stableTimer = null;
      }
      endedBinding.reconnectAttempts += 1;
      scheduleBrowserAudioReconnect(endedBinding, 'capture-track-ended');
    }
  };

  async _restoreDesiredSources() {
    if (this.destroyed || !this.windowReady || this.sourceRestoreInFlight) return;
    this.sourceRestoreInFlight = true;
    let failed = false;
    try {
      for (const [id, desired] of this.desiredSources) {
        if (!desired.contents || desired.contents.isDestroyed()) {
          this.stopSource(id);
          continue;
        }
        if (this.sources.has(id) || this.pendingSources.has(id)) continue;
        try {
          await this.addSource(desired.contents, desired.gain);
          console.info(`Restored audio capture for WebContents ${id}.`);
        } catch (error) {
          failed = true;
          console.error(`Could not restore audio capture for WebContents ${id}:`, error.message || error);
        }
      }
    } finally {
      this.sourceRestoreInFlight = false;
    }

    if (!failed || this.destroyed || !this.desiredSources.size) {
      this.sourceRestoreAttempts = 0;
      if (this.sourceRestoreTimer) clearTimeout(this.sourceRestoreTimer);
      this.sourceRestoreTimer = null;
      return;
    }

    if (!this.sourceRestoreTimer) {
      const delay = Math.min(5_000, 500 * (2 ** Math.min(this.sourceRestoreAttempts, 4)));
      this.sourceRestoreAttempts += 1;
      this.sourceRestoreTimer = setTimeout(() => {
        this.sourceRestoreTimer = null;
        this._restoreDesiredSources();
      }, delay);
      console.warn(`Retrying audio sources after capture restart in ${delay} ms.`);
    }
  }

  async addSource(sourceContents, gain = 1) {
    if (!sourceContents || sourceContents.isDestroyed()) {
      throw new Error('Источник аудио уже закрыт.');
    }

    const id = Number(sourceContents.id);
    const normalizedGain = clampGain(gain);
    // Запись хранится по ссылке: stopSource удаляет её, а повторный addSource
    // для того же id создаёт новую. Сравнение после ожидания отменяет именно
    // этот запуск, не затрагивая более новый.
    const desired = { contents: sourceContents, gain: normalizedGain };
    this.desiredSources.set(id, desired);
    await this.waitUntilReady();

    // Пока запрос ждал готовности, окно могло упасть или аудиосистема
    // закрыться: тогда captureWindow null, и обращение к нему ниже упало бы
    // TypeError вместо понятной ошибки.
    if (this.destroyed || !this.captureWindow || this.captureWindow.isDestroyed()) {
      throw new Error('Аудиосистема уже закрыта.');
    }

    // Пока ждали готовности capture-окна, вкладку могли закрыть. stopSource
    // удаляет desiredSources, но не может отменить addSource, который ещё не
    // дошёл до pendingSources: без этой проверки источник стартовал бы уже
    // после закрытия вкладки и удерживал её WebContents.
    if (this.desiredSources.get(id) !== desired) return;

    if (sourceContents.isDestroyed()) {
      this.desiredSources.delete(id);
      throw new Error('Источник аудио закрылся во время подключения.');
    }
    if (this.sources.has(id)) {
      this.setGain(id, normalizedGain);
      return;
    }

    const existingPending = this.pendingSources.get(id);
    if (existingPending) return existingPending.promise;

    const mediaSourceId = sourceContents.getMediaSourceId(this.captureWindow.webContents);
    const requestId = randomUUID();
    let resolvePending;
    let rejectPending;
    const promise = new Promise((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    const timer = setTimeout(() => {
      const pending = this.pendingSources.get(id);
      if (!pending || pending.promise !== promise) return;
      this.pendingSources.delete(id);
      rejectPending(new Error('Не удалось получить аудиопоток вкладки за 10 секунд.'));
      try { this.captureWindow?.webContents.send('capture:remove-source', id, requestId); } catch {}
    }, 10_000);

    this.pendingSources.set(id, {
      requestId,
      gain: normalizedGain,
      resolve: resolvePending,
      reject: rejectPending,
      timer,
      promise
    });
    try {
      this.captureWindow.webContents.send('capture:add-source', {
        id,
        requestId,
        mediaSourceId,
        gain: normalizedGain
      });
    } catch (error) {
      clearTimeout(timer);
      this.pendingSources.delete(id);
      rejectPending(error);
    }
    return promise;
  }

  stopSource(id, { keepDesired = false } = {}) {
    const sourceId = Number(id);
    if (!keepDesired) this.desiredSources.delete(sourceId);
    this.sources.delete(sourceId);
    this.sourceRequestIds.delete(sourceId);
    const pending = this.pendingSources.get(sourceId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingSources.delete(sourceId);
      if (keepDesired) pending.resolve();
      else pending.reject(new Error('Захват аудио отменён.'));
    }
    if (!this.destroyed && this.captureWindow && !this.captureWindow.isDestroyed() && this.windowReady) {
      this.captureWindow.webContents.send('capture:remove-source', sourceId);
    }
  }

  // Останавливает активный захват, но помнит, какие источники должны звучать:
  // после resumeCapture() они поднимаются заново через restoreDesiredSources().
  releaseLiveSources() {
    for (const sourceId of [...this.sources]) this.stopSource(sourceId, { keepDesired: true });
    for (const sourceId of [...this.pendingSources.keys()]) this.stopSource(sourceId, { keepDesired: true });
  }

  restoreDesiredSources() {
    if (this.destroyed || !this.desiredSources.size) return;
    this._restoreDesiredSources();
  }

  suspendCapture() {
    if (this.destroyed || !this.captureWindow || this.captureWindow.isDestroyed() || !this.windowReady) return;
    this.captureWindow.webContents.send('capture:suspend');
  }

  resumeCapture() {
    if (this.destroyed || !this.captureWindow || this.captureWindow.isDestroyed() || !this.windowReady) return;
    this.captureWindow.webContents.send('capture:resume');
  }

  setGain(id, value) {
    const sourceId = Number(id);
    const normalizedGain = clampGain(value);
    const desired = this.desiredSources.get(sourceId);
    if (desired) desired.gain = normalizedGain;
    if (!this.sources.has(sourceId) || this.destroyed || !this.windowReady) return;
    this.captureWindow.webContents.send('capture:set-source-gain', sourceId, normalizedGain);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.sourceRestoreTimer) {
      clearTimeout(this.sourceRestoreTimer);
      this.sourceRestoreTimer = null;
    }

    for (const [id, pending] of this.pendingSources) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Приложение закрывается.'));
      this.pendingSources.delete(id);
    }
    this._rejectReadyWaiters(new Error('Приложение закрывается.'));

    ipcMain.removeListener('capture:ready', this._handleCaptureReady);
    ipcMain.removeListener('capture:error', this._handleCaptureError);
    ipcMain.removeListener('capture:source-started', this._handleSourceStarted);
    ipcMain.removeListener('capture:source-error', this._handleSourceError);
    ipcMain.removeListener('capture:source-ended', this._handleSourceEnded);

    try { if (this.captureSocket && this.captureSocket.readyState === 1) this.captureSocket.close(1001, 'Application closing'); } catch {}
    this.captureSocket = null;
    this.sources.clear();
    this.sourceRequestIds.clear();
    this.desiredSources.clear();
    try { this.webSocketServer.close(); } catch {}
    try { if (this.captureWindow && !this.captureWindow.isDestroyed()) this.captureWindow.destroy(); } catch {}
    this.captureWindow = null;
  }
}

function queueLocalAudioCaptureRetry(contents, requestedDelay = null) {
  if (
    shutdownStarted() || !contents || contents.isDestroyed() ||
    !isWindowAlive() || mainContents() !== contents || localAudioCaptureRetryTimer
  ) return;
  const exponent = Math.min(localAudioCaptureRetryAttempts, 4);
  const delay = requestedDelay === null ? Math.min(5_000, 350 * (2 ** exponent)) : requestedDelay;
  localAudioCaptureRetryTimer = setTimeout(() => {
    localAudioCaptureRetryTimer = null;
    if (mainContents() === contents) attachLocalAudioCapture(contents);
  }, delay);
}

// Отключение захвата при простое: пока ничего не звучит, Chromium не держит
// ни захват вкладок, ни AudioWorklet, ни кодирование тишины в Discord.
const AUDIO_IDLE_TIMEOUT_MS = 20_000;
// Пока захват отключён, состояние вкладок сверяется по факту: событие можно
// пропустить (привязка создана на уже играющей вкладке), и звук остался бы
// в тишине до следующего события медиа.
const AUDIO_IDLE_WATCHDOG_MS = 5_000;
const idleAudioState = {
  localPlaying: false,
  playingTabs: new Set(),
  timer: null,
  watchdog: null,
  suspended: false
};

function contentsIsAudible(contents) {
  if (!contents || contents.isDestroyed()) return false;
  try {
    return contents.isCurrentlyAudible();
  } catch {
    return false;
  }
}

// Активность — это воспроизведение, а не звучание: в тихих участках видео
// Chromium перестаёт считать вкладку audible, хотя воспроизведение идёт.
function syncPlayingTabs() {
  for (const binding of browserAudioBindings.values()) {
    if (binding.released) {
      idleAudioState.playingTabs.delete(binding.id);
      continue;
    }
    if (binding.playing || contentsIsAudible(binding.contents)) idleAudioState.playingTabs.add(binding.id);
    else idleAudioState.playingTabs.delete(binding.id);
  }
}

function audioIsActive() {
  // Локальный плеер считается активным и по IPC от renderer, и по факту
  // звучания окна: IPC может опоздать или потеряться (перезагрузка renderer).
  const localWindowAudible = Boolean(isWindowAlive() && contentsIsAudible(mainContents()));
  syncPlayingTabs();
  return idleAudioState.localPlaying || localWindowAudible || idleAudioState.playingTabs.size > 0;
}

function cancelAudioIdleTimer() {
  if (idleAudioState.timer) {
    clearTimeout(idleAudioState.timer);
    idleAudioState.timer = null;
  }
}

function scheduleAudioIdleCheck() {
  cancelAudioIdleTimer();
  if (shutdownStarted()) return;
  if (audioIsActive()) return;
  idleAudioState.timer = setTimeout(() => {
    idleAudioState.timer = null;
    if (!audioIsActive() && !shutdownStarted()) suspendAudioCapture();
  }, AUDIO_IDLE_TIMEOUT_MS);
  idleAudioState.timer.unref?.();
}

function stopIdleWatchdog() {
  if (idleAudioState.watchdog) {
    clearInterval(idleAudioState.watchdog);
    idleAudioState.watchdog = null;
  }
}

function startIdleWatchdog() {
  stopIdleWatchdog();
  idleAudioState.watchdog = setInterval(() => {
    if (shutdownStarted() || !idleAudioState.suspended) return;
    if (audioIsActive()) noteAudioActivity();
  }, AUDIO_IDLE_WATCHDOG_MS);
  idleAudioState.watchdog.unref?.();
}

function suspendAudioCapture() {
  if (idleAudioState.suspended || shutdownStarted()) return;
  idleAudioState.suspended = true;
  captureManager?.releaseLiveSources();
  captureManager?.suspendCapture();
  playerHooks.suspend();
  startIdleWatchdog();
  console.info('Hjvfy Discord Audio Bot: audio capture suspended (nothing is playing).');
}

function resumeAudioCapture() {
  if (!idleAudioState.suspended) return;
  idleAudioState.suspended = false;
  stopIdleWatchdog();
  captureManager?.resumeCapture();
  // Источники были освобождены при остановке — возвращаем их, иначе играющая
  // вкладка осталась бы без звука до следующего события медиа.
  captureManager?.restoreDesiredSources();
  playerHooks.resume();
  console.info('Hjvfy Discord Audio Bot: audio capture resumed.');
}

function ensureLocalAudioCapture() {
  if (!idleAudioState.localPlaying || !isWindowAlive()) return;
  const id = Number(mainContents().id);
  if (captureManager?.sources.has(id) || captureManager?.pendingSources.has(id)) return;
  attachLocalAudioCapture(mainContents());
}

function noteAudioActivity() {
  if (shutdownStarted()) return;
  cancelAudioIdleTimer();
  if (idleAudioState.suspended) {
    resumeAudioCapture();
    ensureLocalAudioCapture();
  }
}

async function attachLocalAudioCapture(contents) {
  if (shutdownStarted() || !contents || contents.isDestroyed() || !captureManager || captureManager.destroyed) return;
  try {
    await captureManager.addSource(contents, 1);
    localAudioCaptureRetryAttempts = 0;
    if (localAudioCaptureRetryTimer) clearTimeout(localAudioCaptureRetryTimer);
    localAudioCaptureRetryTimer = null;
    console.info('Hjvfy Discord Audio Bot local player audio capture is ready.');
  } catch (error) {
    if (shutdownStarted() || contents.isDestroyed() || mainContents() !== contents) return;
    const exponent = Math.min(localAudioCaptureRetryAttempts, 4);
    const delay = Math.min(5_000, 350 * (2 ** exponent));
    localAudioCaptureRetryAttempts += 1;
    console.warn(`Local player audio capture failed; retrying in ${delay} ms:`, error.message || error);
    queueLocalAudioCaptureRetry(contents, delay);
  }
}

module.exports = {
  setMainWindow,
  setPlayerHooks,
  setCaptureStatusHook,
  setShutdownGuard,
  createCaptureManager: onFrame => {
    captureManager = new AudioCaptureManager(onFrame);
    return captureManager;
  },
  // Повторный подъём после destroy: на darwin закрытое окно не завершает
  // приложение, и при следующем activate main.js пересоздаёт менеджер вместе
  // с новым окном. Живой менеджер возвращается как есть.
  ensureCaptureManager(onFrame) {
    if (captureManager && !captureManager.destroyed) return captureManager;
    captureManager = new AudioCaptureManager(onFrame);
    return captureManager;
  },
  getCaptureManager: () => captureManager,
  startBrowserAudioCapture(webContentsId, gain) {
    const id = Number(webContentsId);
    const contents = webContents.fromId(id);
    if (!contents) throw new Error('Встроенная вкладка браузера не найдена или недоступна.');
    // Проверки идут до регистрации привязки: иначе неудачный старт оставил бы
    // обработчики вкладки и запись в browserAudioBindings без источника.
    if (shutdownStarted()) throw new Error('Приложение закрывается.');
    if (!captureManager || captureManager.destroyed) {
      throw new Error('Захват звука ещё не готов.');
    }
    // Звук всех вкладок смешивается: к уже подключённым добавляется ещё одна.
    const binding = registerBrowserAudioBinding(contents);
    browserAudioCaptureGain = clampGain(gain);
    return captureManager.addSource(contents, browserAudioCaptureGain);
  },
  stopBrowserAudioCapture(webContentsId) {
    const binding = browserAudioBindings.get(Number(webContentsId));
    if (binding) releaseBrowserAudioBinding(binding);
    captureManager?.stopSource(Number(webContentsId));
    return { ok: true };
  },
  // Повтор захвата по id WebContents: привязка уже содержит счётчик попыток.
  scheduleBrowserAudioReconnectByContents(webContentsId, reason) {
    const binding = browserAudioBindings.get(Number(webContentsId));
    if (!binding) return false;
    binding.reconnectAttempts += 1;
    scheduleBrowserAudioReconnect(binding, reason);
    return true;
  },
  // Громкость браузерных источников (вкладки). Локальный плеер намеренно
  // исключаем: его громкость задаёт элемент <audio>, и повторное ослабление
  // в микшере означало бы двойное затухание в Discord при тихом ползунке
  // (Gain элемента × gain источника). Локальный путь остаётся «как слышу —
  // так и уходит в эфир»: capture gain всегда 1.
  setBrowserAudioVolume(value) {
    browserAudioCaptureGain = clampGain(value);
    const localId = isWindowAlive() ? Number(mainContents().id) : null;
    for (const id of captureManager?.sources || []) {
      if (id === localId) continue;
      captureManager.setGain(id, browserAudioCaptureGain);
    }
    return { ok: true };
  },
  clearAllBrowserAudioBindings,
  resumeCaptureForPlayback() {
    if (shutdownStarted() || !idleAudioState.localPlaying) return false;
    noteAudioActivity();
    ensureLocalAudioCapture();
    return !idleAudioState.suspended;
  },
  restartCaptureForPlayback() {
    if (shutdownStarted() || !isWindowAlive()) return false;
    const contents = mainContents();
    const manager = captureManager;
    if (!manager || manager.destroyed) return false;

    if (idleAudioState.localPlaying || contentsIsAudible(contents)) {
      noteAudioActivity();
    } else if (idleAudioState.suspended) {
      resumeAudioCapture();
      scheduleAudioIdleCheck();
    }

    const id = Number(contents.id);
    if (idleAudioState.localPlaying || contentsIsAudible(contents)) {
      manager.stopSource(id, { keepDesired: true });
      attachLocalAudioCapture(contents);
    }
    return !idleAudioState.suspended;
  },
  handleLocalAudioPlaying(playing) {
    // IPC приходит от событий play/pause/ended/error элемента <audio>: это
    // самый ранний сигнал о локальном плеере, его и держим в флаге. Флаг
    // участвует в audioIsActive() и разрешает «дозвон» ensureLocalAudioCapture.
    idleAudioState.localPlaying = Boolean(playing);
    if (playing) {
      publishCaptureStatus('playing');
      noteAudioActivity();
      ensureLocalAudioCapture();
    } else {
      publishCaptureStatus('paused');
      scheduleAudioIdleCheck();
    }
  },
  startIdleWatchdog,
  stopIdleWatchdog,
  resetLocalAudioState() {
    cancelAudioIdleTimer();
    stopIdleWatchdog();
    publishCaptureStatus('idle');
    idleAudioState.localPlaying = false;
    if (localAudioCaptureRetryTimer) clearTimeout(localAudioCaptureRetryTimer);
    localAudioCaptureRetryTimer = null;
    localAudioCaptureRetryAttempts = 0;
    clearAllBrowserAudioBindings();
    captureManager?.destroy();
  },
  isRegisteredAudioSource(contents) {
    if (!contents || contents.isDestroyed()) return false;
    const sourceId = Number(contents.id);
    const desired = captureManager?.desiredSources?.get(sourceId);
    if (!desired || desired.contents?.id !== sourceId) return false;

    // Electron's permission callbacks can expose a wrapper whose identity is
    // not the same JS object retained by the capture manager.
    const registeredContents = webContents.fromId(sourceId);
    if (!registeredContents || registeredContents !== desired.contents || registeredContents.isDestroyed()) {
      return false;
    }
    if (registeredContents === mainContents()) return true; // local file player
    try {
      return registeredContents.getType() === 'webview' &&
        browserAudioBindings.has(sourceId) &&
        registeredContents.hostWebContents === mainContents();
    } catch {
      return false;
    }
  },
  attachLocalAudioCapture,
  ensureLocalAudioCapture,
  registerBrowserAudioBinding,
  scheduleAudioIdleCheck,
  cancelAudioIdleTimer,
  audioIsActive,
  getBrowserAudioBindings: () => browserAudioBindings,
  getIdleState: () => idleAudioState,
  AudioCaptureManager,
  // Точки инъекции для тестов и отладки.
  setCaptureManager(manager) { captureManager = manager; },
  setWindow(window) { setMainWindow(window); },
  stopLocalPlayback(contents) {
    if (!contents || contents.isDestroyed()) return;
    // Новая страница или пересоздание renderer: сигнал «играю» от старого
    // документа больше не актуален, иначе флаг localPlaying навсегда
    // заблокировал бы переход захвата в простой.
    if (mainContents() === contents) {
      idleAudioState.localPlaying = false;
      publishCaptureStatus('idle');
    }
    captureManager?.stopSource(contents.id);
  }
};
