/**
 * Домен настроек и хранилища.
 *
 * SQLite (sql.js) с миграцией схемы, профиль Discord (шифрование через
 * Windows safeStorage), язык интерфейса, треки библиотеки и плейлисты.
 * Все мутации базы сериализуются одной очередью, чтобы запись не
 * пересекалась с чтением.
 */

const { app } = require('electron');
const { safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const initSqlJs = require('sql.js/dist/sql-wasm-inline.js');
const { discordConnectError } = require('./errors.js');
const { isPathInside } = require('./paths.js');

// Признак закрытия приложения живёт в main-процессе: сюда он передаётся
// явно, чтобы домен не зависел от порядка инициализации.
let shutdownStarted = () => false;
function setShutdownGuard(provider) {
  shutdownStarted = typeof provider === 'function' ? provider : () => false;
}

// Куда распаковывается извлечённое из видео аудио.
let libraryAudioDirectory = null;
let settingsSql = null;
let settingsDb = null;
let settingsDbPath = null;
let settingsMutationQueue = Promise.resolve();
const LEGACY_SAFE_STORAGE_PROFILE_NAMES = ['soundbridge-mvp', 'Hjvfy Discord Audio Bot', 'SoundBridge'];

// safeStorage держит ключ шифрования в файле Local State внутри папки userData.
// После переименования приложения эта папка сменилась, поэтому токены, сохранённые
// прежней версией, перестали расшифровываться. Один раз подхватываем старый ключ.
function adoptLegacySafeStorageKey() {
  try {
    const userDataDirectory = app.getPath('userData');
    const localStatePath = path.join(userDataDirectory, 'Local State');
    if (fs.existsSync(localStatePath)) return false;

    for (const legacyName of LEGACY_SAFE_STORAGE_PROFILE_NAMES) {
      const legacyPath = path.join(app.getPath('appData'), legacyName, 'Local State');
      if (!fs.existsSync(legacyPath)) continue;
      fs.mkdirSync(userDataDirectory, { recursive: true });
      fs.copyFileSync(legacyPath, localStatePath);
      console.info(`Reused the safe storage key from the previous profile ${legacyPath}.`);
      return true;
    }
  } catch (error) {
    console.warn('Could not reuse the previous safe storage key:', error);
  }
  return false;
}

function describeTokenReadFailure(primaryMessage, backupMessage) {
  const bothDecryptFailed = /decrypt/i.test(`${primaryMessage} ${backupMessage}`);
  if (bothDecryptFailed) {
    return 'Сохранённый токен зашифрован прежней версией приложения или другим профилем Windows и больше не читается. ' +
      'Вставь токен бота заново и нажми «Подключить бота» — он сохранится с новым ключом.';
  }
  return `Не удалось прочитать сохранённый токен. Основная запись: ${primaryMessage}; резервная копия: ${backupMessage}`;
}

function getLibraryAudioDirectory() {
  if (!libraryAudioDirectory) {
    const storageDirectory = settingsDatabasePaths().directory;
    libraryAudioDirectory = path.join(storageDirectory, 'library', 'extracted');
  }
  return libraryAudioDirectory;
}
// Версия 7 делает плейлисты самостоятельными библиотеками: трек принадлежит
// ровно одному плейлисту (колонка playlist_id), общего пула «Все треки» нет.
// Версия 6 держала состав в таблице членства — она переносится в колонку.
// Версия 8 добавляет индексы под выборку состава плейлиста и дедупликацию
// импорта: без них эти запросы просматривают всю таблицу треков.
const SETTINGS_SCHEMA_VERSION = 8;
const MAX_PLAYLIST_NAME_LENGTH = 100;
// Лимита треков в плейлисте нет: библиотека растёт свободно.
const MAX_PLAYLISTS = 200;

function settingsDatabasePaths() {
  // База и библиотека живут в профиле пользователя — в той же папке, где
  // Electron держит кеш вкладок. Перенос проекта между машинами не уносит
  // токен, а удаление программы не трогает библиотеку и профиль Discord.
  const directory = app.getPath('userData');
  const database = path.join(directory, 'hdab.sqlite');
  // Прежние расположения остаются источниками миграции: разработческое
  // <проект>/data, устаревшее %APPDATA%/HDAB (другой регистр), SoundBridge
  // и самая ранняя версия, писавшая в data рядом с exe.
  const legacyDirectories = [
    directory,
    path.join(app.getAppPath(), 'data'),
    path.join(app.getPath('appData'), 'HDAB'),
    path.join(app.getPath('appData'), 'SoundBridge')
  ];
  if (app.isPackaged) legacyDirectories.push(path.join(path.dirname(app.getPath('exe')), 'data'));

  return {
    directory,
    database,
    backup: `${database}.bak`,
    // Имена обоих поколений: SoundBridge и HDAB. Целевую папку отсекает
    // проверка путей при миграции.
    legacyDatabases: legacyDirectories.flatMap(legacyDirectory => ['soundbridge.sqlite', 'hdab.sqlite']
      .map(fileName => path.join(legacyDirectory, fileName)))
  };
}

function databaseIntegrityCheck(database) {
  const result = database.exec('PRAGMA integrity_check');
  return Boolean(result?.[0]?.values?.[0]?.[0] === 'ok');
}

async function initializeSettingsDatabase() {
  // The inline build embeds the SQLite WebAssembly binary, so packaged
  // Electron builds do not need a separately located .wasm asset.
  settingsSql = await initSqlJs();

  const paths = settingsDatabasePaths();
  settingsDbPath = paths.database;
  const tempPath = `${paths.database}.tmp`;
  await fs.promises.mkdir(paths.directory, { recursive: true });
  await fs.promises.mkdir(getLibraryAudioDirectory(), { recursive: true });

  const openCandidate = async candidate => {
    const bytes = await fs.promises.readFile(candidate);
    const database = new settingsSql.Database(new Uint8Array(bytes));
    if (!databaseIntegrityCheck(database)) {
      database.close();
      throw new Error('SQLite integrity check failed.');
    }
    return database;
  };

  // Migrate older profiles only when the current storage directory has no
  // usable database. Copy rather than move so the previous data remains intact.
  const targetCandidates = [tempPath, paths.database, paths.backup];
  let targetHasValidDatabase = false;
  for (const candidatePath of targetCandidates) {
    if (!fs.existsSync(candidatePath)) continue;
    try {
      const candidateDb = await openCandidate(candidatePath);
      candidateDb.close();
      targetHasValidDatabase = true;
      break;
    } catch (error) {
      console.warn(`Ignoring invalid Hjvfy Discord Audio Bot database candidate ${candidatePath}:`, error.message);
    }
  }

  if (!targetHasValidDatabase) {
    const migrationDatabases = paths.legacyDatabases.filter(Boolean);
    const legacyCandidates = migrationDatabases.flatMap(databasePath => [
      `${databasePath}.tmp`, databasePath, `${databasePath}.bak`
    ]).filter(candidatePath => path.resolve(candidatePath) !== path.resolve(paths.database));
    let legacySource = null;

    for (const candidatePath of legacyCandidates) {
      if (!fs.existsSync(candidatePath)) continue;
      try {
        const candidateDb = await openCandidate(candidatePath);
        candidateDb.close();
        legacySource = candidatePath;
        break;
      } catch (error) {
        console.warn(`Ignoring invalid legacy settings candidate ${candidatePath}:`, error.message);
      }
    }

    if (legacySource) {
      const migrationTempPath = `${paths.database}.migration.tmp`;
      const backupMigrationTempPath = `${paths.backup}.migration.tmp`;
      try {
        await fs.promises.copyFile(legacySource, migrationTempPath);
        await replaceFileAtomically(migrationTempPath, paths.database);

        // The primary database is now committed. Seed its backup from the same
        // validated bytes; a backup-copy failure must not block app startup.
        try {
          await fs.promises.copyFile(paths.database, backupMigrationTempPath);
          await replaceFileAtomically(backupMigrationTempPath, paths.backup);
        } catch (backupError) {
          console.warn('Could not seed the project-local settings backup during migration:', backupError);
        }
        console.info(`Migrated Hjvfy Discord Audio Bot settings from ${legacySource} to ${paths.database}.`);
      } catch (migrationError) {
        await fs.promises.rm(migrationTempPath, { force: true }).catch(() => {});
        throw new Error(
          `Не удалось перенести профиль в постоянную папку Hjvfy Discord Audio Bot. Старые данные сохранены. ${migrationError.message}`
        );
      } finally {
        await fs.promises.rm(backupMigrationTempPath, { force: true }).catch(() => {});
      }
    }
  }

  // A complete .tmp may represent the newest save if Windows closed the app
  // between writing the temp file and renaming it into place.
  const candidates = [
    { kind: 'temporary', file: tempPath },
    { kind: 'primary', file: paths.database },
    { kind: 'backup', file: paths.backup }
  ];
  const existingCandidates = candidates.filter(candidate => fs.existsSync(candidate.file));
  const candidateErrors = [];
  let loadedFrom = null;

  for (const candidate of existingCandidates) {
    try {
      settingsDb = await openCandidate(candidate.file);
      loadedFrom = candidate.kind;
      break;
    } catch (error) {
      candidateErrors.push(`${candidate.kind}: ${error.message}`);
    }
  }

  if (!settingsDb && existingCandidates.length) {
    throw new Error(
      `Не удалось открыть базу настроек, временный файл или резервную копию. Данные не перезаписаны. ${candidateErrors.join('; ')}`
    );
  }
  if (!settingsDb) settingsDb = new settingsSql.Database();

  const existingVersion = settingsDb.exec('PRAGMA user_version')?.[0]?.values?.[0]?.[0] || 0;
  const schemaChanged = existingVersion < SETTINGS_SCHEMA_VERSION;
  if (existingVersion > SETTINGS_SCHEMA_VERSION) {
    throw new Error(`База настроек создана более новой версией Hjvfy Discord Audio Bot (schema ${existingVersion}).`);
  }

  settingsDb.run(`
    CREATE TABLE IF NOT EXISTS discord_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token_ciphertext TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      voice_channel_id TEXT NOT NULL,
      guild_name TEXT NOT NULL DEFAULT '',
      channel_name TEXT NOT NULL DEFAULT '',
      bot_tag TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    )
  `);
  // Version 4 adds display names. Existing v3 databases are upgraded in place;
  // PRAGMA table_info keeps the migration idempotent for fresh databases too.
  const profileColumns = new Set(
    (settingsDb.exec('PRAGMA table_info(discord_profile)')?.[0]?.values || []).map(row => row[1])
  );
  for (const [column, definition] of [
    ['guild_name', "TEXT NOT NULL DEFAULT ''"],
    ['channel_name', "TEXT NOT NULL DEFAULT ''"],
    ['bot_tag', "TEXT NOT NULL DEFAULT ''"]
  ]) {
    if (!profileColumns.has(column)) settingsDb.run(`ALTER TABLE discord_profile ADD COLUMN ${column} ${definition}`);
  }
  settingsDb.run(`
    CREATE TABLE IF NOT EXISTS library_tracks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      source_path TEXT NOT NULL,
      playback_path TEXT NOT NULL,
      extracted_from_video INTEGER NOT NULL DEFAULT 0,
      managed_file INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    )
  `);
  // Version 5 adds the explicit library order: до сих пор порядок был
  // неявным (created_at, rowid) и перетаскивание негде было сохранить.
  const trackColumns = new Set(
    (settingsDb.exec('PRAGMA table_info(library_tracks)')?.[0]?.values || []).map(row => row[1])
  );
  if (!trackColumns.has('position')) {
    settingsDb.run('ALTER TABLE library_tracks ADD COLUMN position INTEGER NOT NULL DEFAULT 0');
    // Бэкофилл прежним порядком: существующая библиотека не должна
    // перестроиться при обновлении.
    const ordered = settingsDb.exec('SELECT id FROM library_tracks ORDER BY created_at ASC, rowid ASC');
    (ordered[0]?.values || []).forEach(([id], index) => {
      settingsDb.run('UPDATE library_tracks SET position = ? WHERE id = ?', [index, id]);
    });
  }
  settingsDb.run('CREATE INDEX IF NOT EXISTS idx_library_tracks_created ON library_tracks(created_at)');
  settingsDb.run(`
    CREATE TABLE IF NOT EXISTS playlists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    )
  `);
  // Version 7: каждая библиотека — плейлист. Версия 6 держала состав в
  // таблице членства; membership переносится в колонку самого трека.
  const columns6 = new Set(
    (settingsDb.exec('PRAGMA table_info(library_tracks)')?.[0]?.values || []).map(row => row[1])
  );
  if (!columns6.has('playlist_id')) {
    settingsDb.run('ALTER TABLE library_tracks ADD COLUMN playlist_id TEXT');
    // Библиотекой трека становится его первый плейлист (по порядку плейлистов
    // и позиции в составе). Треки без членства уходят в собственный плейлист:
    // общий пул исчезает, но ни один файл не теряется.
    const membershipTable = settingsDb.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'playlist_tracks' LIMIT 1"
    );
    if (membershipTable.length && membershipTable[0].values.length) {
      settingsDb.run(`
        UPDATE library_tracks SET playlist_id = (
          SELECT pt.playlist_id FROM playlist_tracks pt
          JOIN playlists p ON p.id = pt.playlist_id
          WHERE pt.track_id = library_tracks.id
          ORDER BY p.position ASC, p.rowid ASC, pt.position ASC
          LIMIT 1
        )
      `);
    }
    const orphans = settingsDb.exec('SELECT id FROM library_tracks WHERE playlist_id IS NULL');
    if (orphans.length && orphans[0].values.length) {
      const nextPosition = settingsDb.exec('SELECT COALESCE(MAX(position), -1) + 1 FROM playlists');
      const position = Number(nextPosition[0]?.values?.[0]?.[0]) || 0;
      const libraryPlaylistId = randomUUID();
      settingsDb.run(
        'INSERT INTO playlists (id, name, created_at, position) VALUES (?, ?, ?, ?)',
        [libraryPlaylistId, 'Library', new Date().toISOString(), position]
      );
      settingsDb.run('UPDATE library_tracks SET playlist_id = ? WHERE playlist_id IS NULL', [libraryPlaylistId]);
    }
    // После переноса членства таблица не нужна: порядок живёт в position.
    settingsDb.run('DROP TABLE IF EXISTS playlist_tracks');
  }
  // Version 8: составы плейлистов читаются по (playlist_id, position), а
  // импорт сверяет путь в пределах плейлиста через (playlist_id, source_path).
  // Индексы создаются после миграции v7, когда колонка playlist_id уже есть.
  settingsDb.run(
    'CREATE INDEX IF NOT EXISTS idx_library_tracks_playlist_position ON library_tracks(playlist_id, position)'
  );
  settingsDb.run(
    'CREATE INDEX IF NOT EXISTS idx_library_tracks_playlist_source ON library_tracks(playlist_id, source_path)'
  );
  settingsDb.run(`
    CREATE TABLE IF NOT EXISTS app_preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  settingsDb.run(`PRAGMA user_version = ${SETTINGS_SCHEMA_VERSION}`);

  if (loadedFrom === 'temporary' || loadedFrom === 'backup' || schemaChanged) {
    await writeSettingsDatabase();
    if (loadedFrom === 'temporary' || loadedFrom === 'backup') {
      console.warn(`Hjvfy Discord Audio Bot settings database was restored from its ${loadedFrom} file.`);
    } else if (schemaChanged) {
      console.info(`Hjvfy Discord Audio Bot database schema migrated to version ${SETTINGS_SCHEMA_VERSION}.`);
    }
  } else {
    // A temp left by an interrupted/failed write is ignored when the primary
    // database passed integrity_check.
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
  }

  await migrateManagedLibraryFiles(paths);
}

async function migrateManagedLibraryFiles(paths) {
  if (!settingsDb) return;
  const newLibraryDirectory = getLibraryAudioDirectory();
  const legacyLibraryDirectories = paths.legacyDatabases
    .map(databasePath => path.join(path.dirname(databasePath), 'library', 'extracted'))
    .filter(oldLibraryDirectory =>
      path.resolve(oldLibraryDirectory) !== path.resolve(newLibraryDirectory)
      && fs.existsSync(oldLibraryDirectory));
  if (!legacyLibraryDirectories.length) return;

  const rows = settingsDb.exec(`
    SELECT id, playback_path FROM library_tracks WHERE managed_file = 1
  `);
  if (!rows.length) return;

  let changed = false;
  for (const [id, oldPath] of rows[0].values) {
    const resolvedOld = path.resolve(String(oldPath));
    const oldLibraryDirectory = legacyLibraryDirectories.find(directory => isPathInside(directory, resolvedOld));
    if (!oldLibraryDirectory || !fs.existsSync(resolvedOld)) continue;
    const destination = path.join(newLibraryDirectory, `${randomUUID()}.flac`);
    try {
      await fs.promises.copyFile(resolvedOld, destination);
      settingsDb.run('UPDATE library_tracks SET playback_path = ? WHERE id = ?', [destination, id]);
      changed = true;
    } catch (error) {
      console.warn('Could not migrate an extracted library audio file:', error);
      await fs.promises.rm(destination, { force: true }).catch(() => {});
    }
  }
  if (changed) await writeSettingsDatabase();
}

async function replaceFileAtomically(sourcePath, targetPath) {
  try {
    await fs.promises.rename(sourcePath, targetPath);
  } catch (error) {
    // Windows may refuse to rename over an existing target. The previous
    // backup remains available while the main database is being replaced.
    if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    await fs.promises.rm(targetPath, { force: true });
    await fs.promises.rename(sourcePath, targetPath);
  }
}

// Запись с fsync: rename подтверждает только метаданные, а содержимое файла
// может не доехать до диска. Для базы с токеном и библиотекой это критично.
async function writeFileDurably(filePath, data) {
  const handle = await fs.promises.open(filePath, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeSettingsDatabase() {
  if (!settingsDb || !settingsDbPath) throw new Error('База настроек ещё не инициализирована.');
  const backupPath = `${settingsDbPath}.bak`;
  const tempPath = `${settingsDbPath}.tmp`;
  const backupTempPath = `${backupPath}.tmp`;
  const data = Buffer.from(settingsDb.export());
  let mainCommitted = false;

  await writeFileDurably(tempPath, data);
  try {
    await replaceFileAtomically(tempPath, settingsDbPath);
    mainCommitted = true;

    // Проверка результата: rename мог «пройти» механически. Несовпадение
    // размера — отказ: вызывающий код вернёт память к прежнему состоянию,
    // а следующие запуски восстановятся из .tmp или .bak.
    const committed = await fs.promises.stat(settingsDbPath);
    if (!committed.isFile() || committed.size !== data.length) {
      throw new Error('Не удалось подтвердить запись базы настроек: размер файла не совпадает.');
    }

    // Refresh the backup only after the new main database is safely in place.
    // If backup refresh fails, the committed main DB remains valid and the old
    // backup is kept rather than turning a successful save into a failure.
    try {
      await fs.promises.copyFile(settingsDbPath, backupTempPath);
      await replaceFileAtomically(backupTempPath, backupPath);
    } catch (backupError) {
      console.warn('Could not refresh the settings database backup:', backupError);
    }
  } catch (error) {
    // A runtime write failure is rolled back by the caller. Do not leave this
    // failed mutation as a valid .tmp that startup could later replay.
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await fs.promises.rm(backupTempPath, { force: true }).catch(() => {});
    if (mainCommitted) await fs.promises.rm(tempPath, { force: true }).catch(() => {});
  }
}

function serializeSettingsMutation(operation) {
  if (shutdownStarted()) return Promise.reject(new Error('Приложение закрывается.'));
  const pending = settingsMutationQueue.then(operation, operation);
  settingsMutationQueue = pending.catch(() => {});
  return pending;
}

// Доступность файлов проверяется пакетно и асинхронно: синхронный
// fs.existsSync на каждый трек блокировал event loop main-процесса на N×stat
// при каждой загрузке библиотеки — сотни миллисекунд на большой библиотеке.
async function existingPaths(paths) {
  const checks = await Promise.all(paths.map(async filePath => {
    try {
      await fs.promises.stat(filePath);
      return true;
    } catch {
      return false;
    }
  }));
  return new Set(paths.filter((_filePath, index) => checks[index]));
}

async function readLibraryTracks(playlistId) {
  if (!settingsDb) throw new Error('База данных библиотеки ещё не готова.');
  const cleanId = String(playlistId || '').trim();
  const result = settingsDb.exec(`
    SELECT id, name, source_path, playback_path, extracted_from_video, managed_file, created_at
    FROM library_tracks WHERE playlist_id = ? ORDER BY position ASC, rowid ASC
  `, [cleanId]);
  if (!result.length) return [];
  const rows = result[0].values.map(row => {
    const [id, name, sourcePath, playbackPath, extracted, managed, createdAt] = row.map(String);
    return {
      id,
      name,
      sourcePath,
      path: playbackPath,
      // Числа приходят строками: Boolean('0') — true, поэтому флаги читаются
      // через Number, иначе каждый трек считался бы управляемым файлом.
      extractedFromVideo: Boolean(Number(extracted)),
      managedFile: Boolean(Number(managed)),
      createdAt,
      playbackPath
    };
  });
  const existing = await existingPaths(rows.map(track => track.playbackPath));
  return rows.map(track => {
    const { playbackPath, ...rest } = track;
    return { ...rest, available: existing.has(playbackPath) };
  });
}

async function loadPlaylistTracks(playlistId) {
  return readLibraryTracks(playlistId);
}

// --- Плейлисты -----------------------------------------------------------
// Плейлист — самостоятельная библиотека: трек принадлежит ровно одному
// плейлисту, состав и порядок живут на самом треке (playlist_id + position).

function normalizePlaylistName(name) {
  const cleaned = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) throw new Error('Введите название плейлиста.');
  if (cleaned.length > MAX_PLAYLIST_NAME_LENGTH) {
    throw new Error(`Название плейлиста до ${MAX_PLAYLIST_NAME_LENGTH} символов.`);
  }
  return cleaned;
}

function normalizePlaylistId(playlistId) {
  const cleanId = String(playlistId || '').trim();
  if (!cleanId || cleanId.length > 64) throw new Error('Некорректный идентификатор плейлиста.');
  return cleanId;
}

function playlistExists(playlistId) {
  const cleanId = String(playlistId ?? '').trim();
  if (!cleanId) return false;
  const found = settingsDb.exec('SELECT 1 FROM playlists WHERE id = ? LIMIT 1', [cleanId]);
  return Boolean(found.length && found[0].values.length);
}

function nextPlaylistPosition() {
  const row = settingsDb.exec('SELECT COALESCE(MAX(position), -1) + 1 FROM playlists');
  return Number(row[0]?.values?.[0]?.[0]) || 0;
}

function nextTrackPosition(playlistId) {
  const row = settingsDb.exec('SELECT COALESCE(MAX(position), -1) + 1 FROM library_tracks WHERE playlist_id = ?', [playlistId]);
  return Number(row[0]?.values?.[0]?.[0]) || 0;
}

async function loadPlaylists() {
  if (!settingsDb) throw new Error('База данных библиотеки ещё не готова.');
  const rows = settingsDb.exec(`
    SELECT id, name, created_at FROM playlists ORDER BY position ASC, rowid ASC
  `);
  const trackRows = settingsDb.exec(`
    SELECT playlist_id, id, name, source_path, playback_path, extracted_from_video, managed_file, created_at
    FROM library_tracks ORDER BY position ASC, rowid ASC
  `);
  const tracksByPlaylist = new Map();
  const allPaths = [];
  for (const row of (trackRows[0]?.values || [])) {
    const [playlistId, id, name, sourcePath, playbackPath, extracted, managed, createdAt] = row.map(String);
    if (!tracksByPlaylist.has(playlistId)) tracksByPlaylist.set(playlistId, []);
    tracksByPlaylist.get(playlistId).push({
      id,
      name,
      sourcePath,
      path: playbackPath,
      // Числа приходят строками: Boolean('0') — true, поэтому флаги читаются
      // через Number, иначе каждый трек считался бы управляемым файлом.
      extractedFromVideo: Boolean(Number(extracted)),
      managedFile: Boolean(Number(managed)),
      createdAt,
      playbackPath
    });
    allPaths.push(playbackPath);
  }
  // Один пакетный запрос вместо existsSync на каждый трек всей библиотеки.
  const existing = await existingPaths(allPaths);
  for (const tracks of tracksByPlaylist.values()) {
    for (const track of tracks) {
      const playbackPath = track.playbackPath;
      delete track.playbackPath;
      track.available = existing.has(playbackPath);
    }
  }
  return (rows[0]?.values || []).map(row => {
    const [id, name, createdAt] = row.map(String);
    const tracks = tracksByPlaylist.get(id) || [];
    return { id, name, createdAt, trackCount: tracks.length, tracks };
  });
}

async function createPlaylist(name) {
  const cleanName = normalizePlaylistName(name);
  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База данных библиотеки ещё не готова.');
    const existing = settingsDb.exec('SELECT COUNT(*) FROM playlists');
    const count = Number(existing[0]?.values?.[0]?.[0]) || 0;
    if (count >= MAX_PLAYLISTS) throw new Error(`Можно создать не более ${MAX_PLAYLISTS} плейлистов.`);

    const playlist = {
      id: randomUUID(),
      name: cleanName,
      createdAt: new Date().toISOString()
    };
    const previousDatabase = Buffer.from(settingsDb.export());
    try {
      settingsDb.run(
        'INSERT INTO playlists (id, name, created_at, position) VALUES (?, ?, ?, ?)',
        [playlist.id, playlist.name, playlist.createdAt, nextPlaylistPosition()]
      );
      await writeSettingsDatabase();
    } catch (error) {
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      throw error;
    }
    return { ...playlist, trackCount: 0, tracks: [] };
  });
}

async function renamePlaylist(playlistId, name) {
  const cleanId = normalizePlaylistId(playlistId);
  const cleanName = normalizePlaylistName(name);
  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База данных библиотеки ещё не готова.');
    if (!playlistExists(cleanId)) throw new Error('Плейлист не найден.');

    const previousDatabase = Buffer.from(settingsDb.export());
    try {
      settingsDb.run('UPDATE playlists SET name = ? WHERE id = ?', [cleanName, cleanId]);
      await writeSettingsDatabase();
    } catch (error) {
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      throw error;
    }
    return { ok: true, id: cleanId, name: cleanName };
  });
}

// Удаление плейлиста удаляет и его библиотеку: треки уходят из базы, а
// извлечённые из видео файлы — с диска. Исходные файлы пользователя не
// трогаются: они никогда не принадлежали приложению.
async function deletePlaylist(playlistId) {
  const cleanId = normalizePlaylistId(playlistId);
  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База данных библиотеки ещё не готова.');
    if (!playlistExists(cleanId)) {
      return { ok: false, removed: false, message: 'Плейлист не найден.' };
    }

    const previousDatabase = Buffer.from(settingsDb.export());
    const tracks = await readLibraryTracks(cleanId);
    let transactionOpen = false;
    try {
      settingsDb.run('BEGIN IMMEDIATE');
      transactionOpen = true;
      settingsDb.run('DELETE FROM library_tracks WHERE playlist_id = ?', [cleanId]);
      settingsDb.run('DELETE FROM playlists WHERE id = ?', [cleanId]);
      settingsDb.run('COMMIT');
      transactionOpen = false;
      await writeSettingsDatabase();
    } catch (error) {
      if (transactionOpen) {
        try { settingsDb.run('ROLLBACK'); } catch {}
      }
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      throw error;
    }
    for (const track of tracks) {
      if (!track.managedFile || await isManagedLibraryPathReferenced(track.path)) continue;
      try { await safeRemoveManagedLibraryFile(track.path); }
      catch (error) { console.warn('Could not delete extracted library audio:', error); }
    }
    return { ok: true, removed: true, removedTracks: tracks.length };
  });
}

// Импорт в библиотеку плейлиста: дедупликация по составу ЭТОГО плейлиста —
// один и тот же файл может лежать в разных плейлистах, они самостоятельны.
async function persistImportedPlaylistTracks(playlistId, importedFiles) {
  const cleanId = normalizePlaylistId(playlistId);
  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База данных библиотеки ещё не готова.');
    if (!playlistExists(cleanId)) throw new Error('Плейлист не найден.');
    if (!Array.isArray(importedFiles) || importedFiles.length === 0) return { tracks: [], duplicates: [] };

    const previousDatabase = Buffer.from(settingsDb.export());
    const savedTracks = [];
    const duplicates = [];
    // Копии, сделанные ради уже добавленных файлов. Удаляются после COMMIT:
    // файловые операции не должны выполняться внутри открытой транзакции.
    const obsoleteFiles = [];
    let position = nextTrackPosition(cleanId);
    let transactionOpen = false;
    try {
      settingsDb.run('BEGIN IMMEDIATE');
      transactionOpen = true;
      const statement = settingsDb.prepare(`
        INSERT INTO library_tracks
        (id, name, source_path, playback_path, extracted_from_video, managed_file, created_at, playlist_id, position)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      try {
        for (const file of importedFiles) {
          const track = {
            id: randomUUID(),
            name: String(file.name || path.basename(file.path)),
            sourcePath: String(file.sourcePath || file.path),
            path: String(file.path),
            extractedFromVideo: Boolean(file.extractedFromVideo),
            managedFile: Boolean(file.managedFile),
            createdAt: new Date().toISOString()
          };
          const alreadyStored = settingsDb.exec(
            'SELECT 1 FROM library_tracks WHERE playlist_id = ? AND source_path = ? LIMIT 1',
            [cleanId, track.sourcePath]
          );
          if (alreadyStored.length && alreadyStored[0].values.length) {
            // Копию, сделанную ради уже добавленного файла, убираем позже:
            // сбой удаления не должен отменять весь импорт.
            if (track.managedFile) obsoleteFiles.push(track.path);
            duplicates.push(track.name);
            continue;
          }
          statement.run([
            track.id,
            track.name,
            track.sourcePath,
            track.path,
            track.extractedFromVideo ? 1 : 0,
            track.managedFile ? 1 : 0,
            track.createdAt,
            cleanId,
            position
          ]);
          position += 1;
          savedTracks.push(track);
        }
      } finally {
        statement.free();
      }
      settingsDb.run('COMMIT');
      transactionOpen = false;
      await writeSettingsDatabase();
      await removeManagedFilesQuietly(obsoleteFiles);
      const existing = await existingPaths(savedTracks.map(track => track.path));
      return { tracks: savedTracks.map(track => ({ ...track, available: existing.has(track.path) })), duplicates };
    } catch (error) {
      if (transactionOpen) {
        try { settingsDb.run('ROLLBACK'); } catch {}
      }
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      const managedPaths = [
        ...savedTracks.filter(track => track.managedFile).map(track => track.path),
        ...obsoleteFiles
      ];
      await removeManagedFilesQuietly(managedPaths);
      throw error;
    }
  });
}

// Удаление трека из библиотеки плейлиста. Трек обязан принадлежать этому
// плейлисту: чужая библиотека не должна пустеть по чужому запросу.
async function removePlaylistTrack(playlistId, trackId) {
  const cleanPlaylistId = normalizePlaylistId(playlistId);
  const cleanTrackId = String(trackId || '').trim();
  if (!cleanTrackId || cleanTrackId.length > 64) throw new Error('Некорректный идентификатор трека.');

  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База данных библиотеки ещё не готова.');
    const query = settingsDb.prepare(`
      SELECT playback_path, managed_file FROM library_tracks
      WHERE id = ? AND playlist_id = ? LIMIT 1
    `);
    let record = null;
    try {
      query.bind([cleanTrackId, cleanPlaylistId]);
      if (query.step()) {
        const row = query.getAsObject();
        record = { path: String(row.playback_path), managedFile: Boolean(row.managed_file) };
      }
    } finally {
      query.free();
    }
    if (!record) return { ok: false, removed: false, message: 'Трек уже отсутствует в библиотеке.' };

    const previousDatabase = Buffer.from(settingsDb.export());
    let transactionOpen = false;
    try {
      settingsDb.run('BEGIN IMMEDIATE');
      transactionOpen = true;
      settingsDb.run('DELETE FROM library_tracks WHERE id = ? AND playlist_id = ?', [cleanTrackId, cleanPlaylistId]);
      // Позиции со сдвигом: дырки в нумерации строк не должно быть.
      const remaining = settingsDb.exec(
        'SELECT id FROM library_tracks WHERE playlist_id = ? ORDER BY position ASC, rowid ASC',
        [cleanPlaylistId]
      );
      (remaining[0]?.values || []).forEach(([id], index) => {
        settingsDb.run('UPDATE library_tracks SET position = ? WHERE id = ?', [index, String(id)]);
      });
      settingsDb.run('COMMIT');
      transactionOpen = false;
      await writeSettingsDatabase();
    } catch (error) {
      if (transactionOpen) {
        try { settingsDb.run('ROLLBACK'); } catch {}
      }
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      throw error;
    }

    if (record.managedFile && !(await isManagedLibraryPathReferenced(record.path))) {
      try { await safeRemoveManagedLibraryFile(record.path); }
      catch (error) { console.warn('Could not delete extracted library audio:', error); }
    }
    return { ok: true, removed: true };
  });
}

// Сохраняет порядок треков внутри плейлиста после перетаскивания. Ожидает
// полный состав в новом порядке: частичный список сдвинул бы остальные.
async function reorderPlaylistTracks(playlistId, orderedIds) {
  const cleanPlaylistId = normalizePlaylistId(playlistId);
  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База данных библиотеки ещё не готова.');
    if (!playlistExists(cleanPlaylistId)) throw new Error('Плейлист не найден.');
    const ids = Array.isArray(orderedIds)
      ? orderedIds.map(id => String(id || '').trim()).filter(id => id && id.length <= 64)
      : [];
    if (!ids.length) throw new Error('Нет треков для изменения порядка.');

    const existingRows = settingsDb.exec('SELECT id FROM library_tracks WHERE playlist_id = ?', [cleanPlaylistId]);
    const existingIds = (existingRows[0]?.values || []).map(row => String(row[0]));
    if (ids.length !== existingIds.length || !ids.every(id => existingIds.includes(id))) {
      throw new Error('Список треков не совпадает с библиотекой.');
    }

    const previousDatabase = Buffer.from(settingsDb.export());
    try {
      ids.forEach((id, index) => {
        settingsDb.run('UPDATE library_tracks SET position = ? WHERE id = ? AND playlist_id = ?', [index, id, cleanPlaylistId]);
      });
      await writeSettingsDatabase();
    } catch (error) {
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      throw error;
    }
    return { ok: true, order: ids };
  });
}

async function isManagedLibraryPathReferenced(filePath) {
  if (!settingsDb) return true;
  const resolvedPath = path.resolve(String(filePath));
  const rows = settingsDb.exec('SELECT playback_path FROM library_tracks WHERE managed_file = 1');
  return (rows[0]?.values || []).some(([storedPath]) => path.resolve(String(storedPath)) === resolvedPath);
}

async function safeRemoveManagedLibraryFile(filePath) {
  const managedDirectory = getLibraryAudioDirectory();
  if (!isPathInside(managedDirectory, filePath)) {
    console.warn('Refusing to delete a library file outside Hjvfy Discord Audio Bot managed storage:', filePath);
    return false;
  }
  await fs.promises.rm(filePath, { force: true });
  return true;
}

// Очистка временных копий импорта: данные уже сохранены в базе, поэтому
// ошибка удаления файла только журналируется и не отменяет результат.
async function removeManagedFilesQuietly(filePaths) {
  for (const filePath of filePaths) {
    try {
      await safeRemoveManagedLibraryFile(filePath);
    } catch (error) {
      console.warn('Could not delete a managed library copy:', error);
    }
  }
}

function loadUiLanguage() {
  if (!settingsDb) throw new Error('База настроек не готова.');
  const statement = settingsDb.prepare('SELECT value FROM app_preferences WHERE key = ? LIMIT 1');
  try {
    statement.bind(['language']);
    if (!statement.step()) return 'ru';
    const value = String(statement.getAsObject().value || '').toLowerCase();
    return value === 'en' ? 'en' : 'ru';
  } finally {
    statement.free();
  }
}

function clampStoredVolume(raw) {
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 1;
}

function loadMusicVolume() {
  if (!settingsDb) throw new Error('База настроек не готова.');
  const statement = settingsDb.prepare('SELECT value FROM app_preferences WHERE key = ? LIMIT 1');
  try {
    statement.bind(['musicVolume']);
    if (!statement.step()) return 1;
    return clampStoredVolume(statement.getAsObject().value);
  } finally {
    statement.free();
  }
}

function loadBrowserVolume() {
  if (!settingsDb) throw new Error('База настроек не готова.');
  const statement = settingsDb.prepare('SELECT value FROM app_preferences WHERE key = ? LIMIT 1');
  try {
    statement.bind(['browserVolume']);
    if (!statement.step()) return 1;
    return clampStoredVolume(statement.getAsObject().value);
  } finally {
    statement.free();
  }
}

async function saveMusicVolume(volume) {
  const normalized = clampStoredVolume(volume);
  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База настроек не готова.');
    const previousDatabase = Buffer.from(settingsDb.export());
    settingsDb.run(`
      INSERT INTO app_preferences (key, value, updated_at)
      VALUES ('musicVolume', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `, [String(normalized), new Date().toISOString()]);
    try {
      await writeSettingsDatabase();
      return normalized;
    } catch (error) {
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      throw new Error(`Не удалось сохранить громкость музыки: ${error.message}`);
    }
  });
}

async function saveBrowserVolume(volume) {
  const normalized = clampStoredVolume(volume);
  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База настроек не готова.');
    const previousDatabase = Buffer.from(settingsDb.export());
    settingsDb.run(`
      INSERT INTO app_preferences (key, value, updated_at)
      VALUES ('browserVolume', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `, [String(normalized), new Date().toISOString()]);
    try {
      await writeSettingsDatabase();
      return normalized;
    } catch (error) {
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      throw new Error(`Не удалось сохранить громкость браузера: ${error.message}`);
    }
  });
}

async function saveUiLanguage(language) {
  const normalized = String(language || '').toLowerCase();
  if (!['ru', 'en'].includes(normalized)) throw new Error('Поддерживаются только русский и английский языки.');

  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База настроек не готова.');
    const previousDatabase = Buffer.from(settingsDb.export());
    settingsDb.run(`
      INSERT INTO app_preferences (key, value, updated_at)
      VALUES ('language', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `, [normalized, new Date().toISOString()]);
    try {
      await writeSettingsDatabase();
      return normalized;
    } catch (error) {
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      throw new Error(`Не удалось сохранить язык интерфейса: ${error.message}`);
    }
  });
}

function selectDiscordProfile(database = settingsDb) {
  if (!database) throw new Error('База настроек не готова.');
  const rows = database.exec(
    'SELECT token_ciphertext, guild_id, voice_channel_id FROM discord_profile WHERE id = 1'
  );
  if (!rows.length || !rows[0].values.length) return null;
  const [tokenCiphertext, guildId, channelId] = rows[0].values[0];
  let guildName = '';
  let channelName = '';
  let botTag = '';
  try {
    // A backup database may still have the v3 table without display names.
    const labels = database.exec('SELECT guild_name, channel_name, bot_tag FROM discord_profile WHERE id = 1');
    if (labels?.[0]?.values?.[0]) [guildName, channelName, botTag] = labels[0].values[0];
  } catch {}
  return { tokenCiphertext, guildId, channelId, guildName, channelName, botTag };
}

async function saveDiscordProfile({
  token,
  guildId,
  channelId,
  guildName = '',
  channelName = '',
  botTag = ''
}) {
  return serializeSettingsMutation(async () => {
  const cleanToken = String(token || '').trim();
  const cleanGuildId = String(guildId || '').trim();
  const cleanChannelId = String(channelId || '').trim();
  // Обязателен только токен: после успешной загрузки серверов профиль пишется
  // без сервера и канала — ID в базу не попадают вовсе.
  if (!cleanToken) {
    throw discordConnectError('profileEmptyData', 'Нельзя сохранить пустые данные подключения.');
  }
  const cleanGuildName = String(guildName || '').trim().slice(0, 200);
  const cleanChannelName = String(channelName || '').trim().slice(0, 200);
  const cleanBotTag = String(botTag || '').trim().slice(0, 200);

  const encryptionAvailable = await safeStorage.isAsyncEncryptionAvailable();
  if (!encryptionAvailable) {
    throw discordConnectError('secureStorageSaveUnavailable', 'Windows не предоставила безопасное хранилище. Токен не сохранён; открытым текстом он не записывается.');
  }

  const encryptedToken = await safeStorage.encryptStringAsync(cleanToken);
  const previousDatabase = Buffer.from(settingsDb.export());
  settingsDb.run(`
    INSERT INTO discord_profile (
      id, token_ciphertext, guild_id, voice_channel_id, guild_name, channel_name, bot_tag, updated_at
    )
    VALUES (1, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      token_ciphertext = excluded.token_ciphertext,
      guild_id = excluded.guild_id,
      voice_channel_id = excluded.voice_channel_id,
      guild_name = excluded.guild_name,
      channel_name = excluded.channel_name,
      bot_tag = excluded.bot_tag,
      updated_at = excluded.updated_at
  `, [
    encryptedToken.toString('base64'),
    cleanGuildId,
    cleanChannelId,
    cleanGuildName,
    cleanChannelName,
    cleanBotTag,
    new Date().toISOString()
  ]);

  try {
    await writeSettingsDatabase();
  } catch (error) {
    settingsDb.close();
    settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
    throw discordConnectError(
      'secureProfileSaveFailed',
      `Не удалось безопасно сохранить параметры. Предыдущая запись сохранена: ${error.message}`,
      { error: error.message }
    );
  }
  });
}

async function loadDiscordProfile() {
  let profile = selectDiscordProfile();
  if (!profile) return { ok: true, found: false };

  const encryptionAvailable = await safeStorage.isAsyncEncryptionAvailable();
  if (!encryptionAvailable) {
    return {
      ok: false,
      found: true,
      guildId: profile.guildId,
      channelId: profile.channelId,
      message: 'Windows пока не предоставила доступ к безопасному хранилищу. Сохранённые данные не изменены.'
    };
  }

  const encryptedToken = Buffer.from(profile.tokenCiphertext, 'base64');
  let decrypted;
  let needsReEncrypt = false;
  try {
    decrypted = await safeStorage.decryptStringAsync(encryptedToken);
    if (decrypted?.shouldReEncrypt) {
      // Electron requests a second decrypt operation after key rotation. Save
      // the resulting plaintext again so SQLite receives fresh ciphertext.
      needsReEncrypt = true;
      decrypted = await safeStorage.decryptStringAsync(encryptedToken);
    }
    if (typeof decrypted?.result !== 'string' || !decrypted.result) {
      throw discordConnectError('tokenDecryptFailed', 'Windows не вернула расшифрованный токен.');
    }
  } catch (primaryError) {
    if (/temporarily unavailable/i.test(String(primaryError?.message || primaryError))) {
      throw discordConnectError('secureStorageTemporarilyUnavailable', 'Безопасное хранилище Windows временно недоступно. Повторите запуск позже; база не изменена.');
    }
    const backupPath = `${settingsDbPath}.bak`;
    if (!fs.existsSync(backupPath)) {
      throw discordConnectError('backupDatabaseMissing', 'Резервная копия базы настроек отсутствует.');
    }

    let backupDatabase = null;
    try {
      const backupBytes = await fs.promises.readFile(backupPath);
      backupDatabase = new settingsSql.Database(new Uint8Array(backupBytes));
      if (!databaseIntegrityCheck(backupDatabase)) {
        throw discordConnectError('backupIntegrityFailed', 'Резервная SQLite-база не прошла проверку целостности.');
      }
      const backupProfile = selectDiscordProfile(backupDatabase);
      if (!backupProfile) {
        throw discordConnectError('backupProfileMissing', 'В резервной базе нет сохранённого Discord-профиля.');
      }

      const backupCiphertext = Buffer.from(backupProfile.tokenCiphertext, 'base64');
      let backupDecrypted = await safeStorage.decryptStringAsync(backupCiphertext);
      if (backupDecrypted?.shouldReEncrypt) {
        backupDecrypted = await safeStorage.decryptStringAsync(backupCiphertext);
      }
      if (typeof backupDecrypted?.result !== 'string' || !backupDecrypted.result) {
        throw discordConnectError('backupTokenDecryptFailed', 'Резервный токен также не удалось расшифровать.');
      }

      // Restore only the Discord row. Replacing the complete database with an
      // older backup could roll back newer library imports or deletions.
      const refreshedCiphertext = await safeStorage.encryptStringAsync(backupDecrypted.result);
      await serializeSettingsMutation(async () => {
        const previousDatabase = Buffer.from(settingsDb.export());
        settingsDb.run(`
          INSERT INTO discord_profile (
            id, token_ciphertext, guild_id, voice_channel_id, guild_name, channel_name, bot_tag, updated_at
          )
          VALUES (1, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            token_ciphertext = excluded.token_ciphertext,
            guild_id = excluded.guild_id,
            voice_channel_id = excluded.voice_channel_id,
            guild_name = excluded.guild_name,
            channel_name = excluded.channel_name,
            bot_tag = excluded.bot_tag,
            updated_at = excluded.updated_at
        `, [
          refreshedCiphertext.toString('base64'),
          backupProfile.guildId,
          backupProfile.channelId,
          backupProfile.guildName,
          backupProfile.channelName,
          backupProfile.botTag,
          new Date().toISOString()
        ]);
        try {
          await writeSettingsDatabase();
        } catch (restoreError) {
          settingsDb.close();
          settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
          throw restoreError;
        }
      });
      profile = backupProfile;
      decrypted = { result: backupDecrypted.result, shouldReEncrypt: false };
      console.warn('Discord profile was recovered from the encrypted SQLite backup without rolling back library data.');
    } catch (backupError) {
      throw discordConnectError(
      'savedTokenReadFailed',
      describeTokenReadFailure(primaryError.message, backupError.message),
      { primary: primaryError.message, backup: backupError.message }
    );
    } finally {
      if (backupDatabase) backupDatabase.close();
    }
  }

  if (needsReEncrypt || decrypted.shouldReEncrypt) {
    try {
      await saveDiscordProfile({
        token: decrypted.result,
        guildId: profile.guildId,
        channelId: profile.channelId,
        guildName: profile.guildName,
        channelName: profile.channelName,
        botTag: profile.botTag
      });
    } catch (error) {
      console.warn('Could not re-encrypt the saved Discord token after key rotation:', error);
    }
  }

  return {
    ok: true,
    found: true,
    token: decrypted.result,
    guildId: profile.guildId,
    channelId: profile.channelId,
    guildName: profile.guildName,
    channelName: profile.channelName,
    botTag: profile.botTag
  };
}
// --- Темы интерфейса ----------------------------------------------------------

const DEFAULT_THEME = {
  name: 'default',
  highlightStrength: 100,
  colors: {
    bg: '#000000',
    interface: '#000000',
    interface2: '#000000',
    interface3: '#161616',
    button: '#373737',
    line: '#ffffff',
    text: '#ffffff',
    highlight: '#ffffff'
  }
};

// Пикер цвета (<input type="color">) умеет только #rrggbb. Любой сохранённый
// rgba(...) из прежних версий приводим к непрозрачному hex: прозрачность
// обводок задаётся в CSS через color-mix, а не хранится в теме.
function normalizeThemeColor(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const input = value.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(input);
  if (hex) {
    let digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      digits = digits.slice(0, 3).split('').map(ch => ch + ch).join('');
    } else if (digits.length === 6 || digits.length === 8) {
      digits = digits.slice(0, 6);
    } else {
      return fallback;
    }
    return `#${digits.toLowerCase()}`;
  }
  const rgb = /^rgba?\(\s*([^)]+)\)$/i.exec(input);
  if (!rgb) return fallback;
  const parts = rgb[1].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return fallback;
  const channels = parts.slice(0, 3).map(part => {
    const number = parseFloat(part);
    if (!Number.isFinite(number)) return NaN;
    return part.endsWith('%') ? Math.round(number * 2.55) : Math.round(number);
  });
  if (channels.some(number => !Number.isFinite(number))) return fallback;
  return `#${channels.map(number => Math.min(255, Math.max(0, number)).toString(16).padStart(2, '0')).join('')}`;
}

function normalizeThemeStrength(value) {
  const strength = Number(value);
  if (!Number.isFinite(strength)) return DEFAULT_THEME.highlightStrength;
  return Math.min(100, Math.max(0, Math.round(strength)));
}

function normalizeTheme(theme) {
  if (!theme || typeof theme !== 'object') {
    return {
      name: DEFAULT_THEME.name,
      highlightStrength: DEFAULT_THEME.highlightStrength,
      colors: { ...DEFAULT_THEME.colors }
    };
  }
  const colors = { ...DEFAULT_THEME.colors, ...(theme.colors || {}) };
  return {
    name: typeof theme.name === 'string' && theme.name.trim() ? theme.name.trim() : DEFAULT_THEME.name,
    highlightStrength: normalizeThemeStrength(theme.highlightStrength),
    colors: {
      bg: normalizeThemeColor(colors.bg, DEFAULT_THEME.colors.bg),
      interface: normalizeThemeColor(colors.interface, DEFAULT_THEME.colors.interface),
      interface2: normalizeThemeColor(colors.interface2, DEFAULT_THEME.colors.interface2),
      interface3: normalizeThemeColor(colors.interface3, DEFAULT_THEME.colors.interface3),
      button: normalizeThemeColor(colors.button, DEFAULT_THEME.colors.button),
      line: normalizeThemeColor(colors.line, DEFAULT_THEME.colors.line),
      text: normalizeThemeColor(colors.text, DEFAULT_THEME.colors.text),
      highlight: normalizeThemeColor(colors.highlight, DEFAULT_THEME.colors.highlight)
    }
  };
}

function loadTheme() {
  if (!settingsDb) throw new Error('База настроек не готова.');
  const statement = settingsDb.prepare('SELECT value FROM app_preferences WHERE key = ? LIMIT 1');
  try {
    statement.bind(['uiTheme']);
    if (!statement.step()) return null;
    const raw = String(statement.getAsObject().value || '');
    if (!raw) return null;
    try {
      return normalizeTheme(JSON.parse(raw));
    } catch {
      return null;
    }
  } finally {
    statement.free();
  }
}

async function saveTheme(theme) {
  const normalized = normalizeTheme(theme);
  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База настроек не готова.');
    const previousDatabase = Buffer.from(settingsDb.export());
    settingsDb.run(`
      INSERT INTO app_preferences (key, value, updated_at)
      VALUES ('uiTheme', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `, [JSON.stringify(normalized), new Date().toISOString()]);
    try {
      await writeSettingsDatabase();
      return normalized;
    } catch (error) {
      settingsDb.close();
      settingsDb = new settingsSql.Database(new Uint8Array(previousDatabase));
      throw new Error(`Не удалось сохранить тему интерфейса: ${error.message}`);
    }
  });
}

module.exports = {
  setShutdownGuard,
  playlistExists,
  SETTINGS_SCHEMA_VERSION,
  initializeSettingsDatabase,
  getSettingsDatabase: () => settingsDb,
  closeSettingsDatabase: () => {
    if (settingsDb) {
      try { settingsDb.close(); } catch {}
      settingsDb = null;
    }
  },
  // Очередь мутаций нужна main-процессу при завершении: коммит базы не должен
  // прерываться сетевым таймаутом.
  getSettingsMutationQueue: () => settingsMutationQueue,
  getLibraryAudioDirectory,
  adoptLegacySafeStorageKey,
  describeTokenReadFailure,
  selectDiscordProfile,
  saveDiscordProfile,
  loadDiscordProfile,
  safeRemoveManagedLibraryFile,
  loadPlaylistTracks,
  loadPlaylists,
  createPlaylist,
  renamePlaylist,
  deletePlaylist,
  persistImportedPlaylistTracks,
  removePlaylistTrack,
  reorderPlaylistTracks,
  loadUiLanguage,
  saveUiLanguage,
  loadMusicVolume,
  saveMusicVolume,
  loadBrowserVolume,
  saveBrowserVolume,
  loadTheme,
  saveTheme
};
