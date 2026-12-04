// Плейлисты библиотеки: домен настроек против настоящей временной базы.
// Проверяет имя, состав, порядок, отказы на посторонние id и каскад при
// удалении трека из библиотеки — рассинхрон состава показывал бы в интерфейсе
// трек, которого нет.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
const initSqlJs = require('sql.js/dist/sql-wasm-inline.js');

const root = path.resolve(__dirname, '..', '..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-playlists-'));
const userDataPath = path.join(tempRoot, 'userData');
const appDataPath = path.join(tempRoot, 'appData');
const sourcesDirectory = path.join(tempRoot, 'music');
fs.mkdirSync(userDataPath, { recursive: true });
fs.mkdirSync(sourcesDirectory, { recursive: true });

const appStub = {
  isPackaged: false,
  getAppPath: () => tempRoot,
  getPath: name => {
    if (name === 'appData') return appDataPath;
    if (name === 'userData') return userDataPath;
    if (name === 'exe') return path.join(tempRoot, 'hdab.exe');
    return tempRoot;
  }
};
const electronStub = {
  app: appStub,
  ipcMain: { handle() {}, on() {} },
  BrowserWindow: class {},
  dialog: { showErrorBox() {} },
  webContents: { getAllWebContents: () => [] },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(`enc:${value}`, 'utf8'),
    decryptStringAsync: async value => ({
      result: Buffer.from(value).toString('utf8').replace(/^enc:/, ''),
      shouldReEncrypt: false
    })
  },
  protocol: { registerSchemesAsPrivileged() {}, handle() {} }
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return electronStub;
  return originalLoad.apply(this, arguments);
};

function createAudioFile(name) {
  const filePath = path.join(sourcesDirectory, name);
  fs.writeFileSync(filePath, 'audio');
  return filePath;
}

async function main() {
  const I = require(path.join(root, 'src', 'domains', 'settings.js'));
  await I.initializeSettingsDatabase();

  // Библиотека из трёх треков: плейлисты ссылаются на их id.
  const files = ['first.mp3', 'second.flac', 'third.wav'].map(createAudioFile);
  const imported = await I.persistImportedLibraryTracks(
    files.map(filePath => ({ path: filePath, sourcePath: filePath, name: path.basename(filePath) }))
  );
  const trackIds = imported.tracks.map(track => track.id);
  assert.equal(trackIds.length, 3, 'the library must receive three tracks');

  // 1. Свежая база: плейлистов нет, загрузка не падает.
  assert.deepEqual(I.loadPlaylists(), [], 'a fresh database has no playlists');

  // 2. Имя: пробелы сжимаются, пустое и слишком длинное — отказ.
  const created = await I.createPlaylist('  Вечернее   настроение ');
  assert.equal(created.name, 'Вечернее настроение', 'repeated whitespace is collapsed');
  assert.deepEqual(created.trackIds, []);
  assert.equal(created.trackCount, 0);
  await assert.rejects(() => I.createPlaylist('   '), /Введите название/, 'an empty name is refused');
  await assert.rejects(
    () => I.createPlaylist('я'.repeat(101)),
    /до 100 символов/,
    'a too long name is refused'
  );

  // 3. Состав: порядок сохраняется, пустой список опустошает, посторонний id
  //    и повторы отклоняются, сосстав остаётся прежним.
  const saved = await I.setPlaylistTracks(created.id, [trackIds[2], trackIds[0]]);
  assert.deepEqual(saved.trackIds, [trackIds[2], trackIds[0]], 'the playlist keeps the given order');
  let playlists = I.loadPlaylists();
  assert.equal(playlists.length, 1);
  assert.deepEqual(playlists[0].trackIds, [trackIds[2], trackIds[0]]);
  assert.equal(playlists[0].trackCount, 2);

  await assert.rejects(
    () => I.setPlaylistTracks(created.id, ['ghost-id']),
    /не совпадает с библиотекой/,
    'a foreign track id is refused'
  );
  await assert.rejects(
    () => I.setPlaylistTracks(created.id, [trackIds[0], trackIds[0]]),
    /повторы/,
    'duplicates are refused'
  );
  playlists = I.loadPlaylists();
  assert.deepEqual(playlists[0].trackIds, [trackIds[2], trackIds[0]], 'a refused write keeps the contents');

  const cleared = await I.setPlaylistTracks(created.id, []);
  assert.deepEqual(cleared.trackIds, [], 'an empty list clears the playlist');
  assert.equal(I.loadPlaylists()[0].trackCount, 0);
  await I.setPlaylistTracks(created.id, [trackIds[1], trackIds[2], trackIds[0]]);

  // 4. Переименование и удаление: неизвестный плейлист — отчёт об отказе.
  const renamed = await I.renamePlaylist(created.id, 'Танцевальное');
  assert.deepEqual(renamed, { ok: true, id: created.id, name: 'Танцевальное' });
  assert.equal(I.loadPlaylists()[0].name, 'Танцевальное');
  await assert.rejects(() => I.renamePlaylist(created.id, ''), /Введите название/);
  await assert.rejects(
    () => I.renamePlaylist('no-such-playlist', 'Имя'),
    /Плейлист не найден/,
    'renaming a missing playlist is refused'
  );

  const missing = await I.deletePlaylist('no-such-playlist');
  assert.deepEqual(missing, { ok: false, removed: false, message: 'Плейлист не найден.' });
  assert.equal(I.loadPlaylists().length, 1, 'a missing playlist deletes nothing');

  // 5. Порядок плейлистов: по позиции создания, а не по имени.
  const second = await I.createPlaylist('Альбом');
  assert.deepEqual(I.loadPlaylists().map(playlist => playlist.name), ['Танцевальное', 'Альбом']);

  // 6. Удаление трека из библиотеки снимает его из всех плейлистов, порядок
  //    остальных не меняется.
  await I.removeLibraryTrack(trackIds[1]);
  const afterRemoval = I.loadPlaylists();
  assert.deepEqual(afterRemoval[0].trackIds, [trackIds[2], trackIds[0]], 'the removed track leaves every playlist');
  assert.deepEqual(afterRemoval[0].trackCount, 2);
  // Состав плейлиста после каскада всё ещё согласован с библиотекой.
  const stillStored = await I.setPlaylistTracks(created.id, [trackIds[2], trackIds[0]]);
  assert.deepEqual(stillStored.trackIds, [trackIds[2], trackIds[0]]);
  // Библиотека сохранила свои оставшиеся треки и порядок.
  assert.deepEqual(I.loadLibraryTracks().map(track => track.id), [trackIds[0], trackIds[2]]);

  // 7. Удаление плейлиста убирает и его состав.
  await I.deletePlaylist(created.id);
  assert.deepEqual(I.loadPlaylists().map(playlist => playlist.name), ['Альбом']);

  // 8. Персистентность: модуль перезагружается, состав читается с диска.
  const settingsPath = path.join(root, 'src', 'domains', 'settings.js');
  delete require.cache[settingsPath];
  const reopened = require(settingsPath);
  await reopened.initializeSettingsDatabase();
  const persisted = reopened.loadPlaylists();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].name, 'Альбом');
  assert.deepEqual(persisted[0].trackIds, []);
  reopened.closeSettingsDatabase();

  console.log('Playlists domain test passed: names, contents, order, refusals and the track-removal cascade.');
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
    I_close();
  });

// Домен держит открытую базу: закрываем её до удаления временной папки,
// иначе Windows не даёт удалить файл, который ещё используется.
function I_close() {
  try {
    const cached = require.cache[path.join(root, 'src', 'domains', 'settings.js')];
    if (cached?.exports?.getSettingsDatabase()) cached.exports.closeSettingsDatabase();
  } catch {}
  fs.rmSync(tempRoot, { recursive: true, force: true });
}