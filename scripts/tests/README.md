# Local tests

Run all regression suites from the project root:

```powershell
npm test
npm run check
```

The runner discovers `test-*.cjs` and runs each suite in a separate Node process.
`npm test` first runs `npm run check` (`scripts/check-syntax.cjs` parses every
`.js`/`.cjs` file under `src/` and `scripts/`), so a broken file fails before the
suites start. The runner also compares the discovered set with `EXPECTED_SUITES`
inside `scripts/run-tests.cjs`, so a renamed, deleted or undocumented suite fails
the run instead of drifting out of this document.

There are **32 suites**. Each is self-contained: real `src/` code is loaded into a
`vm` sandbox with fake Electron / Discord / WebAudio stubs, so no application
data, network or display is required. The yt-dlp suite needs the downloaded
components installed in `%APPDATA%/hdab/components` but performs no download.

Several suites do not `require` the sources: they slice real functions out of
`src/main.js` or `src/domains/*.js` by marker pairs and compile the slices in a
`vm` sandbox. A renamed or moved declaration therefore fails a boundary
assertion instead of silently testing an empty slice. The suites that read
`src/domains/discord-client.js` (session state, tokens, operation queue,
discovery) and `src/domains/discord-voice.js` (voice state, monitoring, Opus
pipeline) take those declarations from the slice itself and stub only the
accessors that `main.js` uses to reach the domain.

---

## Run an individual suite

Any suite can be run alone from the project root:

```powershell
node .\scripts\tests\<suite-name>.cjs
```

---

## Browser tabs

```powershell
node .\scripts\tests\test-browser-tabs.cjs
```

The mixer's core, previously untested: tab creation (webview, nav item,
listeners, default label), `dom-ready` starting the capture exactly once with
the slider volume, the retry timer after a failed capture, the speaker
indicator on the tab that is actually playing, title and position labels,
activation that keeps background pages loaded, closing that stops the capture
and activates the left neighbour, drag reorder keeping model and DOM in one
order, the guard against a click synthesised right after a drag, the insertion
mark surviving a `dragleave` towards a child button, and the capture
source-ended/restored statuses. The tab functions are sliced out of
`src/renderer.js` and run against a fake DOM and a fake `window.hdab` bridge;
i18n is the real one. Writing it found two real defects: the click handler read
the deprecated global `event` instead of its parameter, and closing a tab left
the numbering of the remaining tabs behind.

## Contracts

```powershell
node .\scripts\tests\test-contracts.cjs
```

Cross-checks every interface seam that a refactor can silently break. It loads the
real `src/preload.js` with a stubbed Electron, invokes each exposed API to record
its IPC channels, and then verifies:

- every `ipcRenderer.invoke`/`send` has a matching `ipcMain.handle`/`on`, and every
  `ipcRenderer.on` subscription has a real emitter in the main process (capture
  bridge channels included);
- every `window.hdab.*` call in the renderer is exposed by the preload, and there is
  no dead API left in the bridge;
- every `getElementById` in the renderer (including the dynamic `*-panel` and
  `connection-mode-*` ids) exists in `index.html`;
- every CSS `var(--…)` used is declared, and every markup class has a rule;
- the ru and en i18n tables define exactly the same key set, with no duplicates
  inside a table, equal placeholder sets, and every key used by the renderer, the
  markup or a main-process error code is present in **both** languages.

## yt-dlp download

```powershell
node .\scripts\tests\test-ytdlp.cjs
```

Progress-line parsing of yt-dlp output (percent, size, ETA, destination, merger
with both relative and absolute paths), rejection of non-http links before
spawning, and a clear error when the profile component is not installed yet.
The suite also loads the domain with a fake `spawn` to cover shutdown: closing
during a download kills the process tree and deletes the partial files, a
download that already finished keeps its files, and a file outside the Downloads
directory is never deleted.

## Component updates

```powershell
node .\scripts\tests\test-component-updates.cjs
node .\scripts\tests\test-updates-ui.cjs
```

Pure rules of the component updater: numeric version comparison for yt-dlp and
FFmpeg, parsing of the GitHub release tag, `SHA2-512SUMS`, the FFmpeg checksum
file, executable version output, error-code classification for the UI, and the
safety of component-relative paths. No network, Electron or component binaries
are required. The interface suite slices the update status renderer and the
check button handler out of `src/renderer.js`: the button's `disabled` state
belongs to `renderUpdates()`, so a snapshot that comes back with a download in
progress keeps it locked, while a failed check leaves it available for a retry.

## Component storage

```powershell
node .\scripts\tests\test-component-storage.cjs
```

Loads `src/domains/component-updates.js` with a mocked Electron `app` and a
temporary profile directory. It verifies that the profile component is used,
that a missing component reports a clear profile-path error instead of using a
built-in copy, and that a `current.json` path traversal is ignored.

## Application dialog

```powershell
node .\scripts\tests\test-app-dialog.cjs
```

The modal dialog's focus behaviour, sliced out of `src/renderer.js`: an alert
hides Cancel and focuses OK, a confirm focuses the safe button first, Tab and
Shift+Tab cannot leave the dialog (the fix — the native `<dialog>` does not
trap focus, so focus used to reach the page behind the modal), Escape closes
as a cancellation, focus returns to the element that opened the dialog, and
dialogs queue instead of stealing each other. Only the boundaries intercept
Tab; an intermediate Tab belongs to the browser. The input dialog (a playlist
name) shows its field, focuses it, resolves the trimmed value, offers a visible
Cancel (Escape and the backdrop are shortcuts, not the only way out), keeps
itself open on an empty name, accepts Enter in the field, and joins the focus
cycle.

## Track drag and drop

```powershell
node .\scripts\tests\test-track-drag.cjs
```

The DOM handlers of the library list, the last untested interaction in the
interface (the reorder model itself is covered by the settings schema suite):
a file drag never starts a row reorder, `dragover` marks `drop-before`/
`drop-after` by the cursor half and only on the target row, the dragged row
itself receives no mark, a `dragleave` towards the remove button keeps the
mark, `drop` reorders from the dragged index, a drop onto the dragged row is
a no-op, and `dragend` clears the row, the marks and the stale index.

## Application wiring

```powershell
node .\scripts\tests\test-app-wiring.cjs
```

Loads the **real** `src/main.js` with a mocked Electron and invokes the actual
`discord:connect` and `discord:discover` handlers end-to-end. Marker-sliced
suites and static contracts cannot see a broken wire between modules — a
missing `require` in the voice domain crashed `discord:connect` with a
`ReferenceError` while all 20 other suites stayed green. The Discord client is
stubbed to reject the token immediately, so the check needs no network.

The same harness then drives the remaining handlers as behaviour, not just
registration: every invoke handler refusing a foreign sender, the playlists
reading back empty and every playlist-addressed channel refusing a missing
playlist, playlists round-tripping as standalone libraries through the
database, `discord:settings:load` reporting no profile without ever exposing
the token, the file picker importing into the addressed playlist and a dropped
import validating each path while keeping a missing playlist honest, a picker or
dropped import requested after shutdown being refused before touching the disk,
browser capture reporting recovery for an unknown tab and accepting a known
one, `ytdlp:download` reporting the missing profile component, update state
and check answering without the network, and `local-audio:playing` delegating
to the audio domain only from the application window. The audio-capture mock
also taught the harness a real lesson: a fake `createCaptureManager` must
install itself through `setCaptureManager`, because the real
`startBrowserAudioCapture` reaches the manager through the module singleton,
not through the return value.

## Domain contracts

```powershell
node .\scripts\tests\test-domain-imports.cjs
```

Guards the module split itself: every `src/domains/*.js` must import every
external symbol it uses (a missing `require` is the failure that repeatedly broke
launch), must export its API, must not reach into state owned by another file,
and every name destructured from a local module must actually exist there — an
import of a non-existent constant silently yields `undefined`, which is how
`setTimeout(..., undefined)` once killed server discovery. The reverse rule
closes the last hole: a name exported by a sibling module must be imported
where it is called bare — that is how `disposeDiscordSession` crashed
`discord:connect` by calling `setDiscordClient` without a `require`. The same
name checks run against the hand-written wiring in `src/main.js`. The suite
discovers the domains on disk, so a new module is checked without registration.

## Discord discovery

```powershell
node .\scripts\tests\test-discord-discovery.cjs
```

Voice-only filtering, Stage exclusion, permission and full-channel reasons (a full
channel stays available when the bot has the `MoveMembers` permission), the
`permissionsUnknown` mark when the role cache could not be read, temporary-client
cleanup, reuse of an active client only for the same token, and that discovery never
saves the profile. The suite slices the real domain out of
`src/domains/discord-client.js`.

## Discord lifecycle

```powershell
node .\scripts\tests\test-discord-lifecycle.cjs
```

Manual vs automatic connection modes, saving the profile only after the voice
connection reaches `Ready` (the token and bot tag are persisted; server and
channel IDs deliberately are not), save-failure tolerance, cancellation of a
superseded attempt, shutdown ordering, a kick/move stopping the connection with
the unified message, and a kick landing during the initial join.

## Voice connection monitoring

```powershell
node .\scripts\tests\test-voice-monitoring.cjs
```

Initial negotiation (`connecting`, `signalling`, `disconnected`, gateway errors)
publishes no recovery; post-`Ready` recovery actually rejoins; a voice socket error
(`ECONNRESET`) **recreates** the connection instead of reusing the dead one; external
voice changes suppress recovery; exhaustion latches a terminal state. The suite
slices the voice state and its helpers out of `src/domains/discord-voice.js`.

## Connection picker

```powershell
node .\scripts\tests\test-discord-picker.cjs
```

Available channels only, independent automatic/manual IDs, mode reset when the
settings section opens, a saved profile not forcing manual mode, message-clearing on
a successful connection, and errors keeping the message line.

## Translation rules

```powershell
node .\scripts\tests\test-i18n-rules.cjs
```

Main-process messages reach the interface as raw Russian text, so every exact phrase
and regex head must still exist in the source and map to a key defined in both
languages. The suite fails when a message is reworded and silently loses its
translation.

## Settings schema

```powershell
node .\scripts\tests\test-settings-schema.cjs
```

Creates a v3 `hdab.sqlite`, runs the real `initializeSettingsDatabase()` and checks
the migration to v4 (display-name columns) and v5 (explicit library order),
survival of the old row, name round-trips through `saveDiscordProfile()` /
`loadDiscordProfile()`, and that the v6 migration creates the playlist tables on
an existing profile. The playlist behaviour itself is covered by the Playlists
suite.

## Playlists

```powershell
node .\scripts\tests\test-playlists.cjs
node .\scripts\tests\test-playlists-ui.cjs
```

Playlists are standalone libraries: a track belongs to exactly one playlist and
the old shared "All tracks" pool is gone, so the domain suite runs the real
settings domain against a temporary database — names are normalised, an import
lands in the addressed playlist, the duplicate check is scoped to that playlist
(the same file may live in another one), reorder writes the playlist order and
rejects a partial or foreign list, removing a track of another playlist removes
nothing, deleting a playlist takes its tracks with it, and persistence is
checked by reopening the module. The interface suite slices the playlist block
out of `src/renderer.js` against a fake DOM and a fake bridge: the empty state
inviting a playlist instead of a track list, one chip per playlist with its
count, the selected playlist naming the panel and enabling the import, the
playing track following itself across libraries, restoring reopening the same
playlist (or the first one on startup) and re-finding the playing track by id
when the stored order changed, a removal raced another removal or a newer
selection, one import at a time with the button staying
disabled while it runs, creation that names and
selects, rename pre-filling the current name, deletion asking with the track
count and stopping the playback of a deleted library, and a cancelled or failed
action changing nothing. It also pins the chip's inner button class — without it
Chromium paints the native button background behind the playlist name, which is
exactly the white rectangle the owner reported.

## Track reorder

```powershell
node .\scripts\tests\test-track-reorder.cjs
```

Drag-and-drop reordering inside a playlist. The classic regression is the
insertion index: the target position must be resolved after the dragged row is
removed, so every marker placement (above/below the line, list edges) writes the
order that the interface shows. The playing row follows its track (dragging a
different row never steals the selection), no-op drags write nothing, a failed
write restores the view from the database, and the database receives the
visible order addressed to the playlist.

## Saved token storage

```powershell
node .\scripts\tests\test-token-storage.cjs
```

The safeStorage key from the previous `soundbridge-mvp` profile is adopted only when
the new profile has none, an existing key is never overwritten, and a decrypt failure
produces the "paste the token again" instruction instead of raw OpenSSL text.

## Main lifecycle and window

```powershell
node .\scripts\tests\test-main-lifecycle.cjs
```

Window creation, local-playback reset on navigation, reload behaviour and shutdown
ordering (settings mutation queue, capture sources and voice session teardown).

## Main-process events

```powershell
node .\scripts\tests\test-ipc-events.cjs
```

The contract suite only proves that a channel has a sender and a listener, not
what crosses it. This suite runs each emitter for real and pins the payload:
`files:import-progress` reporting every accepted file, `ytdlp:progress`
carrying each phase (`started`, `progress` with percent/size/speed/ETA,
`merging` with the file only, `finished`, `error` with yt-dlp output),
`updates:status` publishing the app identity and both component states on
start, and `discord:status` publishing the full session state with patch merge
and reset semantics. `audio-capture:source-restored` is pinned in the capture
manager suite. Domains load with a recording window and a mocked Electron, so
no application data or network is involved.

## Library file drop

```powershell
node .\scripts\tests\test-library-drag.cjs
```

The "release files to add them" overlay must never stick. The old depth counter
leaked whenever `dragend` did not reach our handler — dropping a file outside
the application window ends the drag on the source outside our document — so
the overlay stayed until the next `dragenter`. Leaving is now decided by
`relatedTarget`: a child keeps the overlay, anything outside (including a
`null` target when the cursor leaves the document) clears it. The suite also
covers non-file drags staying invisible, the drop importing exactly the
dropped files, an empty drop importing nothing, and the global `dragend`
reset. The same file gained a check that a keyboard `Enter` on a browser tab
activates it: the old `detail === 0` guard filtered synthetic post-drag clicks
and keyboard activation alike.

## FFmpeg lifecycle

```powershell
node .\scripts\tests\test-ffmpeg-lifecycle.cjs
```

Runtime timeout, kill-grace timer, output-size limit and cleanup on every failure
path of `extractAudioFromVideo()`.

## Capture idle (capture preload)

```powershell
node .\scripts\tests\test-capture-idle.cjs
```

Loads `src/audio/capture-preload.js` with fake Electron/WebAudio stubs and checks
that `capture:suspend` suspends the AudioContext, `capture:resume` resumes it, and
adding a source revives a suspended context.

## Capture manager

```powershell
node .\scripts\tests\test-capture-manager.cjs
```

The main-process half of the mixer, loaded fresh per test with a mocked
Electron (`BrowserWindow`, `ipcMain`, `webContents`), a fake WebSocket server
and controlled timers. It covers the source state machine — `addSource`
clamping the gain, one request per source, promotion on `capture:source-started`,
refusal of a stale `requestId` (the renderer is told to remove it), the
ten-second timeout, `stopSource` cancelling versus keeping the source desired,
gain pushed only to live sources — plus binary frames reaching the sink,
`capture:source-ended` notifying the interface, the window crashing and being
restarted with its desired sources restored, `capture:*` IPC from a foreign
sender being ignored, `destroy()` rejecting pending work, `waitUntilReady`
timing out with the `capture.html` hint, and the browser reconnect backoff
after a source error. `startBrowserAudioCapture` must also refuse a missing or
destroyed manager and a closing application before it registers the tab, or a
failed start would leave event handlers and a binding without a source. Writing
it exposed a real defect: `addSource` did not
re-check `destroyed` after awaiting readiness, so closing during a pending
start raised `TypeError: Cannot read properties of null (reading 'webContents')`
instead of a clean rejection — the test now drives exactly that race.

## Capture backpressure

```powershell
node .\scripts\tests\test-capture-backpressure.cjs
```

Eight-frame bound in the capture worklet, acknowledgement of dropped frames,
encoder replacement and drain isolation.

## Idle activity

```powershell
node .\scripts\tests\test-idle-activity.cjs
```

Fake Electron and a controllable clock: a quiet stretch keeps capture running, a
real pause suspends after the idle window, resuming restores sources, and
`releaseLiveSources()` keeps them desired.

## Opus prebuild installer

```powershell
node .\scripts\tests\test-opus-prebuild.cjs
```

The installer is the only guard of the native Opus supply chain, and it had no
test. The functions are sliced out of `scripts/prepare-opus-electron.js` and
run with a fake `https` and a fake `tar`, no network: a payload whose SHA-256
matches is accepted and lands on disk, a wrong hash is rejected and the partial
file deleted, a redirect to plain HTTP is refused, a redirect chain longer than
six and a non-200 answer are reported, and a redirect within HTTPS is followed.
`main()` is driven end-to-end as well: it refuses a non-Windows host, an
unexpected `@discordjs/opus` version and a package without the N-API v3
declaration; a valid marker short-circuits the run without any download; and a
stale marker re-downloads, verifies and stages the binary with a fresh marker.
The published `ASSET_SHA256` itself is never forged — the download tests patch
the constant to the hash of the test payload, and the real constant is used by
the marker test.

## Opus pipeline recovery

```powershell
node .\scripts\tests\test-opus-recovery.cjs
```

Slices `createOpusPipeline()` and `scheduleOpusPipelineRecovery()` out of
`src/domains/discord-voice.js` with a throwing/succeeding fake encoder. The
budget `MAX_OPUS_RECOVERY_ATTEMPTS` bounds **consecutive** failures: three
failed recoveries end in a terminal `opusError`, a confirmed recovery resets
the counter so a long healthy session is not punished, an unconfirmed one
(voice not `Ready`) keeps it spent, and a fresh pipeline arms no timer. The
old 30-second stability timer reset the counter behind the session's back,
so recovery cycled forever and the suite pins that it is gone.

## PCM backpressure

```powershell
node .\scripts\tests\test-pcm-backpressure.cjs
```

Bounded writes to the Opus encoder, drain handling, replacement and isolation of a
stale drain callback.

## PCM worklet contract

```powershell
node .\scripts\tests\test-pcm-worklet.cjs
```

Feeds 5 seconds of stereo audio in 128-sample render quanta to the real
`src/audio/pcm-stream.worklet.js` and checks exactly 250 frames of 20 ms
(960 samples per channel, interleaved L/R) with every sample unchanged.