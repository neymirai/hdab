'use strict';
// Покрывает перетаскивание треков внутри плейлиста: вычисление места вставки и
// переход играющего трека за собой. Ловит регрессию, при которой трек,
// поднятый вверх, вставал на строку выше места броска: индекс цели нужно
// искать уже после удаления перемещаемого элемента. Вид теперь один —
// треки выбранного плейлиста, поэтому порядок всегда пишется в него.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer.js'), 'utf8');
const start = source.indexOf('// Меняет порядок в модели, таблицах и в базе.');
const end = source.indexOf('async function playIndex(');
assert.ok(start >= 0 && end > start, 'reorderTracks boundary not found in renderer.js');

const tracks = [
  { id: 'a', name: 'A' },
  { id: 'b', name: 'B' },
  { id: 'c', name: 'C' },
  { id: 'd', name: 'D' },
  { id: 'e', name: 'E' }
];
const savedOrders = [];
const restoreCalls = [];
// Вид списка — треки активного плейлиста: общий пул («Все треки») убран.
const playlist = { id: 'pl-1', name: 'Плейлист', tracks: tracks.slice() };

const context = vm.createContext({
  visibleTracks: () => playlist.tracks,
  activePlaylist: () => playlist,
  current: 0,
  renderTracks: () => {},
  t: key => key,
  i18n: { runtimeMessage: message => message },
  showAppAlert: async () => {},
  restoreLibrary: async () => { restoreCalls.push(true); },
  console,
  window: {
    hdab: {
      reorderPlaylistTracks: async (playlistId, orderedIds) => {
        savedOrders.push({ playlistId, orderedIds: orderedIds.slice() });
        return { ok: true, order: orderedIds.slice() };
      }
    }
  }
});
vm.runInContext(source.slice(start, end), context);
const reorderTracks = vm.runInContext('reorderTracks', context);

// Каждый случай начинает с канонического порядка: reorderTracks мутирует
// общий массив на месте, без сброса второй случай считал бы от первого.
const canonical = ['a', 'b', 'c', 'd', 'e'];
function resetTracks() {
  playlist.tracks.length = 0;
  for (const id of canonical) playlist.tracks.push({ id, name: id.toUpperCase() });
}

async function moveTo(fromIndex, toIndex, placeAfter, expected, description) {
  resetTracks();
  await reorderTracks(fromIndex, toIndex, placeAfter);
  assert.deepEqual(playlist.tracks.map(track => track.id), expected, description);
}

async function main() {
  // Вниз: маркер под/над целью — результат тот же, что и раньше.
  await moveTo(0, 2, true, ['b', 'c', 'a', 'd', 'e'], 'downward drop after the target row');
  await moveTo(0, 2, false, ['b', 'a', 'c', 'd', 'e'], 'downward drop before the target row');
  await moveTo(0, 4, true, ['b', 'c', 'd', 'e', 'a'], 'downward drop after the last row');
  await moveTo(0, 4, false, ['b', 'c', 'd', 'a', 'e'], 'downward drop before the last row');

  // Вверх: именно здесь старая формула ставила трек на строку выше броска.
  await moveTo(4, 1, false, ['a', 'e', 'b', 'c', 'd'], 'upward drop before the target row');
  await moveTo(4, 1, true, ['a', 'b', 'e', 'c', 'd'], 'upward drop after the target row');
  await moveTo(4, 0, false, ['e', 'a', 'b', 'c', 'd'], 'upward drop before the first row');
  await moveTo(4, 0, true, ['a', 'e', 'b', 'c', 'd'], 'upward drop after the first row');
  await moveTo(2, 0, false, ['c', 'a', 'b', 'd', 'e'], 'drop onto the top edge');

  // Играющий трек идёт за собой: current пересчитан по id переносимого.
  resetTracks();
  context.current = playlist.tracks.findIndex(track => track.id === 'c');
  const movedId = playlist.tracks[2].id;
  await reorderTracks(2, 0, false);
  assert.equal(playlist.tracks[context.current].id, movedId, 'the playing track follows itself across a reorder');

  // Перенос другого трека не делает его играющим: подсветка и next/prev
  // остаются на треке, который реально звучит, даже если он сдвинулся.
  resetTracks();
  context.current = playlist.tracks.findIndex(track => track.id === 'a'); // играет a
  await reorderTracks(2, 0, false); // c встаёт первым, a уезжает на вторую строку
  assert.equal(playlist.tracks[context.current].id, 'a', 'reordering another track keeps the playing selection');
  assert.equal(context.current, 1, 'the playing index follows its track after the shift');

  // Пустой список и выезд за границы не ломают модель и не пишут в базу.
  resetTracks();
  const savedBefore = savedOrders.length;
  await reorderTracks(0, 0, true);
  await reorderTracks(-1, 2, true);
  await reorderTracks(2, 99, false);
  await reorderTracks(99, 0, true);
  assert.equal(savedOrders.length, savedBefore, 'a no-op reorder must not touch the database');

  // База получает ровно тот порядок, что показан в списке, и адрес плейлиста.
  resetTracks();
  await reorderTracks(0, 3, true);
  const written = savedOrders[savedOrders.length - 1];
  assert.equal(written.playlistId, 'pl-1');
  assert.deepEqual(written.orderedIds, playlist.tracks.map(track => track.id),
    'the persisted order matches the rendered order');

  // Сбой записи возвращает вид из базы, а не оставляет модель.
  resetTracks();
  const restoreBefore = restoreCalls.length;
  const realReorder = context.window.hdab.reorderPlaylistTracks;
  context.window.hdab.reorderPlaylistTracks = async () => { throw new Error('сбой записи'); };
  await reorderTracks(0, 1, true);
  assert.equal(restoreCalls.length, restoreBefore + 1, 'a failed write restores from the database');
  context.window.hdab.reorderPlaylistTracks = realReorder;

  console.log('Track reorder test passed: insertion point, playing track, no-op guards and the playlist write.');
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });