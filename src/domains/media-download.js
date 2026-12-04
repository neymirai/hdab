/**
 * Домен загрузки видео через yt-dlp.
 *
 * Пути к yt-dlp и ffmpeg выбирает domains/component-updates.js: сначала
 * обновлённые копии в %APPDATA%/hdab/components, затем встроенные в приложение.
 * Домен запускает загрузку в папку Загрузок пользователя, разбирает прогресс
 * и стримит его в окно. Склейка видео и аудио идёт тем же ffmpeg.
 *
 * Закрытие приложения во время загрузки гасит дерево процессов и удаляет
 * недокачанные файлы: Windows не убивает дочерний процесс вместе с родителем,
 * поэтому без явной остановки yt-dlp продолжал бы качать в фоне.
 */

const { app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { getComponentExecutable } = require('./component-updates.js');
const { isPathInside } = require('./settings.js');

// --- Инъекции из main-процесса ---
let mainWindow = null;
let shutdownGuard = () => false;
function setMainWindow(window) { mainWindow = window; }
function setShutdownGuard(guard) { shutdownGuard = typeof guard === 'function' ? guard : () => false; }

const activeDownloads = new Set();
// Живые загрузки: процесс и файлы, которые yt-dlp уже создал в Загрузках.
const activeDownloadProcesses = new Map();
// Столько ждём закрытия дерева процессов, прежде чем сдаться.
const YT_DLP_STOP_WAIT_MS = 5_000;

function getYtDlpExecutable() {
  return getComponentExecutable('ytDlp');
}

function getFfmpegLocation() {
  return getComponentExecutable('ffmpeg', { optional: true });
}

// Разбор строк прогресса yt-dlp: "[download]  42.0% of ~125.00MiB at  8.10MiB/s
// ETA 00:15" и первой строки с назначением файла.
function parseProgressLine(line) {
  const percent = /^\[download\]\s+([\d.]+)%/.exec(line);
  if (percent) {
    const size = /\bof\s+~?([\d.]+\s*[KMGT]?i?B)/.exec(line);
    const speed = /\bat\s+([\d.]+\s*[KMGT]?i?B\/s)/.exec(line);
    const eta = /\bETA\s+(\d+:\d+(?::\d+)?)/.exec(line);
    return {
      percent: Number(percent[1]),
      size: size ? size[1] : '',
      speed: speed ? speed[1] : '',
      eta: eta ? eta[1] : ''
    };
  }
  const destination = /^\[download\]\s+Destination:\s+(.+)$/.exec(line);
  if (destination) return { destination: destination[1].trim() };
  const merger = /^\[Merger\]\s+Merging formats into\s+"(.+)"$/.exec(line);
  if (merger) return { merging: merger[1] };
  return null;
}

function emit(payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Канал литералом: так же, как files:import-progress в медиа-домене, —
  // контрактный тест ищет эмиттер по имени в send(...).
  mainWindow.webContents.send('ytdlp:progress', payload);
}

/**
 * Скачивает видео по ссылке в папку Загрузок. Возвращает путь к файлу.
 * Прогресс и завершение уходят в окно каналом ytdlp:progress.
 */
async function downloadVideo(rawUrl, options = {}) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Вставьте ссылку на видео (http или https).');
  }

  const executable = getYtDlpExecutable();
  const downloadsDirectory = app.getPath('downloads');
  const ffmpegLocation = getFfmpegLocation();
  const outputTemplate = options.outputTemplate
    || path.join(downloadsDirectory, '%(title).150s [%(id)s].%(ext)s');

  const args = [
    '-f', 'bestvideo*+bestaudio/best',
    '--merge-output-format', 'mp4',
    '-o', outputTemplate,
    '--newline',
    '--no-playlist',
    '--no-part'
  ];
  if (ffmpegLocation) args.push('--ffmpeg-location', ffmpegLocation);
  args.push(url);

  emit({ phase: 'started', url });
  activeDownloads.add(url);

  let lastPercent = -1;
  let destination = '';
  let mergedFile = '';
  // Файлы этой загрузки: их удалит stopActiveYtDlpProcesses, если приложение
  // закроется до завершения.
  const createdFiles = new Set();
  let child = null;
  try {
    const result = await new Promise((resolve, reject) => {
      child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      activeDownloadProcesses.set(child, { files: createdFiles });
      let stderr = '';
      const handleLine = raw => {
        for (const line of String(raw).split(/\r?\n/)) {
          if (!line.trim()) continue;
          const parsed = parseProgressLine(line);
          if (!parsed) continue;
          if (parsed.destination) {
            destination = parsed.destination;
            createdFiles.add(parsed.destination);
          }
          if (parsed.merging) {
            mergedFile = parsed.merging;
            // yt-dlp может выдать имя относительно cwd: складываем с каталогом
            // Destination, тот же путь вычисляется для итогового файла.
            createdFiles.add(path.isAbsolute(mergedFile)
              ? mergedFile
              : path.join(path.dirname(destination) || downloadsDirectory, mergedFile));
            emit({ phase: 'merging', file: parsed.merging });
          }
          if (parsed.percent === undefined) continue;
          if (parsed.percent === lastPercent) continue;
          lastPercent = parsed.percent;
          emit({ phase: 'progress', percent: parsed.percent, ...parsed, url });
        }
      };
      child.stdout.on('data', handleLine);
      child.stderr.on('data', chunk => {
        stderr += chunk;
        handleLine(chunk);
      });
      child.once('error', error => reject(error));
      child.once('close', code => {
        if (code === 0) {
          // Итоговый файл — результат склейки, если она была. yt-dlp в строке
          // Merger может дать как полный путь, так и имя относительно cwd.
          const finalFile = mergedFile
            ? (path.isAbsolute(mergedFile) ? mergedFile : path.join(path.dirname(destination) || downloadsDirectory, mergedFile))
            : destination || outputTemplate;
          resolve(finalFile);
        } else {
          reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `yt-dlp завершился с кодом ${code}.`));
        }
      });
    });
    emit({ phase: 'finished', url, file: result });
    return { ok: true, file: result };
  } catch (error) {
    emit({ phase: 'error', url, message: error.message || String(error) });
    throw error;
  } finally {
    activeDownloads.delete(url);
    if (child) activeDownloadProcesses.delete(child);
  }
}

// Гасит дерево процессов: при склейке yt-dlp порождает свой ffmpeg, и один
// kill() оставил бы его сиротой в Загрузках.
function terminateYtDlpProcess(child) {
  try { child.kill('SIGKILL'); } catch {}
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).unref();
    } catch {}
  }
}

// Удаляет недокачанные файлы. Пути приходят из вывода yt-dlp, но шаблон
// задаём мы: барьер isPathInside не даёт удалить что-либо вне Загрузок.
function removePartialDownload(filePath) {
  try {
    if (!isPathInside(app.getPath('downloads'), filePath)) {
      console.warn('Refusing to delete a downloaded file outside the Downloads directory:', filePath);
      return;
    }
    // Соседние временные файлы ytdlp (.part/.ytdl) копий не оставляют.
    fs.rmSync(filePath, { force: true });
    fs.rmSync(`${filePath}.part`, { force: true });
    fs.rmSync(`${filePath}.ytdl`, { force: true });
  } catch (error) {
    console.warn('Could not remove the partial download:', filePath, error.message || error);
  }
}

/**
 * Останавливает активные загрузки при закрытии приложения: убивает деревья
 * процессов и удаляет недокачанные файлы. Завершившиеся сами процессы не
 * трогает — их файлы целые. Возвращает false, если какой-то процесс не закрылся
 * за отведённое время.
 */
async function stopActiveYtDlpProcesses() {
  const entries = [...activeDownloadProcesses.entries()];
  activeDownloadProcesses.clear();
  if (!entries.length) return true;

  const outcomes = await Promise.all(entries.map(([child, entry]) => new Promise(resolve => {
    // Свой код выхода означает, что загрузка завершилась сама: файл целый,
    // и остановка засчитана — процесс уже не жив.
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ entry, timedOut: false, deleteFiles: false });
      return;
    }
    const timer = setTimeout(() => resolve({ entry, timedOut: true, deleteFiles: false }), YT_DLP_STOP_WAIT_MS);
    child.once('exit', code => {
      clearTimeout(timer);
      // Успешный код на выходе — загрузка завершилась в ту же секунду: удалять нельзя.
      resolve({ entry, timedOut: false, deleteFiles: code !== 0 });
    });
    terminateYtDlpProcess(child);
  })));

  for (const { entry, deleteFiles } of outcomes) {
    if (!deleteFiles) continue;
    for (const file of entry.files) removePartialDownload(file);
  }
  return outcomes.every(outcome => !outcome.timedOut);
}

function downloadInProgress() {
  return activeDownloads.size > 0;
}

module.exports = {
  setMainWindow,
  setShutdownGuard,
  downloadVideo,
  downloadInProgress,
  parseProgressLine,
  stopActiveYtDlpProcesses
};