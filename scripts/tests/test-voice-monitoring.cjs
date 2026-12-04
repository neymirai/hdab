// Голосовой мониторинг после удаления автопереподключения: потеря соединения
// терминальна — планировщика, rejoin и пересоздания соединения нет. Тест
// проверяет именно отсутствие попыток вернуть соединение самим.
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
    setTimeout: callback => { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout: id => timers.delete(id),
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
    // Состояние голосовой сессии и мониторинг — срезами из домена: объявления
    // приходят вместе с функциями, песочница не расходится с исходником.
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
    change(status) {
      const old = connection.state;
      connection.state = { status };
      connection.emit('stateChange', old, connection.state);
    }
  };
}

test('initial negotiation and a late error publish nothing and arm no timers', () => {
  const h = harness();
  for (const status of ['connecting', 'signalling', 'disconnected', 'signalling']) h.change(status);
  h.connection.emit('error', new Error('initial transport error'));
  h.client.emit('error', new Error('initial gateway error'));
  h.client.emit('shardDisconnect');
  assert.equal(h.timers.size, 0, 'no reconnection timers may be armed');
  assert.equal(h.patches.some(patch => patch.phase === 'reconnecting'), false);
  h.change('ready');
  assert.equal(h.patches.at(-1).code, 'botConnected');
});

test('a post-Ready disconnect is terminal: no rejoin, no timer, voiceLost published', () => {
  const h = harness();
  h.change('ready');
  h.change('disconnected');
  assert.equal(h.timers.size, 0, 'a lost connection must not arm a retry');
  assert.equal(h.connection.rejoins, 0, 'the bot must not rejoin by itself');
  assert.equal(h.patches.at(-1).phase, 'error');
  assert.equal(h.patches.at(-1).code, 'voiceLost');
  assert.equal(h.patches.at(-1).audio, 'failed');
});

test('a voice socket error is terminal: no recreation and no retry', () => {
  const h = harness();
  h.change('ready');
  h.connection.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
  assert.equal(h.timers.size, 0, 'a socket error must not arm a retry');
  assert.equal(h.connection.rejoins, 0);
  assert.equal(h.patches.at(-1).phase, 'error');
  assert.equal(h.patches.at(-1).code, 'voiceConnectionError');
});

for (const destination of [null, 'other']) {
  test(`external voice change to ${destination} terminates the session without retries`, () => {
    const h = harness();
    h.change('ready');
    h.client.emit('voiceStateUpdate', { channelId: 'channel' }, { id: 'bot', channelId: destination });
    assert.equal(h.connection.destroyed, true);
    assert.equal(h.timers.size, 0);
    const count = h.patches.length;
    h.change('connecting');
    h.connection.emit('error', new Error('late voice error'));
    h.client.emit('shardDisconnect');
    assert.equal(h.patches.length, count, 'a terminated session stays silent');
    assert.equal(h.connection.rejoins, 0);
  });
}

test('no status ever promises reconnecting: gateway loss and renegotiating are terminal', () => {
  const h = harness();
  h.change('ready');
  h.client.emit('shardDisconnect');
  assert.equal(h.patches.at(-1).code, 'voiceLost', 'a gateway drop is terminal');
  assert.equal(h.timers.size, 0);

  h.change('connecting');
  assert.equal(h.patches.at(-1).code, 'voiceLost', 'renegotiating is not advertised as recovery');
  h.change('signalling');
  assert.equal(h.patches.at(-1).code, 'voiceLost');
  assert.equal(
    h.patches.some(patch => patch.phase === 'reconnecting'),
    false,
    'the reconnecting phase must never appear'
  );
  assert.equal(h.connection.rejoins, 0);
  assert.equal(h.timers.size, 0);
});

test('a transport that recovers by itself reports botReconnected without our rejoin', () => {
  const h = harness();
  h.change('ready');
  h.change('disconnected');
  assert.equal(h.patches.at(-1).code, 'voiceLost');
  h.change('ready');
  assert.equal(h.patches.at(-1).code, 'botReconnected');
  assert.equal(h.timers.size, 0);
  assert.equal(h.connection.rejoins, 0, 'recovery must come from Discord, never from us');
});

test('a destroyed connection tears the session down and a later kick is reported once', () => {
  const h = harness();
  h.change('ready');
  h.change('destroyed');
  assert.equal(h.patches.at(-1).code, 'voiceConnectionClosed');
  assert.equal(h.voiceConnection, null, 'the connection is released');
  assert.equal(h.timers.size, 0);

  const beforeKick = h.patches.length;
  h.client.emit('voiceStateUpdate', { channelId: 'channel' }, { id: 'bot', channelId: null });
  assert.equal(h.patches.length, beforeKick + 1, 'the kick is reported exactly once');
  assert.equal(h.patches.at(-1).code, 'botKickedFromChannel');
  h.client.emit('voiceStateUpdate', { channelId: 'channel' }, { id: 'bot', channelId: null });
  assert.equal(h.patches.length, beforeKick + 1, 'a terminated session stays silent');
  assert.equal(h.timers.size, 0);
});