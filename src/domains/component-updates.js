/**
 * Домен обновлений внешних компонентов.
 *
 * yt-dlp и FFmpeg — отдельные исполняемые файлы, поэтому их можно обновлять
 * без переустановки приложения. Версии хранятся в профиле пользователя
 * (%APPDATA%/hdab/components), а встроенные бинарники остаются
 * резервным вариантом: сеть может быть недоступна, а загрузка обязана работать.
 */

const { app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const https = require('node:https');
const { spawn } = require('node:child_process');
const { isPathInside } = require('./paths.js');

const USER_AGENT = 'Hjvfy Discord Audio Bot (+https://github.com/neymirai/hdab)';
const GITHUB_YT_DLP_LATEST = 'https://github.com/yt-dlp/yt-dlp/releases/latest';
const FFMPEG_RELEASE_API = 'https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases?per_page=100';
const FFMPEG_RELEASE_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com'
]);
const FFMPEG_CHECKSUMS_NAME = 'checksums.sha256';

const COMPONENTS = {
  ytDlp: {
    id: 'yt-dlp',
    executableName: 'yt-dlp.exe',
    minimumDownloadBytes: 10_000_000
  },
  ffmpeg: {
    id: 'ffmpeg',
    executableName: 'ffmpeg.exe',
    minimumDownloadBytes: 5_000_000
  }
};

const activeRequests = new Set();
const activeProcesses = new Set();
const activeOperations = new Set();
const timers = new Map();
const busyComponents = new Set();
let updateQueue = Promise.resolve();

let mainWindow = null;
let shutdownStarted = () => false;

function emptyState() {
  return {
    status: 'idle',
    version: '',
    path: '',
    source: 'missing',
    latest: '',
    progress: 0,
    errorCode: '',
    checkedAt: null
  };
}

const componentState = {
  ytDlp: emptyState(),
  ffmpeg: emptyState()
};

function setShutdownGuard(provider) {
  shutdownStarted = typeof provider === 'function' ? provider : () => false;
}

function setMainWindow(window) {
  mainWindow = window;
}

// --- Чистые helpers: их проверяем без сети и без Electron. ---

function isSafeVersion(version) {
  return typeof version === 'string' && /^\d+(?:\.\d+)*$/.test(version.trim());
}

// Версии вроде 2026.11.23 (yt-dlp) и 9.1 (FFmpeg) сравниваем числовыми
// сегментами: строковое сравнение отбрасывало бы "9.10" как меньшее, чем "9.9".
function compareVersions(left, right) {
  if (!isSafeVersion(left) || !isSafeVersion(right)) {
    return String(left ?? '') === String(right ?? '') ? 0 : NaN;
  }
  const leftParts = String(left).split('.').map(Number);
  const rightParts = String(right).split('.').map(Number);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const a = leftParts[index] ?? 0;
    const b = rightParts[index] ?? 0;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}

function parseYtDlpReleaseTag(finalUrl) {
  const match = /\/releases\/tag\/([^/?#]+)/.exec(String(finalUrl || ''));
  if (!match) return null;
  const version = decodeURIComponent(match[1]);
  return isSafeVersion(version) ? version : null;
}

function parseSha512Sums(text, fileName) {
  for (const line of String(text || '').split('\n')) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name === fileName && /^[a-f0-9]{128}$/i.test(hash || '')) return hash.toLowerCase();
  }
  return null;
}

function parseChecksumFile(text, fileName = '') {
  const content = String(text || '').trim();
  if (!fileName) {
    const match = /^([a-f0-9]{64})$/i.exec(content);
    return match ? match[1].toLowerCase() : null;
  }
  for (const line of content.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(line.trim());
    if (match && match[2] === fileName) return match[1].toLowerCase();
  }
  return null;
}

function parseYtDlpVersionOutput(output) {
  const firstLine = String(output || '').trim().split(/\r?\n/)[0] || '';
  const match = /^(\d{4}\.\d{1,2}\.\d{1,2}(?:\.\d+)?)/.exec(firstLine.trim());
  return match && isSafeVersion(match[1]) ? match[1] : null;
}

function parseFfmpegVersionOutput(output) {
  const lines = String(output || '').split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*ffmpeg version n?(\d+(?:\.\d+)*)\b/i.exec(line);
    if (match && isSafeVersion(match[1])) return match[1];
  }
  return null;
}

function isTrustedFfmpegAssetUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && FFMPEG_RELEASE_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function parseFfmpegReleaseAssets(releases) {
  if (!Array.isArray(releases)) return [];
  return releases
    .filter(release => !release?.draft && !release?.prerelease && Array.isArray(release?.assets))
    .flatMap(release => release.assets.map(asset => ({ release, asset })))
    .map(item => ({ ...item, version: parseFfmpegReleaseVersionFromAssetName(item.asset?.name) }))
    .filter(item => {
      const checksumAsset = item.release.assets.find(asset => asset?.name === FFMPEG_CHECKSUMS_NAME);
      return item.version
        && item.asset?.browser_download_url
        && item.asset.size >= COMPONENTS.ffmpeg.minimumDownloadBytes
        && isTrustedFfmpegAssetUrl(item.asset.browser_download_url)
        && isTrustedFfmpegAssetUrl(checksumAsset?.browser_download_url);
    })
    .sort((left, right) => compareVersions(right.version, left.version));
}

function parseFfmpegReleaseAsset(release, name) {
  return release?.assets?.find(asset => asset?.name === name) || null;
}

function parseFfmpegReleaseVersionFromAssetName(name) {
  const match = /^ffmpeg-n(\d+(?:\.\d+)+)-latest-win64-gpl-\1\.zip$/.exec(String(name || ''));
  return match ? match[1] : null;
}

function parseVersionFromExecutable(name, output) {
  return name === 'ytDlp'
    ? parseYtDlpVersionOutput(output)
    : parseFfmpegVersionOutput(output);
}

function isSafeComponentRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) return false;
  if (path.isAbsolute(relativePath)) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(relativePath)) return false;
  return true;
}

function buildVersionDirectoryName(version, checksum) {
  const safeChecksum = /^[a-f0-9]+$/i.test(checksum || '') ? String(checksum).slice(0, 12) : 'unknown';
  return `${version}@${safeChecksum}`;
}

// --- Paths and version metadata ---

function componentsRoot() {
  return path.join(app.getPath('userData'), 'components');
}

function componentDirectory(name) {
  return path.join(componentsRoot(), COMPONENTS[name].id);
}

function currentEntryPath(name) {
  return path.join(componentDirectory(name), 'current.json');
}

function previousEntryPath(name) {
  return path.join(componentDirectory(name), 'previous.json');
}

function readEntry(filePath, name) {
  const root = componentDirectory(name);
  try {
    if (!fs.existsSync(filePath)) return null;
    const entry = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const version = String(entry?.version || '');
    const executableRelative = String(entry?.executable || '');
    if (!isSafeVersion(version) || !isSafeComponentRelativePath(executableRelative)) return null;
    const executablePath = path.resolve(root, executableRelative);
    if (!isPathInside(root, executablePath)) return null;
    return {
      version,
      executable: executableRelative,
      executablePath,
      checksum: String(entry?.checksum || ''),
      algorithm: String(entry?.algorithm || ''),
      checksumKind: String(entry?.checksumKind || (name === 'ffmpeg' ? 'archive' : 'executable')),
      activatedAt: String(entry?.activatedAt || '')
    };
  } catch {
    // Повреждённый указатель не должен ломать запуск: компонент считается
    // отсутствующим, а getComponentExecutable сообщит об этом ошибкой.
    return null;
  }
}

function readCurrentEntry(name) {
  const entry = readEntry(currentEntryPath(name), name);
  if (entry && fs.existsSync(entry.executablePath)) return entry;
  return null;
}

function cleanupStaleDownloads(name) {
  const root = componentDirectory(name);
  if (!fs.existsSync(root)) return;
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    const isStaleDirectory = item.isDirectory() && item.name.startsWith('.download-');
    const isStaleFile = item.isFile() && item.name.endsWith('.tmp');
    if (!isStaleDirectory && !isStaleFile) continue;
    try {
      fs.rmSync(path.join(root, item.name), { recursive: true, force: true });
    } catch {
      // Инсталлятор антивируса или предыдущий процесс могут кратко держать файл.
    }
  }
}

async function renameWithRetry(sourcePath, targetPath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      await fs.promises.rename(sourcePath, targetPath);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  throw lastError;
}

function writeEntryAtomically(filePath, entry) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(entry, null, 2));
  try {
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    fs.rmSync(filePath, { force: true });
    fs.renameSync(temporaryPath, filePath);
  }
}

function activateEntry(name, entry) {
  const root = componentDirectory(name);
  const previousEntry = readEntry(currentEntryPath(name), name);
  writeEntryAtomically(currentEntryPath(name), entry);
  if (previousEntry) writeEntryAtomically(previousEntryPath(name), previousEntry);
  else fs.rmSync(previousEntryPath(name), { force: true });
  cleanupOldVersions(name);
}

function cleanupOldVersions(name) {
  const root = componentDirectory(name);
  if (!fs.existsSync(root)) return;
  const keep = new Set();
  for (const entryPath of [currentEntryPath(name), previousEntryPath(name)]) {
    const entry = readEntry(entryPath, name);
    if (!entry) continue;
    keep.add(path.resolve(path.dirname(entry.executablePath)));
  }
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    const itemPath = path.join(root, item.name);
    if (!item.isDirectory()) continue;
    if (keep.has(path.resolve(itemPath))) continue;
    try {
      fs.rmSync(itemPath, { recursive: true, force: true });
    } catch {
      // Windows может удерживать старую версию: она удалится в следующий раз.
    }
  }
}

function resolveActiveComponentSync(name) {
  const current = readCurrentEntry(name);
  if (current) {
    return { path: current.executablePath, source: 'updated', version: current.version, current };
  }
  return { path: null, source: 'missing', version: '' };
}

function getComponentExecutable(name, options = {}) {
  const active = resolveActiveComponentSync(name);
  if (active.path) return active.path;
  if (options.optional) return null;
  const componentId = COMPONENTS[name].id;
  throw new Error(`Не найден ${componentId}. Проверьте %APPDATA%/hdab/components/${componentId} или нажмите «Проверить обновления».`);
}

// --- State for the UI ---

function publishState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('updates:status', getStateSnapshot());
}

function patchState(name, patch) {
  componentState[name] = { ...componentState[name], ...patch };
  publishState();
}

const KNOWN_UPDATE_ERROR_CODES = new Set([
  'updatesNetworkFailed',
  'updatesSourceBusy',
  'updatesChecksumFailed',
  'updatesVersionUnknown',
  'updatesDownloadFailed',
  'updatesExtractFailed',
  'updatesMissingTool',
  'updatesReleaseUnknown',
  'updatesErrorVersion',
  'updatesDownloadInterrupted',
  'applicationClosing'
]);

const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT'
]);

function isInterruptedError(error) {
  const code = String(error?.code || '');
  if (code === 'ECONNABORTED') return true;
  return /aborted|interrupted|Application is closing/i.test(String(error?.message || ''));
}

function isNetworkError(error) {
  const code = String(error?.code || '');
  if (NETWORK_ERROR_CODES.has(code)) return true;
  return /timed out|redirect|HTTP \d{3}|Only HTTPS|TLS|certificate|socket/i.test(String(error?.message || ''));
}

// Сетевой сбой должен показывать «сеть недоступна», а не общий «не удалось
// скачать». Неизвестные коды не должны утекать в интерфейс как ENOENT/EPIPE.
function updateErrorCodeForError(error) {
  const code = String(error?.code || '');
  if (KNOWN_UPDATE_ERROR_CODES.has(code)) return code;
  if (isInterruptedError(error)) return 'updatesDownloadInterrupted';
  if (isNetworkError(error)) return 'updatesNetworkFailed';
  if (code === 'ENOENT') return 'updatesMissingTool';
  if (code === 'ENOSPC' || code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') return 'updatesDownloadFailed';
  return 'updatesDownloadFailed';
}

function getStateSnapshot() {
  return {
    app: {
      version: app.getVersion(),
      packaged: app.isPackaged,
      platform: process.platform
    },
    components: {
      ytDlp: { ...componentState.ytDlp },
      ffmpeg: { ...componentState.ffmpeg }
    }
  };
}

async function getState() {
  for (const name of Object.keys(COMPONENTS)) {
    const active = resolveActiveComponentSync(name);
    let version = active.version || componentState[name].version || '';
    if (!version && active.path) {
      try { version = await executableVersionSafe(name, active.path); } catch { version = ''; }
    }
    componentState[name] = {
      ...componentState[name],
      version,
      path: active.path || '',
      source: active.source
    };
  }
  publishState();
  return getStateSnapshot();
}

// --- Process helpers ---

function runProcess(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = callback => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      activeProcesses.delete(child);
      callback();
    };
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ['ignore', options.captureOutput ? 'pipe' : 'ignore', options.captureOutput ? 'pipe' : 'ignore']
    });
    activeProcesses.add(child);
    let stdout = '';
    let stderr = '';
    if (options.captureOutput && child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; });
    }
    if (options.captureOutput && child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { stderr += chunk; });
    }
    const timeout = setTimeout(() => {
      finish(() => {
        try { child.kill('SIGKILL'); } catch {}
        const error = new Error('Process timeout.');
        error.code = options.timeoutCode || options.errorCode || 'updatesErrorVersion';
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      });
    }, options.timeoutMs || 30_000);
    child.once('error', error => finish(() => {
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    }));
    child.once('close', code => finish(() => {
      if (code === 0) resolve({ code, stdout, stderr });
      else {
        const error = new Error(`Process exited with code ${code}.`);
        error.code = options.errorCode || 'updatesErrorVersion';
        error.exitCode = code;
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      }
    }));
  });
}

async function executableVersionSafe(name, executablePath) {
  if (!executablePath || !fs.existsSync(executablePath)) {
    const error = new Error(`Component ${COMPONENTS[name].id} executable is missing.`);
    error.code = 'updatesErrorVersion';
    throw error;
  }
  if (name === 'ytDlp') {
    const result = await runProcess(executablePath, ['--version'], { captureOutput: true, timeoutMs: 10_000 });
    const version = parseYtDlpVersionOutput(result.stdout);
    if (!version) {
      const error = new Error(`Component ${COMPONENTS[name].id} did not print a recognizable version.`);
      error.code = 'updatesErrorVersion';
      error.stdout = result.stdout;
      error.stderr = result.stderr;
      throw error;
    }
    return version;
  }
  const result = await runProcess(executablePath, ['-version'], { captureOutput: true, timeoutMs: 15_000 });
  const output = `${result.stdout}\n${result.stderr}`;
  const version = parseFfmpegVersionOutput(output);
  if (!version) {
    const error = new Error(`Component ${COMPONENTS[name].id} did not print a recognizable version.`);
    error.code = 'updatesErrorVersion';
    error.stdout = result.stdout;
    error.stderr = result.stderr;
    throw error;
  }
  return version;
}

async function verifyExecutableVersion(name, executablePath, expectedVersion) {
  const version = await executableVersionSafe(name, executablePath);
  if (!version) {
    const error = new Error(`Component ${COMPONENTS[name].id} returned an unknown version.`);
    error.code = 'updatesErrorVersion';
    throw error;
  }
  if (expectedVersion && compareVersions(version, expectedVersion) !== 0) {
    const error = new Error(`Component ${COMPONENTS[name].id} version mismatch: expected ${expectedVersion}, got ${version}.`);
    error.code = 'updatesErrorVersion';
    throw error;
  }
}

function resolveSevenZipExecutable() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'bin', '7za.exe');
  try {
    const { path7za } = require('7zip-bin');
    return path7za;
  } catch {
    return null;
  }
}

// --- Network helpers ---

// 429/502/503/504 — временные ответы источника, их имеет смысл повторить.
const RETRYABLE_UPDATE_STATUS = new Set([429, 502, 503, 504]);
const UPDATE_RETRY_ATTEMPTS = 2;
const UPDATE_RETRY_BASE_DELAY_MS = 2_000;
// Ограничение важно: Retry-After иногда просит ждать десять минут, а проверка
// обновлений не должна подвешивать интерфейс на всё это время.
const UPDATE_RETRY_MAX_DELAY_MS = 8_000;

// Retry-After приходит либо секундами, либо HTTP-датой. Возвращаем задержку в
// миллисекундах; непонятное значение просто игнорируется.
function parseRetryAfterMs(headers) {
  const raw = headers?.['retry-after'];
  if (raw == null) return 0;
  const text = String(raw).trim();
  if (!text) return 0;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function requestOnce(url, options = {}) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      reject(new Error('Invalid update URL.'));
      return;
    }
    if (parsedUrl.protocol !== 'https:') {
      reject(new Error('Only HTTPS update endpoints are allowed.'));
      return;
    }
    const request = https.request(url, {
      method: options.method || 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: options.accept || (parsedUrl.hostname === 'api.github.com' ? 'application/vnd.github+json' : '*/*')
      }
    }, response => {
      activeRequests.add(request);
      response.once('close', () => activeRequests.delete(request));
      // На редиректе и не-200 поток лишь resume() и бросается ошибка, не дочитывая
      // тело: обрыв сокета после этого дал бы unhandled 'error' (uncaughtException).
      response.once('error', () => { try { request.destroy(); } catch {} });
      resolve({ finalUrl: url, statusCode: response.statusCode, headers: response.headers, response });
    });
    activeRequests.add(request);
    request.on('error', error => {
      activeRequests.delete(request);
      reject(error);
    });
    request.setTimeout(options.timeoutMs || 30_000, () => {
      const error = new Error('Update request timed out.');
      error.code = 'updatesNetworkFailed';
      request.destroy(error);
    });
    request.end();
  });
}

async function followRedirects(url, options = {}, redirectCount = 0) {
  if (redirectCount > 6) {
    const error = new Error('Too many redirects while updating components.');
    error.code = 'updatesNetworkFailed';
    throw error;
  }
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'https:') {
    const error = new Error('Only HTTPS update endpoints are allowed.');
    error.code = 'updatesNetworkFailed';
    throw error;
  }
  if (options.allowedHosts && !options.allowedHosts.has(parsedUrl.hostname.toLowerCase())) {
    const error = new Error('Update URL host is not trusted.');
    error.code = 'updatesNetworkFailed';
    throw error;
  }
  const result = await requestOnce(url, options);
  if (result.statusCode >= 300 && result.statusCode < 400 && result.headers.location) {
    result.response.resume();
    const nextUrl = new URL(result.headers.location, result.finalUrl).toString();
    return followRedirects(nextUrl, options, redirectCount + 1);
  }
  if (result.statusCode !== 200) {
    result.response.resume();
    const retryable = RETRYABLE_UPDATE_STATUS.has(result.statusCode);
    const error = new Error(`HTTP ${result.statusCode} while updating components.`);
    // Перегруженный источник — не «сеть недоступна»: пользователю нужно
    // понятное «попробуйте позже», а не совет проверять подключение.
    error.code = retryable ? 'updatesSourceBusy' : 'updatesNetworkFailed';
    error.statusCode = result.statusCode;
    const retryAfterMs = parseRetryAfterMs(result.headers);
    if (retryAfterMs > 0) error.retryAfterMs = retryAfterMs;
    throw error;
  }
  return result;
}

async function readText(url, options = {}) {
  let result;
  for (let attempt = 0; ; attempt += 1) {
    if (shutdownStarted()) {
      const error = new Error('Application is closing.');
      error.code = 'applicationClosing';
      throw error;
    }
    try {
      result = await followRedirects(url, { ...options, method: options.method || 'GET' });
      break;
    } catch (error) {
      if (attempt >= UPDATE_RETRY_ATTEMPTS || shutdownStarted() || !RETRYABLE_UPDATE_STATUS.has(error.statusCode)) throw error;
      // Учитываем Retry-After, но не ждём больше предела: длинная пауза
      // источника не должна блокировать проверку остальных компонентов.
      const backoffMs = UPDATE_RETRY_BASE_DELAY_MS * 2 ** attempt;
      const waitMs = Math.min(
        UPDATE_RETRY_MAX_DELAY_MS,
        Math.max(backoffMs, Number(error.retryAfterMs) || 0)
      );
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
  const chunks = [];
  for await (const chunk of result.response) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function downloadFileTo(url, destination, options = {}) {
  const result = await followRedirects(url, {
    timeoutMs: options.timeoutMs || 120_000,
    allowedHosts: options.allowedHosts
  });
  const total = Number(result.headers['content-length'] || 0);
  const hash = crypto.createHash(options.algorithm || 'sha512');
  const writeStream = fs.createWriteStream(destination);
  let downloaded = 0;
  let lastPercent = -1;
  let lastUnknownLengthBucket = -1;

  await new Promise((resolve, reject) => {
    result.response.on('data', chunk => {
      hash.update(chunk);
      downloaded += chunk.length;
      if (total > 0) {
        const percent = Math.min(99, Math.floor(downloaded / total * 100));
        if (percent !== lastPercent) {
          lastPercent = percent;
          options.onProgress?.({ percent, downloaded, total });
        }
      } else {
        // Без content-length процент неизвестен. Событие на каждый чанк
        // заваливало бы renderer одинаковыми сообщениями; одного на мегабайт
        // достаточно, чтобы показать «качается без процента».
        const bucket = Math.floor(downloaded / (1024 * 1024));
        if (bucket !== lastUnknownLengthBucket) {
          lastUnknownLengthBucket = bucket;
          options.onProgress?.({ percent: 0, downloaded, total });
        }
      }
      // Диск может отставать от сети: без backpressure большой FFmpeg начнёт
      // копиться в буферах и оперативной памяти.
      if (writeStream.write(chunk) === false) result.response.pause();
    });
    writeStream.on('drain', () => result.response.resume());
    result.response.on('error', error => finishDownload(error));
    writeStream.on('error', error => finishDownload(error));
    result.response.on('end', () => writeStream.end());
    writeStream.on('close', () => finishDownload(null));

    async function finishDownload(error) {
      if (finishDownload.settled) return;
      finishDownload.settled = true;
      if (error) {
        try { writeStream.destroy(); } catch {}
        // И поток ответа тоже: иначе сокет зависнет до таймаута запроса (120 с).
        try { result.response.destroy(); } catch {}
        reject(error);
        return;
      }
      resolve();
    }
  });

  const stat = await fs.promises.stat(destination).catch(() => null);
  if (!stat || stat.size < (options.minimumBytes || 0)) {
    await fs.promises.rm(destination, { force: true });
    const error = new Error('Downloaded component file is too small.');
    error.code = 'updatesDownloadFailed';
    throw error;
  }

  if (options.expectedChecksum) {
    const actual = hash.digest('hex');
    if (actual !== String(options.expectedChecksum).toLowerCase()) {
      await fs.promises.rm(destination, { force: true });
      const error = new Error('Downloaded component checksum mismatch.');
      error.code = 'updatesChecksumFailed';
      throw error;
    }
  }
}

// --- Release discovery ---

async function fetchYtDlpReleaseInfo() {
  const latest = await followRedirects(GITHUB_YT_DLP_LATEST, { method: 'HEAD', timeoutMs: 20_000 });
  const version = parseYtDlpReleaseTag(latest.finalUrl);
  if (!version) {
    const error = new Error('Could not resolve the latest yt-dlp release tag.');
    error.code = 'updatesReleaseUnknown';
    throw error;
  }
  const sumsText = await readText(`https://github.com/yt-dlp/yt-dlp/releases/download/${version}/SHA2-512SUMS`);
  const checksum = parseSha512Sums(sumsText, 'yt-dlp.exe');
  if (!checksum) {
    const error = new Error('SHA2-512SUMS has no yt-dlp.exe entry.');
    error.code = 'updatesChecksumFailed';
    throw error;
  }
  return {
    version,
    checksum,
    algorithm: 'sha512',
    downloadUrl: `https://github.com/yt-dlp/yt-dlp/releases/download/${version}/yt-dlp.exe`
  };
}

async function fetchFfmpegReleaseInfo() {
  const releaseText = await readText(FFMPEG_RELEASE_API);
  let release;
  try {
    release = JSON.parse(releaseText);
  } catch {
    const error = new Error('FFmpeg release metadata is invalid.');
    error.code = 'updatesReleaseUnknown';
    throw error;
  }
  if (!Array.isArray(release)) {
    const error = new Error('FFmpeg release metadata is incomplete.');
    error.code = 'updatesReleaseUnknown';
    throw error;
  }
  const assets = parseFfmpegReleaseAssets(release);
  const selected = assets[0];
  const version = selected?.version;
  const asset = selected?.asset;
  const archiveName = asset?.name || '';
  const checksumsAsset = parseFfmpegReleaseAsset(selected?.release, FFMPEG_CHECKSUMS_NAME);
  if (!asset || !checksumsAsset?.browser_download_url || !isTrustedFfmpegAssetUrl(checksumsAsset.browser_download_url) || !isSafeVersion(version)) {
    const error = new Error('The FFmpeg Windows release asset or version is missing.');
    error.code = 'updatesReleaseUnknown';
    throw error;
  }
  const checksumText = await readText(checksumsAsset.browser_download_url, { allowedHosts: FFMPEG_RELEASE_HOSTS });
  const checksum = parseChecksumFile(checksumText, archiveName);
  if (!checksum) {
    const error = new Error('FFmpeg archive checksum is missing from the release.');
    error.code = 'updatesChecksumFailed';
    throw error;
  }
  return {
    version,
    checksum,
    algorithm: 'sha256',
    downloadUrl: asset.browser_download_url,
    allowedHosts: FFMPEG_RELEASE_HOSTS
  };
}

async function fetchReleaseInfo(name) {
  return name === 'ytDlp' ? fetchYtDlpReleaseInfo() : fetchFfmpegReleaseInfo();
}

// --- Extraction and install ---

async function findFileRecursively(directory, fileName) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const itemPath = path.join(directory, item.name);
    if (item.isDirectory()) {
      const found = await findFileRecursively(itemPath, fileName);
      if (found) return found;
    } else if (item.name === fileName) {
      return itemPath;
    }
  }
  return null;
}

async function downloadAndInstallComponent(name, info) {
  const root = componentDirectory(name);
  await fs.promises.mkdir(root, { recursive: true });
  const temporaryDirectory = path.join(root, `.download-${Date.now()}-${process.pid}`);
  await fs.promises.mkdir(temporaryDirectory, { recursive: true });

  try {
    let executablePath;
    if (name === 'ytDlp') {
      executablePath = path.join(temporaryDirectory, COMPONENTS[name].executableName);
      await downloadFileTo(info.downloadUrl, executablePath, {
        algorithm: info.algorithm,
        expectedChecksum: info.checksum,
        minimumBytes: COMPONENTS[name].minimumDownloadBytes,
        onProgress: progress => patchState(name, { progress: progress.percent || 0 })
      });
    } else {
      const archivePath = path.join(temporaryDirectory, path.basename(info.downloadUrl));
      await downloadFileTo(info.downloadUrl, archivePath, {
        algorithm: info.algorithm,
        expectedChecksum: info.checksum,
        minimumBytes: COMPONENTS[name].minimumDownloadBytes,
        allowedHosts: info.allowedHosts,
        onProgress: progress => patchState(name, { progress: progress.percent || 0 })
      });
      const sevenZip = resolveSevenZipExecutable();
      if (!sevenZip || !fs.existsSync(sevenZip)) {
        const error = new Error('The 7-Zip extraction helper is missing.');
        error.code = 'updatesMissingTool';
        throw error;
      }
      const extractedDirectory = path.join(temporaryDirectory, 'extracted');
      await fs.promises.mkdir(extractedDirectory, { recursive: true });
      await runProcess(sevenZip, [
        'x', archivePath, `-o${extractedDirectory}`, '-y',
        '-bso0', '-bse1', '-ir!*ffmpeg.exe'
      ], { timeoutMs: 90_000, errorCode: 'updatesExtractFailed', timeoutCode: 'updatesExtractFailed' });
      const extractedExecutable = await findFileRecursively(extractedDirectory, COMPONENTS[name].executableName);
      if (!extractedExecutable || !isPathInside(extractedDirectory, extractedExecutable)) {
        const error = new Error('FFmpeg executable was not found in the release archive.');
        error.code = 'updatesExtractFailed';
        throw error;
      }
      executablePath = path.join(temporaryDirectory, COMPONENTS[name].executableName);
      await renameWithRetry(extractedExecutable, executablePath);
      await fs.promises.rm(extractedDirectory, { recursive: true, force: true });
      await fs.promises.rm(archivePath, { force: true });
    }

    await verifyExecutableVersion(name, executablePath, info.version);

    const versionDirectory = path.join(root, buildVersionDirectoryName(info.version, info.checksum));
    if (fs.existsSync(versionDirectory)) {
      await fs.promises.rm(versionDirectory, { recursive: true, force: true });
    }
    const finalExecutable = path.join(versionDirectory, COMPONENTS[name].executableName);
    try {
      await renameWithRetry(temporaryDirectory, versionDirectory);
    } catch (renameError) {
      // Свежий каталог может быть на короткое время заблокирован антивирусом
      // или только что завершённым процессом проверки версии. Вместо переименования
      // всей папки копируем единственный нужный бинарник и повторно проверяем его.
      await fs.promises.mkdir(versionDirectory, { recursive: true });
      const copyTarget = `${finalExecutable}.copy`;
      await fs.promises.copyFile(executablePath, copyTarget);
      await fs.promises.rm(finalExecutable, { force: true });
      await fs.promises.rename(copyTarget, finalExecutable);
      await verifyExecutableVersion(name, finalExecutable, info.version);
      await fs.promises.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
    }
    await fs.promises.mkdir(root, { recursive: true });

    try {
      activateEntry(name, {
        version: info.version,
        executable: path.relative(root, finalExecutable),
        checksum: info.checksum,
        algorithm: info.algorithm,
        checksumKind: name === 'ffmpeg' ? 'archive' : 'executable',
        activatedAt: new Date().toISOString()
      });
    } catch (activateError) {
      // Установка не завершена: не оставляем несопровождаемый каталог версии.
      await fs.promises.rm(versionDirectory, { recursive: true, force: true }).catch(() => {});
      throw activateError;
    }
    return getStateSnapshot().components[name];
  } catch (error) {
    await fs.promises.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function runComponentCheck(name) {
  if (!COMPONENTS[name]) throw new Error(`Unknown component: ${name}`);
  if (busyComponents.has(name)) return getStateSnapshot().components[name];
  if (shutdownStarted()) {
    const error = new Error('Application is closing.');
    error.code = 'applicationClosing';
    throw error;
  }
  // Флаг отключения обновлений гасит и сетевую проверку: он означает
  // «обновления компонентов выключены» (тестовый прогон, офлайн-окружение).
  // Раньше его честно проверял только initialize(), и ручная проверка из
  // настроек всё равно уходила в сеть.
  if (process.env.HDAB_DISABLE_COMPONENT_UPDATES === '1') {
    return getStateSnapshot().components[name];
  }

  busyComponents.add(name);
  cleanupStaleDownloads(name);
  patchState(name, { status: 'checking', progress: 0, latest: '', errorCode: '' });
  try {
    const info = await fetchReleaseInfo(name);
    patchState(name, { latest: info.version });

    const current = readCurrentEntry(name);
    const active = resolveActiveComponentSync(name);
    const needsDownload = !current
      || compareVersions(info.version, current.version) > 0
      || (current.checksum && info.checksum && current.checksum !== info.checksum);

    if (!needsDownload) {
      patchState(name, {
        status: 'ready',
        version: active.version || info.version,
        path: active.path || '',
        source: active.source,
        progress: 100,
        errorCode: '',
        checkedAt: new Date().toISOString()
      });
      return getStateSnapshot().components[name];
    }

    patchState(name, { status: 'downloading', progress: 0, errorCode: '' });
    const downloadOperation = downloadAndInstallComponent(name, info);
    activeOperations.add(downloadOperation);
    try {
      await downloadOperation;
    } finally {
      activeOperations.delete(downloadOperation);
    }
    const installed = resolveActiveComponentSync(name);
    patchState(name, {
      status: 'ready',
      version: installed.version || info.version,
      path: installed.path || '',
      source: installed.source,
      latest: info.version,
      progress: 100,
      errorCode: '',
      checkedAt: new Date().toISOString()
    });
    return getStateSnapshot().components[name];
  } catch (error) {
    console.warn(`Component update failed for ${COMPONENTS[name].id}:`, {
      message: error?.message,
      code: error?.code,
      exitCode: error?.exitCode,
      nativeErrorCode: error?.code,
      stdout: error?.stdout ? String(error.stdout).slice(0, 2000) : undefined,
      stderr: error?.stderr ? String(error.stderr).slice(0, 2000) : undefined
    });
    patchState(name, {
      status: 'error',
      progress: 0,
      errorCode: updateErrorCodeForError(error),
      checkedAt: new Date().toISOString()
    });
    throw error;
  } finally {
    busyComponents.delete(name);
  }
}

// Все проверки и загрузки идут одной очередью: yt-dlp и FFmpeg не должны
// скачиваться параллельно, если стартовая проверка ещё выполняется.
function checkComponent(name) {
  const task = updateQueue.then(() => runComponentCheck(name), () => runComponentCheck(name));
  updateQueue = task.catch(() => {});
  return task;
}

async function checkAll() {
  const results = {};
  for (const name of ['ytDlp', 'ffmpeg']) {
    try {
      results[name] = await checkComponent(name);
    } catch {
      results[name] = getStateSnapshot().components[name];
    }
  }
  return { ...getStateSnapshot(), results };
}

// --- Scheduling and shutdown ---

async function runStartupChecks() {
  for (const name of ['ytDlp', 'ffmpeg']) {
    if (shutdownStarted()) return;
    try {
      await checkComponent(name);
    } catch {
      // Состояние ошибки уже опубликовано: запуск не должен падать из-за сети.
    }
  }
}

function initialize() {
  for (const name of Object.keys(COMPONENTS)) cleanupStaleDownloads(name);
  if (process.env.HDAB_DISABLE_COMPONENT_UPDATES === '1') {
    publishState();
    return;
  }

  // Каждый запуск проверяет компоненты сразу: yt-dlp, затем FFmpeg.
  // Повторных проверок по расписанию здесь нет.
  const startupTimer = setTimeout(() => {
    timers.delete('startup');
    void runStartupChecks();
  }, 0);
  if (typeof startupTimer.unref === 'function') startupTimer.unref();
  timers.set('startup', startupTimer);
  publishState();
}

async function abortActiveOperations() {
  for (const [, timer] of timers) clearTimeout(timer);
  timers.clear();
  for (const request of activeRequests) request.destroy(new Error('Application is closing.'));
  for (const child of activeProcesses) {
    try { child.kill('SIGKILL'); } catch {}
  }
  // Скачивание само удалит свою временную папку после отмены, но не должно
  // подвесить выход. Ждём не больше трёх секунд.
  if (!activeOperations.size) return true;
  await Promise.race([
    Promise.allSettled([...activeOperations]),
    new Promise(resolve => setTimeout(resolve, 3_000))
  ]);
  return true;
}

module.exports = {
  COMPONENTS,
  setMainWindow,
  setShutdownGuard,
  initialize,
  checkAll,
  getState,
  abortActiveOperations,
  getComponentExecutable,
  resolveActiveComponentSync,
  executableVersionSafe,
  compareVersions,
  updateErrorCodeForError,
  parseYtDlpReleaseTag,
  parseSha512Sums,
  parseChecksumFile,
  parseVersionFromExecutable,
  isSafeComponentRelativePath,
  parseFfmpegReleaseAsset,
  parseFfmpegReleaseVersionFromAssetName,
  isTrustedFfmpegAssetUrl,
  parseFfmpegReleaseAssets,
  buildVersionDirectoryName
};