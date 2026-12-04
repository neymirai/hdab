'use strict';
// Покрывает поведение панели «Подключение Discord»: фильтрация доступных
// каналов, независимость ручного и автоматического режимов и сохранность
// значений при обновлении списков.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../src/renderer.js'), 'utf8');
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    value: '', options: [], attributes: {}, hiddenClasses: new Set(),
    classList: { toggle(name, enabled) { element(id).hiddenClasses[enabled ? 'add' : 'delete'](name); } },
    setAttribute(name, value) { this.attributes[name] = value; },
    replaceChildren() { this.options = []; this.value = ''; },
    add(option) { this.options.push(option); }
  });
  return elements.get(id);
}
const guilds = [{ id: 'guild', name: 'Guild', channels: [
  { id: 'blocked', name: 'Blocked', available: false },
  { id: 'unknown', name: 'Unknown' },
  { id: 'voice', name: 'Voice', available: true },
  { id: 'other', name: 'Other', available: true }
] }];
const context = vm.createContext({
  document: { getElementById: element },
  Option: function (text, value) { this.text = text; this.value = value; },
  t: key => key,
  discoveredGuilds: guilds
});
const rendered = vm.runInContext(source.slice(source.indexOf("let discordConnectionMode = 'auto';"), source.indexOf('function getActiveBrowserTab(')), context);
const render = vm.runInContext('renderGuildOptions', context);
const mode = vm.runInContext('setDiscordConnectionMode', context);
const ids = vm.runInContext('discordConnectionIds', context);
element('guild-id').value = 'manual-guild';
element('channel-id').value = 'manual-channel';
mode('manual');
render(guilds);
assert.equal(element('guild-id').value, 'manual-guild');
assert.equal(element('channel-id').value, 'manual-channel');
assert.equal(ids().channelId, 'manual-channel');
assert.equal(ids().guildId, 'manual-guild');
assert.equal(element('automatic-picker').hiddenClasses.has('hidden'), true);
assert.equal(element('connection-mode-manual').attributes['aria-pressed'], 'true');
element('guild-select').value = 'guild';
render(guilds);
assert.deepEqual(element('channel-select').options.map(option => option.value), ['', 'voice', 'other']);
element('channel-select').value = 'other';
render(guilds); // The same rendering path runs during language refresh.
assert.equal(element('channel-select').value, 'other');
assert.equal(element('channel-id').value, 'manual-channel');
mode('auto');
assert.equal(ids().guildId, 'guild');
assert.equal(ids().channelId, 'other', 'automatic connect uses the selected dropdown channel');
element('channel-select').value = 'blocked';
assert.equal(ids().channelId, '', 'unavailable IDs cannot be used by automatic connect');
render([{ ...guilds[0], channels: [guilds[0].channels[0]] }]);
assert.equal(element('channel-select').value, '');
assert.equal(ids().channelId, '');
render([]);
context.discoveredGuilds = [];
assert.equal(ids().guildId, '');
assert.equal(ids().channelId, '');
mode('manual');
assert.equal(ids().guildId, 'manual-guild');
assert.equal(ids().channelId, 'manual-channel');
assert.equal(rendered, undefined);
assert.doesNotMatch(source, /setDiscordConnectionMode\('manual'\)/, 'a saved profile must not force manual mode');
assert.match(source, /if \(tab === 'settings' && activeSection !== 'settings'\) setDiscordConnectionMode\('auto'\)/);
console.log('Discord picker tests passed: available channels only, independent modes, saved reconnect and refresh preservation.');