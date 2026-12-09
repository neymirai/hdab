// Восстановление голосового соединения: транспорт переподключается сам,
// Disconnected получает повторный rejoin с backoff; 4014 (Discord запретил
// переподключение) остаётся терминальным.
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
    const recoveryEvents = [];
    let handleGatewayLoss = event => recoveryEvents.push(event);
    const clearGatewayRecoveryHook = () => handleGatewayLoss({ type: 'sessionEnded' });
    const notifyGatewayLoss = event => handleGatewayLoss(event);
    const notifyGatewayResume = () => handleGatewayLoss({ type: 'resumed' });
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
    recoveryEvents: vm.runInContext('recoveryEvents', context),
    get voiceConnection() { return vm.runInContext('voiceConnection', context); },
    change(status, extra = {}) {
      const old = connection.state;
      connection.state = { status, ...extra };
      connection.emit('stateChange', old, connection.state);
    },
    fireTimer(delay, occurrence = 0) {
      for (const [id, timer] of [...timers.entries()]) {
        if (timer.delay !== delay) continue;
        if (occurrence > 0) {
          occurrence -= 1;
          continue;
        }
        timers.delete(id);
        timer.callback();
        return;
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
  h.fireTimer(6000);
  assert.equal(h.connection.rejoins, 3, 'attempt delays grow exponentially');
  assert.ok([...h.timers.values()].some(timer => timer.delay === 12000), 'the next retry uses exponential backoff');
});

test('the recovery deadline keeps retrying after the initial rejoin budget', () => {
  const h = harness();
  h.change('ready');
  h.change('disconnected');
  h.fireTimer(3000);
  h.fireTimer(6000);
  assert.equal(h.connection.rejoins, 3, 'the retry budget continues growing during the outage');

  h.fireTimer(12000, 1);
  assert.equal(h.patches.at(-1).phase, 'reconnecting');
  assert.equal(h.patches.at(-1).code, 'botReconnecting');
  assert.equal(h.connection.rejoins, 4, 'a new rejoin attempt is made after the grace deadline');
  assert.ok([...h.timers.values()].some(timer => timer.delay === 12000), 'the recovery window remains armed');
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

test('a transport flap that never recovers escalates to repeated rejoin attempts', () => {
  const h = harness();
  h.change('ready');
  h.change('signalling');
  h.change('connecting');
  h.fireTimer(12000);
  assert.equal(h.patches.at(-1).phase, 'reconnecting');
  assert.equal(h.connection.rejoins, 1);
  assert.ok([...h.timers.values()].some(timer => timer.delay === 12000));
});

test('a gateway drop alone is a neutral notice and resume cancels recovery', () => {
  const h = harness();
  h.change('ready');
  h.client.emit('shardDisconnect', { code: 1006 });
  assert.equal(h.patches.at(-1).phase, 'reconnecting');
  assert.equal(h.recoveryEvents.at(-1).type, 'disconnect');
  assert.equal(h.timers.size, 0, 'gateway loss arms no voice timers');
  h.client.emit('shardResume');
  assert.equal(h.recoveryEvents.at(-1).type, 'resumed');
  assert.equal(h.patches.at(-1).code, 'botReconnected');
});

test('invalid gateway authentication is terminal and never schedules recovery', () => {
  const h = harness();
  h.change('ready');
  h.client.emit('shardDisconnect', { code: 4004 });
  assert.equal(h.recoveryEvents.at(-1).type, 'sessionEnded');
  assert.equal(h.timers.size, 0);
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
