# Hjvfy Discord Audio Bot

Hjvfy Discord Audio Bot — Windows desktop-приложение для воспроизведения локальных аудиофайлов и звука встроенного браузера с передачей общего микса в голосовой канал Discord.

## Возможности

- Интерфейс Onyx Red с переключением Русский / English. Выбор языка сохраняется в локальной SQLite-базе.
- Разделы «Библиотека», «Браузер», «Подключение Discord»; в настройках есть карточка «Обновления компонентов».
- Дополнительные вкладки встроенного браузера: кнопка «Новая вкладка» в боковом меню создаёт вкладку под пунктом «Браузер», вкладки переключаются кликом, перетаскиваются для смены порядка и закрываются крестиком (основную вкладку «Браузер» закрыть нельзя). Число вкладок не ограничено: когда они перестают вмещаться по высоте, список прокручивается, а окно не растягивается. Фоновые вкладки остаются загруженными, поэтому звук в них продолжает играть. У вкладки, на которой играет звук, показывается значок динамика.
- Библиотека сохраняется между запусками; треки можно импортировать кнопкой или перетаскиванием, менять порядок перетаскиванием по списку, а также удалять из списка. Порядок хранится в базе и переживает перезапуск.
- Удаление записи не удаляет исходный пользовательский аудио- или видеофайл. Удаляется только временный FLAC, созданный Hjvfy Discord Audio Bot.
- Поддерживаемые форматы: MP3, WAV, FLAC, OGG, M4A, AAC, MP4 и WebM.
- Для MP4/WebM FFmpeg извлекает первую аудиодорожку в FLAC stereo 48 кГц. Видео, субтитры и data streams не импортируются.
- Постоянный захват звука всех вкладок встроенного браузера через отдельный скрытый capture renderer; звук вкладок смешивается в общий микс вместе с локальным плеером. Отдельного выключателя браузерного захвата нет.
- Общий регулятор `VOL` для локального плеера и браузерной составляющей Discord-микса.
- Одновременное микширование локального источника и браузера.
- PCM stereo 48 кГц, кадры 20 мс, локальный WebSocket и Opus encoder.
- Ограниченные очереди realtime PCM: до 8 неподтверждённых кадров AudioWorklet и до 8 кадров в очереди отправки WebSocket. При перегрузке новые кадры отбрасываются; после `opusEncoder.write() === false` главный процесс пропускает последующие кадры до `drain`. Часы захвата продолжают работать.
- Автоматический перезапуск скрытого capture renderer и восстановление источников после его сбоя.
- Ограниченные повторные попытки восстановления Opus-конвейера; потеря голосового соединения терминальна — автопереподключения нет.
- Discord-профиль сохраняется в SQLite: токен и тег бота. Токен пишется сразу после успешной загрузки списка серверов — не дожидаясь голосового подключения. ID сервера и канала в базу не попадают и не восстанавливаются в поля при запуске — прямой ввод ID оставлен как аварийный путь.
- Скачивание видео по ссылке через yt-dlp: строка в верхней панели, кнопка «Скачать видео», результат — mp4 лучшего доступного качества в папке Загрузки (склейка идёт тем же FFmpeg из профиля). Ход загрузки виден в строке статуса. Если приложение закрывается во время загрузки, процесс yt-dlp и его дочерний FFmpeg останавливаются, а недокачанный файл удаляется — в фоне ничего не остаётся.
- yt-dlp и FFmpeg хранятся в профиле пользователя (`%APPDATA%/hdab/components`). Автопроверка выполняется только при каждом запуске: сначала yt-dlp, затем FFmpeg. Повторных проверок по расписанию нет; кнопка «Проверить обновления» запускает проверку вручную. Встроенные копии остаются резервным вариантом, если сеть или обновление недоступны.

## Требования

- Windows 10/11 x64.
- Node.js и npm для запуска из исходников.
- Доступ к GitHub и `www.gyan.dev` при первом запуске: приложение скачивает yt-dlp и FFmpeg в профиль пользователя.
- Для обновления yt-dlp и FFmpeg из настроек нужен доступ к `github.com` (yt-dlp) и `www.gyan.dev` (FFmpeg).
- Сеть для установки зависимостей, авторизации Discord и загрузки сайтов во встроенном браузере.

## Установка и запуск из исходников

Сейчас способ запуска — скачать архив проекта с GitHub и запустить его через npm.

1. Открой https://github.com/neymirai/hdab.
2. Нажми `Code` → `Download ZIP`.
3. Распакуй архив в папку, доступную для записи, например `C:\Users\<you>\Desktop\hdab`.
4. Открой PowerShell в корне проекта.
5. Установи зависимости и создай `package-lock.json`:

   ```powershell
   npm install
   ```

   Во время `postinstall` автоматически загружается официальный Windows x64 N-API v3 бинарник `@discordjs/opus@0.11.0` из неизменяемого GitHub-релиза, проверяется его SHA-256 и он размещается в Electron runtime-каталоге. Скрипт не вызывает `node-pre-gyp` для определения версии хостового Node.js, поэтому не зависит от того, знает ли старый ABI-resolver точную версию Node 26.13.1. Если нужно повторить шаг вручную, выполни `npm run rebuild:opus`. Для загрузки необходим доступ к `github.com`.

6. Проверь синтаксис всех файлов проекта (`src/` и `scripts/`, включая домены и тесты):

   ```powershell
   npm run check
   ```

7. Запусти:

   ```powershell
   npm start
   ```

После переключения языка приложение запоминает выбор для следующих запусков. Переключатель `RU / EN` расположен в верхней панели.

## Подключение Discord

В настройках выбери способ подключения: «Автоматически» или «Вручную». Поле токена общее для обоих режимов; пустое поле использует ранее сохранённый токен.

В автоматическом режиме нажми «Загрузить серверы, выбери сервер и голосовой канал. Список содержит только доступные для подключения каналы; кнопка подключения использует выбранные пункты. После успешной загрузки серверов токен сохраняется в базе — повторно вводить его не нужно. В ручном режиме введи ID сервера и канала — этот режим оставлен как аварийный, подключение работает, но ID в базу не сохраняются (после перезапуска поля будут пустыми). Режим подключения запоминается между запусками; сохранённый токен позволяет подключиться без повторного ввода.

## Хранение данных

### Где хранятся данные

Одно расположение для всех режимов — профиль пользователя, там же, где кеш вкладок:

```text
%APPDATA%/hdab/hdab.sqlite
%APPDATA%/hdab/hdab.sqlite.bak
%APPDATA%/hdab/library/extracted/*.flac
%APPDATA%/hdab/components/yt-dlp/<версия>@<checksum>/yt-dlp.exe
%APPDATA%/hdab/components/yt-dlp/current.json
%APPDATA%/hdab/components/yt-dlp/previous.json
%APPDATA%/hdab/components/ffmpeg/<версия>@<checksum>/ffmpeg.exe
%APPDATA%/hdab/components/ffmpeg/current.json
%APPDATA%/hdab/components/ffmpeg/previous.json
```

Обновление компонентов скачивает новую версию во временную папку внутри `components`, проверяет SHA-512/SHA-256 и версию бинарника и только после этого активирует её через `current.json`. Для yt-dlp проверяется сам `yt-dlp.exe`; для FFmpeg файл `.sha256` относится к скачанному архиву `.7z`, а распакованный `ffmpeg.exe` дополнительно проверяется запуском. Поле `checksumKind` в `current.json` показывает, к чему относится сохранённая контрольная сумма: `executable` или `archive`. Если приложение закрыть во время загрузки, новая версия не активируется, а частичный архив удаляется при следующем запуске; уже установленный компонент продолжает работать. При первом запуске без установленного компонента нужная функция начнёт работать после успешной докачки. Предыдущая версия сохраняется для отката, старые версии удаляются. Встроенных копий нет: приложение всегда использует yt-dlp и FFmpeg из `%APPDATA%/hdab/components`. Если сеть или обновление недоступны, соответствующая функция будет сообщать об ошибке до успешной загрузки. Чтобы переустановить компоненты, закрой приложение и удали `%APPDATA%/hdab/components`. Папка `data/` в корне проекта по-прежнему не используется.

Любой запуск из скачанного архива использует одну и ту же папку профиля, поэтому удаление или замена каталога приложения не задевает базу с токеном и библиотеку. Папка `data/` в корне проекта больше не используется как постоянное хранилище (только как источник миграции при первом запуске).

При первом запуске после перехода на новое расположение приложение само находит старые базы (`<проект>/data` в разработке, `%APPDATA%/HDAB` — устаревшее написание с другим регистром — и `%APPDATA%/SoundBridge/soundbridge.sqlite`) и копирует записи в новую; извлечённые FLAC переносятся туда же. Старый источник не удаляется — после миграции папку `data/` можно удалить вручную.

### Защита токена и резервные копии

Токен хранится только в зашифрованном виде через `safeStorage` Electron. На Windows используется DPAPI, поэтому токен расшифровывается в том же Windows-профиле на том же компьютере. Простого копирования SQLite на другой компьютер/учётную запись недостаточно для переноса токена. ID сервера и голосового канала в базу не сохраняются вовсе. DPAPI защищает данные на диске от других Windows-учётных записей, но не является защитой от вредоносной программы, уже запущенной от имени того же пользователя, или от доступа к разблокированной пользовательской сессии.

Перед обновлением закрой Hjvfy Discord Audio Bot и скопируй `%APPDATA%/hdab` в надёжное место. Файл `.bak` помогает при повреждении SQLite, но не заменяет отдельную резервную копию.

## Импорт и ограничения

- За одну операцию можно выбрать до 100 файлов.
- Каждый входной файл должен быть от 1 байта до 2 ГБ.
- Обработка одного MP4/WebM ограничена 10 минутами.
- Извлечённый FLAC ограничен 1 ГБ.
- Для MP4/WebM выбирается первая аудиодорожка. Если её нет, файл пропускается с сообщением.
- Если исходный локальный аудиофайл перемещён или удалён, соответствующая запись остаётся в библиотеке как недоступная; её можно удалить из списка.
- Удаление записи не удаляет исходные файлы пользователя. Оно удаляет только FLAC, созданный Hjvfy Discord Audio Bot и находящийся в собственной папке приложения.

## Безопасность встроенного браузера

- Удалённая страница не получает Node.js integration или preload Hjvfy Discord Audio Bot.
- Для webview принудительно включены context isolation, sandbox и webSecurity.
- Разрешены только HTTP/HTTPS URL; popup-окна блокируются.
- Запросы разрешений удалёнными сайтами (камера, микрофон, уведомления, геолокация и прочие) отклоняются.
- Для tab-audio Electron 45 может атрибутировать `display-capture` захватываемому WebContents: разрешение выдаётся только явно зарегистрированному Hjvfy Discord Audio Bot источнику (локальный плеер или открытая вкладка встроенного WebView), только для аудио и без видеопотока. Произвольные вкладки, захват экрана/видео, камера и микрофон остаются запрещены.

## Сторонние компоненты и лицензии

Приложение использует Electron, Discord.js, `@discordjs/voice`, `@discordjs/opus`, `prism-media`, `sql.js`, `ws`, `yt-dlp`, `FFmpeg` и вспомогательный `7za.exe` из `7zip-bin`. Условия и дополнительные сведения см. в `docs/THIRD-PARTY-NOTICES.md`.

## Версия и релизы

Версия приложения живёт только в `package.json` («version»): интерфейс показывает её через `app.getVersion()` (канал `app:info`, сайдбар внизу слева), а `electron-builder` подставляет ту же версию в имя и метаданные установщика. Никаких вычислений от источника сборки, git или даты нет — версия меняется явно, когда решит владелец проекта.

Чтобы выпустить релиз:

1. Подними `version` в `package.json` (например `1.1.0`) и закоммить это отдельным изменением.
2. Прогони `npm test` и `npm run dist` — установщик получит новую версию в имя файла и свойства.
3. Создай релиз на GitHub и прикрепи установщик из `dist/`.

Текущая версия в сайдбаре и в карточке «Обновления компонентов» — одна и та же, из `package.json`.

## Структура

```text
Hjvfy Discord Audio Bot/
├── .gitignore
├── package.json
├── package-lock.json
├── README.md
├── src/
│   ├── audio/
│   ├── constants.js
│   ├── domains/
│   ├── index.html
│   ├── i18n.js
│   ├── main.js
│   ├── preload.js
│   ├── renderer.js
│   └── style.css
├── scripts/
│   ├── check-syntax.cjs
│   ├── prepare-opus-electron.js
│   ├── run-tests.cjs
│   └── tests/
└── docs/
    └── THIRD-PARTY-NOTICES.md
```
## Audio pipeline baseline

- PCM source and output: 48 kHz stereo.
- Opus frame: 960 samples per channel, equivalent to 20 ms.
- Capture: `AudioContext` with `latencyHint: 'playback'` and an `AudioWorklet` ring buffer
  (`src/audio/pcm-stream.worklet.js`), ported from Kenku FM.
- Transport: same ring buffer is posted as one 3840-byte stereo s16le frame per 20 ms to the main process.
- Encoder: native `@discordjs/opus@0.11.0` through `prism-media`.
- Playback: the encoder stream is handed straight to `createAudioResource(..., { inputType: Opus })`.
- No startup prebuffer, no resampling, no clock-drift correction, no WebSocket backpressure pausing.

The worklet never resamples. During active capture its clock continues to complete one
20 ms ring cycle (`960 × 2` Int16 values), even under congestion. It posts at most eight
unacknowledged frames; additional cycles are dropped until the renderer acknowledges
`frame-consumed`. The renderer acknowledges every received frame, including dropped frames,
and sends only when `WebSocket.bufferedAmount + frame.byteLength <= 30720` (eight frames).
These are separate queue bounds, not a total end-to-end latency guarantee.

The main process writes live frames directly into the Opus encoder. A `write()` returning
`false` has already accepted that frame; subsequent frames are dropped until that encoder's
`drain`. A replacement encoder can accept frames immediately, and an old encoder's `drain`
cannot unblock a congested replacement. Dropped frames are never replayed. Overload therefore
can create audible gaps; 50 delivered frames per second is the normal cadence, not a guarantee
during congestion. No `capture:set-flow-paused` IPC is used. Idle suspend/resume is a separate
policy and can suspend the AudioContext when nothing is playing.
## Native Opus encoder

Hjvfy Discord Audio Bot requires `@discordjs/opus@0.11.0` as its only supported Opus backend. The native package is a required dependency, not an optional optimization. At runtime the app verifies that `prism-media` selected `@discordjs/opus`; any other backend is rejected. If the native module is missing or fails to load, Discord audio setup reports an installation error rather than switching to another Opus implementation.

After updating from an older build, run `npm install` and `npm prune`, then check `npm ls @discordjs/opus opusscript`. `@discordjs/opus@0.11.0` should be installed and `opusscript` should not appear in the dependency tree.


## Discord playback buffering

Playback starts immediately with `createAudioResource` on the encoder stream; there is no
startup prebuffer and no recovery prebuffer. Kenku FM relies on the same behaviour: the
`AudioPlayer` reads one packet every 20 ms and `maxMissedFrames` is 3000 (about 60 s), so a
short main-process or network stall does not reset the stream to silence. PCM stays 48 kHz
stereo and every Opus frame stays 960 samples (20 ms).
## Native Opus and Electron rebuild

`@discordjs/opus` is a native addon. The `postinstall` script downloads the official Node-API v3 Windows x64 release asset for `@discordjs/opus@0.11.0`, verifies its published SHA-256, and stages it into the Electron runtime-specific directory. It does not ask the older node-pre-gyp ABI resolver to interpret the host Node version. Node-API v3 is ABI-stable and is supported by later Node runtimes. If the native encoder still cannot load, run:

```powershell
npm run rebuild:opus
npm start
```

The application reports the underlying native-module error in the main-process log. This is intentionally not replaced by a JavaScript Opus fallback.
