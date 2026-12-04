/**
 * Домен загрузки видео через yt-dlp.
 *
 * Пути к yt-dlp и ffmpeg выбирает domains/component-updates.js: сначала
 * обновлённые копии в %APPDATA%/hdab/components, затем встроенные в приложение.
 * Домен запускает загрузку в папку Загрузок пользователя, разбирает прогресс
 * и стримит его в окно. Склейка видео и аудио идёт тем же ffmpeg.
 */

const { app } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { getComponentExecutable } = require('./component-updates.js');

// --- Инъекции из main-процесса ---
let mainWindow = null;
let shutdownGuard = () => false;
function setMainWindow(window) { mainWindow = window; }
function setShutdownGuard(guard) { shutdownGuard = typeof guard === 'function' ? guard : () => false; }

const activeDownloads = new Set();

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
  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      const handleLine = raw => {
        for (const line of String(raw).split(/\r?\n/)) {
          if (!line.trim()) continue;
          const parsed = parseProgressLine(line);
          if (!parsed) continue;
          if (parsed.destination) destination = parsed.destination;
          if (parsed.merging) {
            mergedFile = parsed.merging;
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
  }
}

function downloadInProgress() {
  return activeDownloads.size > 0;
}

module.exports = {
  setMainWindow,
  setShutdownGuard,
  downloadVideo,
  downloadInProgress,
  parseProgressLine
};