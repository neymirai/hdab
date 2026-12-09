'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../../src/main.js'), 'utf8');
const from = source.indexOf('let gatewayRecoveryTimer = null;');
const to = source.indexOf('// The capture renderer uses a dedicated secure origin', from);
assert.ok(from >= 0 && to > from, 'gateway recovery block not found');
const recoverySource = source.slice(from, to);

function harness() {
  const timers = new Map();
  let nextId = 0;
  const calls = [];
  const statuses = [];
  let target = { guildId: 'guild', channelId: 'channel' };
  let generation = 5;
  let result = { ok: true };
  const context = vm.createContext({
    shutdownStarted: false,
    setGatewayRecoveryHook: fn => { context.recoveryHook = fn; },
    setTimeout: (fn, delay) => { const id = ++nextId; timers.set(id, { fn, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    connectDiscord: async details => { calls.push(details); return result; },
    restartCaptureForPlayback: () => { calls.push({ restartCaptureForPlayback: true }); return true; },
    publishDiscordState: patch => statuses.push(patch),
    getDiscordClientToken: client => client?.token || '',
    discordClientDomain: { getDiscordGeneration: () => generation },
    discordConnectDomain: { getConnectionTarget: () => target },
    console
  });
  context.discordConnectDomain.getConnectionTarget = () => target;
  vm.runInContext(recoverySource, context);
  return {
    timers, calls, statuses, context,
    fire(delay) {
      const found = [...timers.entries()].find(([, timer]) => timer.delay === delay);
      assert.ok(found, `timer ${delay} not armed; actual: ${[...timers.values()].map(t => t.delay)}`);
      timers.delete(found[0]);
      return found[1].fn();
    },
    emit(type, extra = {}) {
      const client = extra.client || { token: 'secret', ws: { status: 1 } };
      context.recoveryHook({ type, client, generation, ...extra });
      return client;
    },
    setResult(next) { result = next; },
    setGeneration(next) { generation = next; },
    setTarget(next) { target = next; }
  };
}

test('gateway resume before grace cancels full reconnect', async () => {
  const h = harness();
  const client = h.emit('disconnect');
  assert.equal([...h.timers.values()][0].delay, 15_000);
  h.context.recoveryHook({ type: 'resumed', client });
  assert.equal(h.timers.size, 0);
  assert.equal(h.calls.length, 0);
});

test('long gateway outage reconnects with process-only target and main-process token', async () => {
  const h = harness();
  const client = h.emit('disconnect');
  await h.fire(15_000);
  assert.equal(h.calls.filter(call => call.token).length, 1);
  assert.equal(h.calls.filter(call => call.restartCaptureForPlayback).length, 1);
  assert.equal(h.calls.find(call => call.token).token, 'secret');
  assert.equal(h.calls[0].guildId, 'guild');
  assert.equal(h.calls[0].channelId, 'channel');
  assert.equal(h.calls[0].connectionMode, 'auto');
  assert.equal(h.statuses[0].phase, 'reconnecting');
  assert.equal(h.statuses[0].attempt, 1);
  assert.equal(h.timers.size, 0, 'success resets retry state');
});

test('transient failures retry with exponential backoff capped at 30 seconds', async () => {
  const h = harness();
  h.setResult({ ok: false, code: 'discordConnectFailedDetail' });
  h.emit('disconnect');
  await h.fire(15_000);
  assert.equal([...h.timers.values()][0].delay, 3_000);
  await h.fire(3_000);
  assert.equal([...h.timers.values()][0].delay, 6_000);
  await h.fire(6_000);
  assert.equal([...h.timers.values()][0].delay, 12_000);
  await h.fire(12_000);
  assert.equal([...h.timers.values()][0].delay, 24_000);
  await h.fire(24_000);
  assert.equal([...h.timers.values()][0].delay, 30_000);
  h.context.recoveryHook({ type: 'manualDisconnect' });
  assert.equal(h.timers.size, 0, 'manual disconnect cancels a pending retry after a transient failure');
});

test('invalid credentials and terminal session reasons stop retrying', async () => {
  for (const code of ['discordTokenInvalid', 'discordSessionInvalidated', 'botKickedFromChannel', 'botMovedToChannel', 'voiceLost']) {
    const h = harness();
    h.setResult({ ok: false, code });
    h.emit('disconnect');
    await h.fire(15_000);
    assert.equal(h.timers.size, 0, `${code} must stop recovery`);
    assert.equal(h.calls.length, 1);
  }
});

test('manual disconnect and session end cancel the watchdog and disable retry', async () => {
  for (const type of ['manualDisconnect', 'sessionEnded']) {
    const h = harness();
    h.emit('disconnect');
    h.context.recoveryHook({ type });
    assert.equal(h.timers.size, 0);
    h.emit('disconnect');
    assert.equal(h.timers.size, 0, `${type} disables further automatic attempts`);
  }
});

test('shutdown cancels pending recovery', async () => {
  const h = harness();
  h.emit('disconnect');
  h.context.shutdownStarted = true;
  h.context.cancelGatewayRecovery({ disable: true });
  assert.equal(h.timers.size, 0);
  await Promise.resolve();
  assert.equal(h.calls.length, 0);
});

test('missing target or token never attempts login', async () => {
  const h = harness();
  h.setTarget(null);
  h.emit('disconnect');
  await h.fire(15_000);
  assert.equal(h.calls.length, 0);
  assert.equal(h.timers.size, 0);
});
