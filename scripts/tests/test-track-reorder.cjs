'use strict';
// Покрывает перетаскивание треков в библиотеке: вычисление места вставки и
// переход играющего трека за собой. Ловит регрессию, при которой трек,
// поднятый вверх, вставал на строку выше места броска: индекс цели нужно
// искать уже после удаления перемещаемого элемента. Вид плейлиста пишет
// порядок в состав плейлиста, а не в библиотеку.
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
const savedPlaylistTracks = [];
const restoreCalls = [];
// Вид списка: order === null — вся библиотека, иначе упорядоченные id
// плейлиста. Модель плейлиста в рендерере — тот же разделяемый массив id.
let order = null;
const playlist = { id: 'pl-1', name: 'Плейлист', trackIds: null };

const context = vm.createContext({
  tracks,
  visibleTracks: () => order
    ? order.map(id => tracks.find(track => track.id === id)).filter(Boolean)
    : tracks,
  activePlaylist: () => (order ? playlist : null),
  current: 0,
  renderTracks: () => {},
  t: key => key,
  i18n: { runtimeMessage: message => message },
  showAppAlert: async () => {},
  restoreLibrary: async () => { restoreCalls.push(true); },
  console,
  window: {
    hdab: {
      reorderLibraryTracks: async orderedIds => { savedOrders.push(orderedIds.slice()); return { ok: true }; },
      setPlaylistTracks: async (playlistId, trackIds) => {
        savedPlaylistTracks.push({ playlistId, trackIds: trackIds.slice() });
        return { ok: true, trackIds: trackIds.slice() };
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
  context.tracks.length = 0;
  for (const id of canonical) context.tracks.push({ id, name: id.toUpperCase() });
}

// Вид плейлиста: свои id в своём порядке. Переключение обратно на null
// возвращает библиотечный вид со сброшенным порядком.
function showLibraryView() {
  order = null;
  playlist.trackIds = null;
}
function showPlaylistView(ids) {
  order = ids.slice();
  playlist.trackIds = order;
}

async function moveTo(fromIndex, toIndex, placeAfter, expected, description) {
  resetTracks();
  await reorderTracks(fromIndex, toIndex, placeAfter);
  assert.deepEqual(context.tracks.map(track => track.id), expected, description);
}

async function main() {
  showLibraryView();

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
  context.current = context.tracks.findIndex(track => track.id === 'c');
  const movedId = context.tracks[2].id;
  await reorderTracks(2, 0, false);
  assert.equal(context.tracks[context.current].id, movedId, 'the playing track follows itself across a reorder');

  // Пустой список и выезд за границы не ломают модель и не пишут в базу.
  resetTracks();
  const savedBefore = savedOrders.length;
  await reorderTracks(0, 0, true);
  await reorderTracks(-1, 2, true);
  await reorderTracks(2, 99, false);
  await reorderTracks(99, 0, true);
  assert.equal(savedOrders.length, savedBefore, 'a no-op reorder must not touch the database');

  // База получает ровно тот порядок, что показан в списке.
  resetTracks();
  await reorderTracks(0, 3, true);
  assert.deepEqual(savedOrders[savedOrders.length - 1], context.tracks.map(track => track.id),
    'the persisted order matches the rendered order');

  // Вид плейлиста: порядок пишется в состав плейлиста, библиотека не трогается.
  showPlaylistView(['c', 'a', 'd', 'b']);
  const libraryOrderBefore = context.tracks.map(track => track.id);
  const libraryWritesBefore = savedOrders.length;
  const playlistWritesBefore = savedPlaylistTracks.length;
  await reorderTracks(0, 2, true);
  assert.deepEqual(order, ['a', 'd', 'c', 'b'], 'the playlist model moves within the view');
  assert.deepEqual(context.tracks.map(track => track.id), libraryOrderBefore,
    'the library order is untouched in the playlist view');
  assert.equal(savedOrders.length, libraryWritesBefore, 'the library reorder channel is not called');
  const written = savedPlaylistTracks[savedPlaylistTracks.length - 1];
  assert.equal(written.playlistId, 'pl-1');
  assert.deepEqual(written.trackIds, order, 'the playlist receives the visible order');

  // Играющий трек в плейлисте тоже идёт за собой.
  showPlaylistView(['a', 'c', 'e']);
  context.current = visibleIndex('e');
  await reorderTracks(2, 0, false);
  assert.deepEqual(order, ['e', 'a', 'c']);
  assert.equal(visibleIndex('e'), context.current, 'the playing track follows itself in the playlist view');

  // Сбой записи в плейлисте возвращает вид из базы, а не оставляет модель.
  showPlaylistView(['b', 'd']);
  const restoreBefore = restoreCalls.length;
  const playlistWritesAtFailure = savedPlaylistTracks.length;
  const realSetPlaylistTracks = context.window.hdab.setPlaylistTracks;
  context.window.hdab.setPlaylistTracks = async () => { throw new Error('сбой записи'); };
  await reorderTracks(0, 1, true);
  assert.equal(restoreCalls.length, restoreBefore + 1, 'a failed playlist write restores from the database');
  context.window.hdab.setPlaylistTracks = realSetPlaylistTracks;
  assert.equal(savedPlaylistTracks.length, playlistWritesAtFailure,
    'a rejected write does not add another saved order');

  showLibraryView();
  function visibleIndex(trackId) {
    return order
      ? order.map(id => context.tracks.find(track => track.id === id)).filter(Boolean).findIndex(track => track.id === trackId)
      : context.tracks.findIndex(track => track.id === trackId);
  }

  console.log('Track reorder test passed: insertion point, playing track, no-op guards and the playlist view.');
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });