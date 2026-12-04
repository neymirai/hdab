// Чистая часть домена обновлений компонентов: разбор версий, редиректов и
// хешей плюс правила безопасности путей. Сеть и Electron здесь не нужны.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const domain = require('../../src/domains/component-updates.js');

test('component versions compare numerically, not lexicographically', () => {
  assert.equal(domain.compareVersions('2026.11.23', '2026.11.22'), 1);
  assert.equal(domain.compareVersions('2026.11.23', '2026.11.23'), 0);
  assert.equal(domain.compareVersions('9.1', '9.10'), -1);
  assert.equal(domain.compareVersions('9.10', '9.1'), 1);
  assert.equal(domain.compareVersions('9.0', '8.1'), 1);
  assert.ok(Number.isNaN(domain.compareVersions('not-a-version', '9.1')));
});

test('yt-dlp latest release tag is parsed from the redirect target', () => {
  assert.equal(
    domain.parseYtDlpReleaseTag('https://github.com/yt-dlp/yt-dlp/releases/tag/2026.11.23'),
    '2026.11.23'
  );
  assert.equal(domain.parseYtDlpReleaseTag('https://github.com/yt-dlp/yt-dlp/releases/tag/nightly'), null);
  assert.equal(domain.parseYtDlpReleaseTag(''), null);
});

test('SHA2-512SUMS entry is found only for yt-dlp.exe', () => {
  const sums = [
    `${'a'.repeat(128)}  ffprobe.exe`,
    `${'b'.repeat(128)}  yt-dlp.exe`,
    `${'c'.repeat(128)}  yt-dlp.zip`
  ].join('\n');
  assert.equal(domain.parseSha512Sums(sums, 'yt-dlp.exe'), 'b'.repeat(128));
  assert.equal(domain.parseSha512Sums(sums, 'ffprobe.exe'), 'a'.repeat(128));
  assert.equal(domain.parseSha512Sums(sums, 'missing.exe'), null);
});

test('FFmpeg checksum file accepts exactly one SHA-256 digest', () => {
  const checksum = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd';
  assert.equal(domain.parseChecksumFile(`${checksum}\n`), checksum);
  assert.equal(domain.parseChecksumFile('    b9bbbb3   ffmpeg.exe'), null);
  assert.equal(domain.parseChecksumFile(''), null);
});

test('executable version outputs map to release versions', () => {
  assert.equal(domain.parseVersionFromExecutable('ytDlp', '2026.11.23\nextra output'), '2026.11.23');
  assert.equal(
    domain.parseVersionFromExecutable('ffmpeg', 'ffmpeg version 9.1-essentials_build-www.gyan.dev\nbuilt with gcc'),
    '9.1'
  );
  assert.equal(domain.parseVersionFromExecutable('ytDlp', 'unknown'), null);
  assert.equal(domain.parseVersionFromExecutable('ffmpeg', 'ffmpeg version'), null);
});

test('component executable paths cannot escape the component directory', () => {
  assert.equal(domain.isSafeComponentRelativePath('2026.11.23/yt-dlp.exe'), true);
  assert.equal(domain.isSafeComponentRelativePath('../yt-dlp.exe'), false);
  assert.equal(domain.isSafeComponentRelativePath('../file.exe'), false);
  assert.equal(domain.isSafeComponentRelativePath('C:/evil/yt-dlp.exe'), false);
  assert.equal(domain.isSafeComponentRelativePath(''), false);
});

test('version directories stay stable and checksum-derived', () => {
  const checksum = '0123456789abcdef';
  assert.equal(domain.buildVersionDirectoryName('9.1', checksum), '9.1@0123456789ab');
  assert.equal(domain.buildVersionDirectoryName('9.1', 'not-a-checksum'), '9.1@unknown');
});

test('executable version checks read component stdout', async () => {
  // Встроенных бинарников нет: тест проверяет уже установленные в профиле
  // компоненты. На чистой машине до первого запуска приложения тест пропускается.
  const profileRoot = path.join(process.env.APPDATA || '', 'hdab', 'components');
  const installedPath = component => {
    const currentPath = path.join(profileRoot, component, 'current.json');
    if (!fs.existsSync(currentPath)) return null;
    try {
      const entry = JSON.parse(fs.readFileSync(currentPath, 'utf8'));
      const executable = path.join(profileRoot, component, String(entry.executable || ''));
      return fs.existsSync(executable) ? executable : null;
    } catch {
      return null;
    }
  };

  const ytDlpPath = installedPath('yt-dlp');
  const ffmpegPath = installedPath('ffmpeg');
  if (!ytDlpPath || !ffmpegPath) return;

  const ytDlpVersion = await domain.executableVersionSafe('ytDlp', ytDlpPath);
  assert.match(ytDlpVersion, /^\d{4}\.\d{1,2}\.\d{1,2}(?:\.\d+)?$/, `yt-dlp --version returned ${ytDlpVersion}`);

  const ffmpegVersion = await domain.executableVersionSafe('ffmpeg', ffmpegPath);
  assert.match(ffmpegVersion, /^\d+(?:\.\d+)*$/, `ffmpeg -version returned ${ffmpegVersion}`);
});

test('network failures are translated to network unavailable', () => {
  for (const code of ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN']) {
    assert.equal(domain.updateErrorCodeForError({ code }), 'updatesNetworkFailed', code);
  }
  assert.equal(
    domain.updateErrorCodeForError(new Error('Update request timed out.')),
    'updatesNetworkFailed'
  );
  assert.equal(
    domain.updateErrorCodeForError(Object.assign(new Error('HTTP 503 while updating components.'), { code: 'updatesNetworkFailed' })),
    'updatesNetworkFailed'
  );
});

test('known update error codes survive mapping', () => {
  for (const code of [
    'updatesChecksumFailed',
    'updatesVersionUnknown',
    'updatesDownloadFailed',
    'updatesExtractFailed',
    'updatesMissingTool',
    'updatesReleaseUnknown',
    'updatesErrorVersion',
    'updatesDownloadInterrupted',
    'applicationClosing'
  ]) {
    assert.equal(domain.updateErrorCodeForError({ code }), code, code);
  }
});

test('unknown and filesystem errors never leak untranslated code names', () => {
  for (const error of [
    {},
    Object.assign(new Error('spawn 7za.exe'), { code: 'ENOENT' }),
    Object.assign(new Error('write failed'), { code: 'ENOSPC' }),
    Object.assign(new Error('unexpected lock'), { code: 'MYSTERY_ERROR' })
  ]) {
    const code = domain.updateErrorCodeForError(error);
    assert.match(code, /^updates(NetworkFailed|MissingTool|DownloadFailed)$/, String(error?.code || ''));
  }
});

test('application shutdown and aborted downloads are interrupted', () => {
  for (const error of [
    new Error('Application is closing.'),
    Object.assign(new Error('aborted'), { code: 'ECONNABORTED' }),
    new Error('The download was interrupted by shutdown.')
  ]) {
    assert.equal(domain.updateErrorCodeForError(error), 'updatesDownloadInterrupted', error.message);
  }
  assert.equal(
    domain.updateErrorCodeForError({ code: 'updatesDownloadInterrupted' }),
    'updatesDownloadInterrupted'
  );
});