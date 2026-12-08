// Exercises the real capture-preload.js: idle suspend/resume handlers must
// pause and resume the AudioContext, and add-source must resume it as well.
const Module = require('module');
const path = require('path');

const handlers = new Map();
class FakeContext {
  constructor() { this.state = 'running'; this.destination = {}; }
  addModule() { return Promise.resolve(); }
  get audioWorklet() { return { addModule: () => Promise.resolve() }; }
  resume() { this.state = 'running'; return Promise.resolve(); }
  suspend() { this.state = 'suspended'; return Promise.resolve(); }
  createGain() {
    const param = { value: 1, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {}, linearRampToValueAtTime() {} };
    return { gain: param, connect() {}, disconnect() {} };
  }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createMediaStreamDestination() { return { stream: {}, connect() {} }; }
}
const contexts = [];
global.AudioContext = class extends FakeContext { constructor() { super(); contexts.push(this); } };
global.AudioWorkletNode = class { constructor() { this.port = { onmessage: null, postMessage() {} }; } connect() {} disconnect() {} };
global.WebSocket = class {
  static OPEN = 1;
  constructor() { this.readyState = 1; setTimeout(() => this.onopen && this.onopen(), 0); }
  addEventListener(type, fn) { if (type === 'open') setTimeout(fn, 0); }
  removeEventListener() {}
  send() {} close() {}
};
global.window = {
  AudioContext: global.AudioContext,
  setInterval: setInterval,
  clearInterval: clearInterval,
  performance: { now: () => Date.now() },
  location: { href: 'https://hdab-capture.internal/capture.html' },
  addEventListener() {}
};
global.performance = global.window.performance;
global.location = { href: 'https://hdab-capture.internal/capture.html' };
Object.defineProperty(global, 'navigator', { value: { mediaDevices: { getUserMedia: () => Promise.resolve({ getAudioTracks: () => [{ readyState: 'live', stop() {}, addEventListener() {}, removeEventListener() {} }], getTracks: () => [{ readyState: 'live', stop() {}, addEventListener() {}, removeEventListener() {} }] }) } }, configurable: true });
global.MediaStream = class {};

const electronStub = {
  ipcRenderer: {
    on: (channel, fn) => handlers.set(channel, fn),
    send: () => {},
    invoke: () => Promise.resolve()
  }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return electronStub;
  return origLoad.apply(this, arguments);
};

// Watchdog audio-контекста стартует при init: перехватываем его интервал,
// чтобы в тесте дёргать тик вручную, не дожидаясь 5 секунд.
const watchdogTicks = [];
const realSetInterval = global.setInterval;
global.setInterval = function (fn, delay, ...args) {
  if (delay === 5000) { watchdogTicks.push(fn); return watchdogTicks.length; }
  return realSetInterval.call(global, fn, delay, ...args);
};

require(path.join(__dirname, '../../src/audio/capture-preload.js'));

(async () => {
  const init = handlers.get('capture:init');
  if (!init) throw new Error('capture:init handler missing');
  await init({}, { port: 5000, token: 'tok' });

  // wait for websocket open + worklet node creation
  await new Promise(r => setTimeout(r, 50));
  const ctx = contexts[0];
  if (!ctx) throw new Error('AudioContext was not created');
  if (!handlers.has('capture:suspend') || !handlers.has('capture:resume')) {
    throw new Error('idle handlers missing');
  }

  handlers.get('capture:suspend')({});
  await new Promise(r => setTimeout(r, 10));
  if (ctx.state !== 'suspended') throw new Error('suspend handler did not suspend the context');

  handlers.get('capture:resume')({});
  await new Promise(r => setTimeout(r, 10));
  if (ctx.state !== 'running') throw new Error('resume handler did not resume the context');

  // A source added while suspended must bring the context back by itself.
  handlers.get('capture:suspend')({});
  await new Promise(r => setTimeout(r, 10));
  await handlers.get('capture:add-source')({}, { id: 7, requestId: 'r1', mediaSourceId: 'tab-7', gain: 1 });
  await new Promise(r => setTimeout(r, 20));
  if (ctx.state !== 'running') throw new Error('add-source did not resume a suspended context');

  // Watchdog: Chromium сам приостановил audio-часы скрытого окна, пока источник
  // подключён (heartbeat сокета при этом жив, так что main ничего не заметит) —
  // watchdog обязан разбудить контекст, иначе кадры молча перестают идти.
  if (watchdogTicks.length !== 1) throw new Error('context watchdog interval was not started on init');
  await ctx.suspend();
  if (ctx.state !== 'suspended') throw new Error('setup: context did not suspend');
  watchdogTicks[0]();
  await new Promise(r => setTimeout(r, 10));
  if (ctx.state !== 'running') throw new Error('watchdog did not resume a suspended context with an active source');

  // При штатном простое main снял источники до capture:suspend — watchdog не
  // должен отменять suspend, иначе захват не уснёт и будет гонять тишину.
  handlers.get('capture:remove-source')({}, 7);
  await ctx.suspend();
  watchdogTicks[0]();
  await new Promise(r => setTimeout(r, 10));
  if (ctx.state !== 'suspended') throw new Error('watchdog must not resume the context during idle suspend (no sources)');

  console.log('capture-preload idle test passed: suspend, resume, add-source and the context watchdog all behave');
})().catch(error => { console.error('FAILED:', error.message); process.exit(1); });
