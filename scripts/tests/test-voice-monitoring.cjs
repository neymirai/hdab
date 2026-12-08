// Восстановление голосового соединения: кратковременные провалы транспорта
// (Ready → Signalling → Connecting → Ready) штатны и не терминальны; открытая
// Disconnected-фаза получает ограниченное окно rejoin(); 4014 (Discord сказал
// «не переподключаться») и дедлайн окна терминальны и публикуют voiceLost.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

// Голосовой код живёт в domains/discord-voice.js, константы — общие.
const voiceSource = fs.readFileSync(path.join(__dirname, '../../src/domains/discord-voice.js'), 'utf8');
const constantsSource = fs.readFileSync(path.join(__dirname, '../../src/constants.js'), 'utf8');

const BOT_REMOVED_FROM_CHANNEL_MESSAGE = constantsSource
  .match(/const BOT_REMOVED_FROM_CHANNEL_MESSAGE = (.*);/)[1];

function block(start, end) {
  const from = voiceSource.indexOf(start);
  const to = voiceSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in discord-voice: ${start}`);
  return voiceSource.slice(from, to);
}

function harness() {
  const connection = new EventEmitter();
  connection.state = { status: 'signalling' };
  connection.rejoin = () => { connection.rejoins += 1; return true; };
  connection.rejoins = 0;
  connection.destroy = () => { connection.destroyed = true; };
  connection.subscribe = () => {};
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const patches = [];
  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    connection, client, console: { error() {}, warn() {} },
    VoiceConnectionStatus: { Ready: 'ready', Connecting: 'connecting', Signalling: 'signalling', Disconnected: 'disconnected', Destroyed: 'destroyed' },
    discordState: { channel: { id: 'channel', name: 'Test' } },
    publishDiscordState: patch => patches.push(patch),
    setTimeout: (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: id => { timers.delete(id); },
    entersState: async () => {},
    disposeOpusPipeline() {}
  });
  vm.runInContext(`
    let discordGeneration = 1;
    let discordClient = client;
    const BOT_REMOVED_FROM_CHANNEL_MESSAGE = ${BOT_REMOVED_FROM_CHANNEL_MESSAGE};
    // Аксессоры состояния сессии (API домена discord-client): нарезанный код
    // домена голоса читает поколение и клиента только через них.
    const getDiscordGeneration = () => discordGeneration;
    const getDiscordClient = () => discordClient;
    function detachDiscordClient() {}
    ${block('// --- Восстановление голосового соединения ---', '// --- Состояние сессии ---')}
    ${block('let currentChannel = null;', 'function onPcmFrame(')}
    ${block('function attachVoiceConnectionMonitoring(', 'function disposeOpusPipeline(')}
    voiceConnection = connection;
    currentChannel = { id: 'channel', name: 'Test' };
    attachVoiceConnectionMonitoring(connection);
    attachDiscordClientMonitoring(client, 1);
  `, context);
  return {
    connection, client, patches, timers,
    get voiceConnection() { return vm.runInContext('voiceConnection', context); },
    change(status, extra = {}) {
      const old = connection.state;
      connection.state = { status, ...extra };
      connection.emit('stateChange', old, connection.state);
    },
    fireTimer(delay) {
      for (const [id, timer] of [...timers.entries()]) {
        if (timer.delay === delay) {
          timers.delete(id);
          timer.callback();
          return;
        }
      }
      throw new Error(`no timer with delay ${delay}; armed: ${[...timers.values()].map(t => t.delay)}`);
    }
  };
}

test('initial negotiation publishes joining and arms no recovery timers', () => {
  const h = harness();
  for (const status of ['connecting', 'signalling', 'disconnected', 'signalling']) h.change(status);
  assert.equal(h.timers.size, 0, 'no recovery timers before the first Ready');
  h.connection.emit('error', new Error('initial transport error'));
  h.client.emit('error', new Error('initial gateway error'));
  h.client.emit('shardDisconnect');
  assert.equal(h.timers.size, 0, 'gateway loss before the session is ready arms nothing either');
  h.change('ready');
  assert.equal(h.patches.at(-1).code, 'botConnected');
});

test('a post-Ready disconnect opens a recovery window and rejoins with backoff', () => {
  const h = harness();
  h.change('ready');
  h.change('disconnected');

  const notice = h.patches.at(-1);
  assert.equal(notice.phase, 'reconnecting');
  assert.equal(notice.code, 'botReconnecting');
  assert.equal(h.timers.size, 2, 'the deadline and the first rejoin attempt are armed');

  assert.equal(h.connection.rejoins, 1, 'the first rejoin attempt happens immediately');
  assert.ok([...h.timers.values()].some(timer => timer.delay === 3000), 'the next attempt is spaced 3 s');

  h.fireTimer(3000);
  h.fireTimer(3000);
  h.fireTimer(3000);
  assert.equal(h.connection.rejoins, 4, 'the budget is four attempts');
  assert.ok(![...h.timers.values()].some(timer => timer.delay === 3000), 'no fifth attempt is scheduled');
});

test('the recovery deadline without Ready ends in a terminal voiceLost', () => {
  const h = harness();
  h.change('ready');
  h.change('disconnected');
  h.fireTimer(3000);
  h.fireTimer(3000);
  h.fireTimer(3000);
  h.fireTimer(12000);
  const last = h.patches.at(-1);
  assert.equal(last.phase, 'error');
  assert.equal(last.code, 'voiceLost');
  assert.equal(last.audio, 'failed');
  assert.equal(h.timers.size, 0, 'no timers survive the terminal state');
  assert.equal(h.connection.rejoins, 4);
});

test('a 4014 close from Discord is never retried and fails fast', () => {
  const h = harness();
  h.change('ready');
  h.change('disconnected', { closeCode: 4014 });
  assert.equal(h.patches.at(-1).code, 'voiceLost');
  assert.equal(h.patches.at(-1).phase, 'error');
  assert.equal(h.connection.rejoins, 0, 'Discord asked not to reconnect');
  assert.equal(h.timers.size, 0);
});

test('a transport flap that recovers by itself reports botReconnected and disarms the window', () => {
  const h = harness();
  h.change('ready');
  h.change('signalling');
  assert.equal(h.patches.at(-1).phase, 'reconnecting');
  assert.equal(h.timers.size, 1, 'only the deadline is armed for library-driven recovery');
  h.change('ready');
  assert.equal(h.patches.at(-1).code, 'botReconnected');
  assert.equal(h.connection.rejoins, 0, 'recovery comes from the library, not from us');
  assert.equal(h.timers.size, 0);
});

test('a transport flap that never recovers fails at the deadline', () => {
  const h = harness();
  h.change('ready');
  h.change('signalling');
  h.change('connecting');
  h.fireTimer(12000);
  assert.equal(h.patches.at(-1).code, 'voiceLost');
  assert.equal(h.timers.size, 0);
});

test('a gateway drop alone is a neutral notice, not a terminal error', () => {
  const h = harness();
  h.change('ready');
  h.client.emit('shardDisconnect');
  assert.equal(h.patches.at(-1).phase, 'reconnecting');
  assert.equal(h.timers.size, 0, 'gateway loss arms no voice timers');
  h.client.emit('shardResume');
  assert.equal(h.patches.at(-1).code, 'botReconnected');
});

test('a raw socket error is logged-visible but neither fatal nor self-retrying', () => {
  const h = harness();
  h.change('ready');
  h.connection.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
  assert.equal(h.patches.at(-1).phase, 'reconnecting');
  assert.equal(h.timers.size, 0);
  assert.equal(h.connection.rejoins, 0);
});

test('external voice change to a kick clears any recovery window', () => {
  const h = harness();
  for (const destination of [null, 'other']) {
    const inner = harness();
    inner.change('ready');
    inner.change('signalling');
    assert.ok(inner.timers.size > 0, 'recovery window is armed before the kick');
    inner.client.emit('voiceStateUpdate', { channelId: 'channel' }, { id: 'bot', channelId: destination });
    assert.equal(inner.connection.destroyed, true);
    assert.equal(inner.timers.size, 0, 'the kick tears the recovery window down');
    assert.equal(inner.patches.at(-1).code, destination ? 'botMovedToChannel' : 'botKickedFromChannel');
    const count = inner.patches.length;
    inner.change('connecting');
    inner.client.emit('error', new Error('late voice error'));
    inner.client.emit('shardDisconnect');
    assert.equal(inner.patches.length, count, 'a terminated session stays silent');
  }
});

test('a destroyed connection clears the recovery window', () => {
  const h = harness();
  h.change('ready');
  h.change('signalling');
  assert.ok(h.timers.size > 0);
  h.change('destroyed');
  assert.equal(h.patches.at(-1).code, 'voiceConnectionClosed');
  assert.equal(h.timers.size, 0);

  const beforeKick = h.patches.length;
  h.client.emit('voiceStateUpdate', { channelId: 'channel' }, { id: 'bot', channelId: null });
  assert.equal(h.patches.length, beforeKick + 1, 'the kick is reported exactly once');
  assert.equal(h.patches.at(-1).code, 'botKickedFromChannel');
  h.client.emit('voiceStateUpdate', { channelId: 'channel' }, { id: 'bot', channelId: null });
  assert.equal(h.patches.length, beforeKick + 1, 'a terminated session stays silent');
  assert.equal(h.timers.size, 0);
});
