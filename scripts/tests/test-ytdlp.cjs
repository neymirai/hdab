// Проверка домена загрузки видео: разбор строк прогресса yt-dlp и
// формирование команды. Встроенного yt-dlp больше нет — сеть и бинарник
// не нужны, проверяем только чистые функции и понятную ошибку отсутствия.
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');

// Домен требует electron: подменяем загрузчик, как это делают другие наборы.
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: false,
        getAppPath: () => root,
        getPath: name => (name === 'downloads' ? 'C:/Users/test/Downloads' : '')
      }
    };
  }
  return originalLoad.call(this, request, ...rest);
};

const domain = require(path.join(root, 'src', 'domains', 'media-download.js'));
Module._load = originalLoad;

const { parseProgressLine } = domain;

test('progress lines percent, size, speed and ETA', () => {
  const parsed = parseProgressLine('[download]  42.0% of ~125.36MiB at  8.10MiB/s ETA 00:15');
  assert.equal(parsed.percent, 42);
  assert.equal(parsed.size, '125.36MiB');
  assert.equal(parsed.speed, '8.10MiB/s');
  assert.equal(parsed.eta, '00:15');
});

test('progress without ETA still reports percent and keeps empty fields', () => {
  const parsed = parseProgressLine('[download] 100% of 12.00MiB in 00:05');
  assert.equal(parsed.percent, 100);
  assert.equal(parsed.size, '12.00MiB');
  // Отсутствующие поля — пустые строки: renderer различает их по truthiness.
  assert.equal(parsed.eta, '');
  assert.equal(parsed.speed, '');
});

test('destination and merger lines are recognized', () => {
  assert.deepEqual(
    parseProgressLine('[download] Destination: Video [abc123].mp4'),
    { destination: 'Video [abc123].mp4' }
  );
  assert.deepEqual(
    parseProgressLine('[Merger] Merging formats into "Video [abc123].mp4"'),
    { merging: 'Video [abc123].mp4' }
  );
  // yt-dlp может выдать в Merger полный путь — он и является итоговым файлом.
  assert.deepEqual(
    parseProgressLine('[Merger] Merging formats into "C:\\Users\\test\\Downloads\\Video [abc123].mp4"'),
    { merging: 'C:\\Users\\test\\Downloads\\Video [abc123].mp4' }
  );
});

test('unrelated lines are ignored', () => {
  for (const line of ['[youtube] Extracting URL', '[info] Writing video metadata', 'WARNING: something']) {
    assert.equal(parseProgressLine(line), null, line);
  }
});

test('downloadVideo requires yt-dlp installed in the user profile', async () => {
  await assert.rejects(
    domain.downloadVideo('https://example.com/video.mp4'),
    /Не найден yt-dlp/,
    'download must report the missing profile component instead of using a bundled binary'
  );
});

test('downloadVideo rejects a non-http link before spawning', async () => {
  await assert.rejects(
    domain.downloadVideo('ftp://example.com/video.mp4'),
    /http|https/
  );
});