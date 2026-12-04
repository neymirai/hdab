// Без preload (например, страница открыта в браузере) моста нет: заглушка, чтобы интерфейс открывался.
if (!window.hdab) {
  const subscribe = () => {};
  const respond = () => Promise.resolve({});
  window.hdab = new Proxy({}, {
    get: (_, key) => (/^(on|send)/.test(String(key)) ? subscribe : respond)
  });
}

const audio = document.getElementById('audio');
// Состояние локального плеера решает, держать ли захват звука в главном процессе.
function setLocalAudioPlaying(playing) {
  document.querySelector('.nav[data-tab="local"]').classList.toggle('is-playing', playing);
  window.hdab.setLocalAudioPlaying(playing);
}
audio.addEventListener('play', () => setLocalAudioPlaying(true));
audio.addEventListener('pause', () => setLocalAudioPlaying(false));
audio.addEventListener('ended', () => setLocalAudioPlaying(false));
audio.addEventListener('error', () => setLocalAudioPlaying(false));
const list = document.getElementById('track-list');
const playBtn = document.getElementById('play');
const browserUrlInput = document.getElementById('browser-url');
const browserBackButton = document.getElementById('browser-back');
const browserViewFrame = document.getElementById('browser-view-frame');
const browserEmptyState = document.getElementById('browser-empty');
const browserTabsList = document.getElementById('browser-tabs');
const newBrowserTabButton = document.getElementById('new-browser-tab');
const browserAudioStatus = document.getElementById('browser-audio-status');
const volumeControl = document.getElementById('volume');
const playerBar = document.querySelector('.player-bar');
const i18n = window.hdabI18n;

let tracks = [];
let current = -1;
let currentSubtitleKey = 'playerChoose';
let libraryReadyPromise = Promise.resolve();
let libraryDragDepth = 0;
// Плейлисты библиотеки: activePlaylistId === null означает вид «Все треки».
// Плейлист хранит упорядоченные id треков — файлы остаются в библиотеке.
let playlists = [];
let activePlaylistId = null;
const playlistsBar = document.getElementById('playlists-bar');
const libraryTitle = document.getElementById('library-title');
const createPlaylistButton = document.getElementById('create-playlist');
const renamePlaylistButton = document.getElementById('rename-playlist');
const deletePlaylistButton = document.getElementById('delete-playlist');

// Вкладки встроенного браузера. Изначально вкладок нет: все, включая первую,
// создаются кнопкой «Новая вкладка». Звук всех вкладок смешивается в Discord.
const DEFAULT_BROWSER_URL = 'https://www.youtube.com';
const browserTabs = [];
let activeBrowserTabId = null;
let nextBrowserTabId = 1;
// Состояние перетаскивания: id захваченной вкладки и признак того, что после
// drop не нужно открывать вкладку по клику.
let draggedTabId = null;
// Время последнего drop: клик, синтезированный после перетаскивания, не должен
// заново открывать вкладку. Отметка по времени надёжнее таймера, потому что
// порядок задач click и setTimeout(0) не гарантирован.
let lastTabDropAt = 0;
let activeSection = 'local';
let discordStatus = 'disconnected';
let savedDiscordTokenExists = false;
let discordUiOperation = 0;
let discordMessageState = { kind: 'raw', raw: '' };
let discoveredGuilds = [];
let discoveryPending = false;
let discoveryStatusState = { kind: 'empty' };

function t(key, args) {
  return i18n.t(key, args);
}

// Состояние автообновления yt-dlp/FFmpeg: приходит из main-процесса и
// рисуется в настройках. Вне приложения мост отдаёт заглушку.
let updatesState = { components: {} };

function updateSourceLabel(source) {
  if (source === 'updated') return t('updatesSourceUpdated');
  return t('updatesSourceMissing');
}

function renderUpdateRow(baseId, component) {
  const version = document.getElementById(`${baseId}-version`);
  const source = document.getElementById(`${baseId}-source`);
  if (!version || !source) return;
  version.textContent = component?.version || t('updatesVersionUnknown');
  source.textContent = updateSourceLabel(component?.source);
}

function renderUpdates() {
  if (!document.getElementById('updates-status')) return;
  const components = updatesState?.components || {};
  renderUpdateRow('updates-ytdlp', components.ytDlp);
  renderUpdateRow('updates-ffmpeg', components.ffmpeg);

  const states = Object.values(components).filter(Boolean);
  const checking = states.find(item => item.status === 'checking');
  const downloading = states.find(item => item.status === 'downloading');
  const failed = states.find(item => item.status === 'error');
  const busy = Boolean(checking || downloading);
  const progressWrapper = document.querySelector('.updates-progress');
  const progressBar = document.getElementById('updates-progress');
  const checkButton = document.getElementById('updates-check');

  if (progressWrapper && progressBar) {
    progressWrapper.hidden = !busy || !downloading;
    progressBar.style.width = `${downloading?.progress || 0}%`;
  }
  if (checkButton) checkButton.disabled = busy;

  const status = document.getElementById('updates-status');
  if (checking) status.textContent = t('updatesChecking');
  else if (downloading) {
    status.textContent = downloading.progress > 0
      ? t('updatesDownloading', { component: t(`updatesComponent${downloading === components.ffmpeg ? 'Ffmpeg' : 'YtDlp'}`), percent: downloading.progress })
      : t('updatesDownloadingNoPercent');
  } else if (failed) {
    status.textContent = failed.errorCode === 'updatesDownloadInterrupted'
      ? t('updatesDownloadInterrupted')
      : t('updatesError', { error: t(failed.errorCode || 'updatesDownloadFailed') });
  }
  else if (states.some(item => item.checkedAt)) status.textContent = t('updatesReady');
  else status.textContent = t('updatesDevNote');
}

const appDialog = document.getElementById('app-dialog');
const dialogCancel = document.getElementById('app-dialog-cancel');
const dialogConfirm = document.getElementById('app-dialog-confirm');
// Поле ввода диалога: у алертов и подтверждений его не видно, диалог
// названия плейлиста открывает и ведёт подтверждение через него.
const dialogField = document.getElementById('app-dialog-field');
const dialogInput = document.getElementById('app-dialog-input');
const dialogQueue = [];
let activeDialog = null;

function renderAppDialog() {
  if (!activeDialog) return;
  const { options } = activeDialog;
  document.getElementById('app-dialog-title').textContent = t(options.titleKey || (options.confirm ? 'confirmDeleteTitle' : 'dialogErrorTitle'));
  document.getElementById('app-dialog-message').textContent = options.message();
  dialogCancel.textContent = t('dialogCancel');
  dialogCancel.hidden = !options.confirm;
  dialogConfirm.textContent = t(options.confirm ? 'delete' : 'dialogOk');
  const withInput = Boolean(options.input);
  dialogField.hidden = !withInput;
  if (withInput) {
    dialogInput.value = options.input?.value || '';
    dialogInput.placeholder = t(options.input?.placeholderKey || 'playlistNamePlaceholder');
  }
}

function openNextDialog() {
  if (activeDialog || !dialogQueue.length) return;
  activeDialog = dialogQueue.shift();
  activeDialog.previousFocus = document.activeElement;
  renderAppDialog();
  appDialog.showModal();
  // Фокус в поле, когда оно есть: подтверждение именуемого действия должно
  // начинаться с ввода имени, а не с кнопки.
  if (activeDialog.options.input) dialogInput.focus();
  else (activeDialog.options.confirm ? dialogCancel : dialogConfirm).focus();
}

function showAppDialog(options) {
  return new Promise(resolve => {
    dialogQueue.push({ options, resolve });
    openNextDialog();
  });
}

function showAppAlert(message) {
  return showAppDialog({ message });
}

function closeAppDialog(confirmed) {
  if (!activeDialog) return;
  // Диалог с полем не подтверждается пустым именем: иначе «ОК» создал бы
  // безымянный плейлист, а переименование — стёрло бы название.
  if (confirmed && activeDialog.options.input && !dialogInput.value.trim()) {
    dialogInput.focus();
    return;
  }
  const finished = activeDialog;
  const value = confirmed && finished.options.input
    ? dialogInput.value.trim()
    : confirmed;
  activeDialog = null;
  appDialog.close();
  if (finished.previousFocus?.isConnected) finished.previousFocus.focus();
  finished.resolve(value);
  openNextDialog();
}

// Диалог ввода имени: возвращает строку или false при отмене.
function showAppPrompt({ titleKey, value = '' }) {
  return showAppDialog({
    titleKey,
    message: () => t('playlistDialogHint'),
    input: { value, placeholderKey: 'playlistNamePlaceholder' }
  });
}

dialogCancel.addEventListener('click', () => closeAppDialog(false));
dialogConfirm.addEventListener('click', () => closeAppDialog(true));
// Enter в поле ввода подтверждает диалог, как.click по главной кнопке.
dialogInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  dialogConfirm.click();
});
appDialog.addEventListener('cancel', event => {
  event.preventDefault();
  closeAppDialog(false);
});
let dialogBackdropPressed = false;
function isDialogBackdrop(event) {
  const bounds = appDialog.getBoundingClientRect();
  return event.target === appDialog && (event.clientX < bounds.left || event.clientX > bounds.right ||
    event.clientY < bounds.top || event.clientY > bounds.bottom);
}
appDialog.addEventListener('pointerdown', event => {
  dialogBackdropPressed = isDialogBackdrop(event);
});
appDialog.addEventListener('click', event => {
  if (dialogBackdropPressed && isDialogBackdrop(event)) closeAppDialog(false);
  dialogBackdropPressed = false;
});

// Нативный модальный <dialog> не удерживает фокус: Tab с последней кнопки
// уводил фокус на страницу под модальным окном, где он читается скринридером
// и активируется. Зацикливаем фокус между видимыми кнопками диалога.
appDialog.addEventListener('keydown', event => {
  if (event.key !== 'Tab') return;
  // Поле скрыто вместе с обёрткой (свойства hidden у самого input нет),
  // поэтому видимость в цикле уточняется отдельно.
  const focusable = [dialogInput, dialogCancel, dialogConfirm].filter(button => {
    if (!button || button.hidden) return false;
    if (button === dialogInput) return !dialogField.hidden;
    return true;
  });
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
});

function setDiscordMessageKey(key, args = {}) {
  discordMessageState = { kind: 'key', key, args };
  document.getElementById('discord-message').textContent = t(key, args);
}

function setDiscordMessageRaw(raw) {
  discordMessageState = { kind: 'raw', raw: String(raw || '') };
  document.getElementById('discord-message').textContent = i18n.runtimeMessage(raw);
}

function setDiscoveryStatusKey(key, args = {}) {
  discoveryStatusState = { kind: 'key', key, args };
  renderDiscoveryStatus();
}

function setDiscoveryStatusRaw(raw) {
  discoveryStatusState = { kind: 'raw', raw: String(raw || '') };
  renderDiscoveryStatus();
}

function renderDiscoveryStatus() {
  const status = document.getElementById('discovery-status');
  if (!status) return;
  if (discoveryStatusState.kind === 'key') {
    status.textContent = t(discoveryStatusState.key, discoveryStatusState.args);
  } else if (discoveryStatusState.kind === 'raw') {
    status.textContent = i18n.runtimeMessage(discoveryStatusState.raw);
  } else {
    status.textContent = t('discoveryNotLoaded');
  }
}

let discordConnectionMode = 'auto';

function setDiscordConnectionMode(mode) {
  discordConnectionMode = mode === 'manual' ? 'manual' : 'auto';
  const manual = discordConnectionMode === 'manual';
  document.getElementById('manual-ids').classList.toggle('hidden', !manual);
  document.getElementById('automatic-picker').classList.toggle('hidden', manual);
  for (const value of ['auto', 'manual']) {
    const button = document.getElementById(`connection-mode-${value}`);
    button.classList.toggle('active', value === discordConnectionMode);
    button.setAttribute('aria-pressed', String(value === discordConnectionMode));
  }
}

function discordConnectionIds() {
  if (discordConnectionMode === 'manual') {
    return {
      guildId: document.getElementById('guild-id').value.trim(),
      channelId: document.getElementById('channel-id').value.trim()
    };
  }
  const guildId = document.getElementById('guild-select').value;
  const channelId = document.getElementById('channel-select').value;
  const guild = discoveredGuilds.find(entry => entry.id === guildId);
  const channel = guild?.channels.find(entry => entry.id === channelId && entry.available === true);
  return { guildId: guild?.id || '', channelId: channel?.id || '' };
}



function renderChannelOptions(guild, preferredChannelId = '') {
  const channelSelect = document.getElementById('channel-select');
  channelSelect.replaceChildren();

  const placeholder = new Option(t('channelSelectPlaceholder'), '');
  placeholder.disabled = true;
  channelSelect.add(placeholder);
  if (!guild) {
    channelSelect.value = '';
    return;
  }

  const available = guild.channels.filter(channel => channel.available === true);
  for (const channel of available) {
    channelSelect.add(new Option(channel.name, channel.id));
  }
  if (!available.length) {
    // Причины показываются только тогда, когда каналы есть, но ни один не
    // подходит: непроверенные права отличаются от отсутствия прав.
    const hasChannels = guild.channels.length > 0;
    const unknown = hasChannels && guild.channels.every(
      channel => (channel.unavailableReasons || []).includes('permissionsUnknown')
    );
    channelSelect.value = '';
    placeholder.textContent = unknown ? t('discoveryPermissionsUnknown') : t('channelSelectPlaceholder');
    return;
  }
  const selected = available.find(channel => channel.id === preferredChannelId) || available[0];
  channelSelect.value = selected?.id || '';
}

function renderGuildOptions(guilds = discoveredGuilds) {
  const guildSelect = document.getElementById('guild-select');
  // Выбор автоматического режима живёт только в своих списках: ручные ID не
  // подставляются, иначе переключение режимов молча меняло цель подключения.
  const previousGuildId = guildSelect.value;
  const previousChannelId = document.getElementById('channel-select').value;

  guildSelect.replaceChildren();
  const placeholder = new Option(t('guildSelectPlaceholder'), '');
  placeholder.disabled = true;
  guildSelect.add(placeholder);
  for (const guild of guilds) guildSelect.add(new Option(guild.name, guild.id));

  const selectedGuild = guilds.find(guild => guild.id === previousGuildId) || null;
  guildSelect.value = selectedGuild ? selectedGuild.id : '';
  renderChannelOptions(selectedGuild, previousChannelId);
}

function getActiveBrowserTab() {
  return browserTabs.find(tab => tab.id === activeBrowserTabId) || null;
}

function renderBrowserStatus() {
  const tab = getActiveBrowserTab();
  if (!tab) return;
  const state = tab.statusState;
  browserAudioStatus.textContent = state.kind === 'key'
    ? t(state.key, state.args)
    : i18n.runtimeMessage(state.raw);
}

// Статус хранится отдельно для каждой вкладки, а в строку состояния попадает
// только статус активной вкладки.
function setBrowserAudioStatusKey(key, args = {}, tab = getActiveBrowserTab()) {
  if (!tab) return;
  tab.statusState = { kind: 'key', key, args };
  if (tab === getActiveBrowserTab()) renderBrowserStatus();
}

function setBrowserAudioStatusRaw(raw, tab = getActiveBrowserTab()) {
  if (!tab) return;
  tab.statusState = { kind: 'raw', raw: String(raw || '') };
  if (tab === getActiveBrowserTab()) renderBrowserStatus();
}

function setPlayerSubtitle(key) {
  currentSubtitleKey = key;
  document.getElementById('track-subtitle').textContent = t(key);
}

// --- Плейлисты -----------------------------------------------------------
// Вид списка: вся библиотека либо состав выбранного плейлиста. Порядок
// плейлиста — порядок его id, поэтому при отсутствии расхождений индексы
// видимого списка совпадают с индексами trackIds.

function activePlaylist() {
  return activePlaylistId ? playlists.find(item => item.id === activePlaylistId) || null : null;
}

function visibleTracks() {
  const playlist = activePlaylist();
  if (!playlist) return tracks;
  const byId = new Map(tracks.map(track => [track.id, track]));
  return playlist.trackIds.map(id => byId.get(id)).filter(Boolean);
}

// Полоса чипов, заголовок панели, счётчик и кнопки переименования/удаления:
// всё, что зависит от выбранного плейлиста, рисуется одним проходом.
function renderPlaylists() {
  const playlist = activePlaylist();
  if (libraryTitle) libraryTitle.textContent = playlist ? playlist.name : t('allTracks');
  const count = document.getElementById('track-count');
  if (count) count.textContent = String(visibleTracks().length);
  if (renamePlaylistButton) renamePlaylistButton.hidden = !playlist;
  if (deletePlaylistButton) deletePlaylistButton.hidden = !playlist;
  if (!playlistsBar) return;

  playlistsBar.replaceChildren();
  const allChip = document.createElement('button');
  allChip.type = 'button';
  allChip.className = `playlist-chip${playlist ? '' : ' active'}`;
  allChip.dataset.playlistChip = 'all';
  allChip.setAttribute('aria-pressed', String(!playlist));
  allChip.append(
    chipText(t('allTracks'), 'playlist-chip-name'),
    chipText(String(tracks.length), 'playlist-chip-count')
  );
  playlistsBar.appendChild(allChip);

  for (const item of playlists) {
    const chip = document.createElement('div');
    chip.className = `playlist-chip${item.id === activePlaylistId ? ' active' : ''}`;
    chip.dataset.playlistChip = item.id;
    const selectButton = document.createElement('button');
    selectButton.type = 'button';
    // Класс обязателен: без него кнопка получает системный фон кнопки от
    // Chromium, и имя плейлиста оказывается на лишнем прямоугольнике —
    // у чипа «Все треки» (он сам кнопка с классом) такого фона нет.
    selectButton.className = 'playlist-chip-select';
    selectButton.dataset.playlistSelect = item.id;
    selectButton.setAttribute('aria-pressed', String(item.id === activePlaylistId));
    selectButton.append(
      chipText(item.name, 'playlist-chip-name'),
      chipText(String(item.trackCount), 'playlist-chip-count')
    );
    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'playlist-chip-remove';
    removeButton.dataset.removePlaylist = item.id;
    removeButton.title = t('playlistDelete');
    removeButton.setAttribute('aria-label', t('playlistDelete'));
    removeButton.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>');
    chip.append(selectButton, removeButton);
    playlistsBar.appendChild(chip);
  }
}

function chipText(text, className) {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
}

function selectPlaylist(playlistId) {
  // Играющий трек остаётся играющим: current пересчитывается по id в новом виде.
  const playingId = current >= 0 ? visibleTracks()[current]?.id : null;
  activePlaylistId = playlistId && playlists.some(item => item.id === playlistId) ? playlistId : null;
  current = playingId ? visibleTracks().findIndex(track => track.id === playingId) : -1;
  renderPlaylists();
  renderTracks();
}

async function createPlaylistWithPrompt(initialTrackId = null) {
  const name = await showAppPrompt({ titleKey: 'playlistCreateTitle' });
  if (!name) return null;
  try {
    const playlist = await window.hdab.createPlaylist(name);
    // Созданный плейлист открывается: владелец сразу видит, куда добавлять.
    playlists.push(playlist);
    if (initialTrackId) {
      const result = await window.hdab.setPlaylistTracks(playlist.id, [initialTrackId]);
      playlist.trackIds = result?.trackIds || [initialTrackId];
      playlist.trackCount = playlist.trackIds.length;
    }
    activePlaylistId = playlist.id;
    current = -1;
    renderPlaylists();
    renderTracks();
    return playlist;
  } catch (error) {
    console.error('Unable to create the playlist:', error);
    await showAppAlert(() => t('playlistCreateFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
    return null;
  }
}

async function renameActivePlaylist() {
  const playlist = activePlaylist();
  if (!playlist) return;
  const name = await showAppPrompt({ titleKey: 'playlistRenameTitle', value: playlist.name });
  if (!name) return;
  try {
    const result = await window.hdab.renamePlaylist(playlist.id, name);
    playlist.name = result?.name || name;
    renderPlaylists();
    renderTracks();
  } catch (error) {
    console.error('Unable to rename the playlist:', error);
    await showAppAlert(() => t('playlistRenameFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
  }
}

async function deletePlaylistById(playlistId) {
  const playlist = playlists.find(item => item.id === playlistId);
  if (!playlist) return;
  const confirmed = await showAppDialog({
    confirm: true,
    titleKey: 'confirmDeletePlaylistTitle',
    message: () => t('confirmDeletePlaylist', { name: playlist.name })
  });
  if (!confirmed) return;
  try {
    const result = await window.hdab.deletePlaylist(playlistId);
    if (!result?.removed) throw new Error(result?.message || t('playlistDeleteRejected'));
    playlists = playlists.filter(item => item.id !== playlistId);
    if (activePlaylistId === playlistId) selectPlaylist(null);
    else renderPlaylists();
    renderTracks();
  } catch (error) {
    console.error('Unable to delete the playlist:', error);
    await showAppAlert(() => t('playlistDeleteFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
  }
}

// Меню «Добавить в плейлист»: одна панель на все строки, точка привязки —
// кнопка «+» трека. Закрывается кликом вне, Escape и выбором действия.
const playlistMenu = document.getElementById('playlist-menu');
const playlistMenuItems = document.getElementById('playlist-menu-items');
let playlistMenuTrackId = null;
let playlistMenuAnchor = null;

function closePlaylistMenu() {
  // Меню скрывается классом .hidden (display: none !important): атрибут
  // hidden CSS-правило не трогает, и меню оставалось бы невидимым, но
  // присутствующим в дереве.
  if (playlistMenu.classList.contains('hidden')) return;
  playlistMenu.classList.add('hidden');
  playlistMenuTrackId = null;
  playlistMenuAnchor = null;
}

function renderPlaylistMenuItems() {
  playlistMenuItems.replaceChildren();
  if (!playlists.length) {
    const empty = document.createElement('p');
    empty.className = 'playlist-menu-empty';
    empty.textContent = t('playlistMenuEmpty');
    playlistMenuItems.appendChild(empty);
    return;
  }
  for (const playlist of playlists) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'playlist-menu-item';
    item.setAttribute('role', 'menuitem');
    item.dataset.playlistItem = playlist.id;
    item.setAttribute('aria-pressed', String(playlist.trackIds.includes(playlistMenuTrackId)));
    const name = document.createElement('span');
    name.className = 'playlist-menu-item-name';
    name.textContent = playlist.name;
    const count = document.createElement('span');
    count.className = 'playlist-menu-item-count';
    count.textContent = String(playlist.trackIds.length);
    item.append(name, count);
    playlistMenuItems.appendChild(item);
  }
}

function openPlaylistMenu(trackId, anchor) {
  // Повторный клик по той же кнопке закрывает меню.
  if (!playlistMenu.classList.contains('hidden') && playlistMenuAnchor === anchor) {
    closePlaylistMenu();
    return;
  }
  playlistMenuTrackId = trackId;
  playlistMenuAnchor = anchor;
  renderPlaylistMenuItems();
  playlistMenu.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  const bounds = playlistMenu.getBoundingClientRect();
  const left = Math.min(Math.max(8, rect.left), window.innerWidth - bounds.width - 8);
  const top = Math.min(Math.max(8, rect.bottom + 6), window.innerHeight - bounds.height - 8);
  playlistMenu.style.left = `${Math.max(8, left)}px`;
  playlistMenu.style.top = `${Math.max(8, top)}px`;
}

// Состав пишется целиком: toggle пересобирает список id и сохраняет его,
// поэтому частичная запись невозможна по построению.
async function toggleTrackInPlaylist(trackId, playlistId) {
  const playlist = playlists.find(item => item.id === playlistId);
  if (!playlist || !trackId) return;
  const nextIds = playlist.trackIds.includes(trackId)
    ? playlist.trackIds.filter(id => id !== trackId)
    : [...playlist.trackIds, trackId];
  try {
    const result = await window.hdab.setPlaylistTracks(playlistId, nextIds);
    if (!result?.ok) throw new Error(t('playlistSaveRejected'));
    playlist.trackIds = result.trackIds || nextIds;
    playlist.trackCount = playlist.trackIds.length;
    closePlaylistMenu();
    renderPlaylists();
    renderTracks();
  } catch (error) {
    console.error('Unable to save the playlist contents:', error);
    await showAppAlert(() => t('playlistSaveFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
  }
}


function setConnectionStatus(status, rawMessage = '') {
  discordStatus = status || 'disconnected';
  const dot = document.getElementById('status-dot');
  const label = document.getElementById('connection-label');
  const colors = {
    connected: '#55d69a',
    connecting: '#d8a44b',
    authenticating: '#d8a44b',
    joining: '#d8a44b',
    reconnecting: '#d8a44b',
    error: '#d96b78',
    disconnected: '#777'
  };
  const labels = {
    connected: 'statusConnected',
    connecting: 'statusConnecting',
    authenticating: 'statusAuthenticating',
    joining: 'statusJoining',
    error: 'statusError',
    disconnected: 'statusDisconnected'
  };
  dot.style.background = colors[discordStatus] || colors.disconnected;
  label.textContent = t(labels[discordStatus] || labels.disconnected);
  if (rawMessage) setDiscordMessageRaw(rawMessage);
}

function refreshDynamicText() {
  renderAppDialog();
  renderPlaylists();
  renderTracks();
  const tokenInput = document.getElementById('bot-token');
  if (tokenInput) tokenInput.placeholder = t(savedDiscordTokenExists ? 'savedTokenPlaceholder' : 'tokenPlaceholder');
  const view = visibleTracks();
  if (current < 0 || current >= view.length) {
    document.getElementById('track-name').textContent = t('playerNothing');
    setPlayerSubtitle('playerChoose');
  } else {
    document.getElementById('track-name').textContent = view[current].name;
    if (currentSubtitleKey) {
      document.getElementById('track-subtitle').textContent = t(currentSubtitleKey);
    } else {
      currentSubtitleKey = view[current].extractedFromVideo ? 'audioExtractedSubtitle' : 'localLibrarySubtitle';
      document.getElementById('track-subtitle').textContent = t(currentSubtitleKey);
    }
  }
  setPlayButtonState(!audio.paused && !audio.ended);
  setConnectionStatus(discordStatus);
  if (discordMessageState.kind === 'key') {
    document.getElementById('discord-message').textContent = t(discordMessageState.key, discordMessageState.args);
  } else {
    document.getElementById('discord-message').textContent = i18n.runtimeMessage(discordMessageState.raw);
  }
  renderBrowserStatus();
  renderBrowserTabLabels();
  updateNewTabButton();
  renderDiscoveryStatus();
  renderGuildOptions(discoveredGuilds);
  renderUpdates();
}

function setPlayButtonState(isPlaying) {
  playBtn.innerHTML = isPlaying
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5h3v14H8zM14 5h3v14h-3z"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7z"/></svg>';
  playBtn.setAttribute('aria-label', t(isPlaying ? 'pause' : 'play'));
  playBtn.title = t(isPlaying ? 'pause' : 'play');
}

function fmt(seconds) {
  if (!Number.isFinite(seconds)) return '0:00';
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
}

function renderTracks() {
  const playlist = activePlaylist();
  const view = visibleTracks();
  const count = document.getElementById('track-count');
  if (count) count.textContent = String(view.length);
  if (!view.length) {
    // В плейлисте пусто — это не «библиотека пуста»: состава ещё нет.
    const empty = playlist
      ? t('playlistEmpty')
      : t('libraryEmpty');
    const hint = playlist ? t('emptyPlaylistHint') : t('emptyLibraryHint');
    list.innerHTML = `<div class="empty"><div class="empty-icon">♫</div><b>${escapeHtml(empty)}</b><span>${escapeHtml(hint)}</span></div>`;
    return;
  }
  const inActivePlaylist = trackId => Boolean(playlist?.trackIds.includes(trackId));
  list.innerHTML = view.map((track, index) => {
    const sourceLabel = !track.available
      ? t('fileMissing')
      : (track.extractedFromVideo ? t('extractedAudio') : t('localFile'));
    return `<div class="track ${index === current ? 'selected' : ''} ${track.available ? '' : 'missing'}" data-index="${index}" data-track-id="${escapeHtml(track.id)}" draggable="true">
      <span class="track-num">${String(index + 1).padStart(2, '0')}</span>
      <span class="track-title">${escapeHtml(track.name)}</span>
      <small>${escapeHtml(sourceLabel)}</small>
      <button class="track-playlist-add" type="button" data-add-track="${escapeHtml(track.id)}" aria-pressed="${inActivePlaylist(track.id)}" title="${escapeHtml(t('addToPlaylist'))}" aria-label="${escapeHtml(t('addToPlaylist'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
      <button class="track-remove" type="button" data-remove-track="${escapeHtml(track.id)}" title="${escapeHtml(t('removeFromLibrary'))}" aria-label="${escapeHtml(t('removeTrackAria', { name: track.name }))}">${escapeHtml(t('delete'))}</button>
    </div>`;
  }).join('');
}

function toFileUrl(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/');
  const windowsPath = /^[a-zA-Z]:\//.test(normalized);
  const absolute = windowsPath || normalized.startsWith('/') ? normalized : `/${normalized}`;
  const encoded = absolute.split('/').map((part, index) => {
    if (index === 0) return part;                 // "" на POSIX, "C:" на Windows
    if (index === 1 && windowsPath) return part;  // буква диска остаётся как есть
    return encodeURIComponent(part);
  }).join('/');
  return windowsPath ? `file:///${encoded}` : `file://${encoded}`;
}

function setMasterVolume(rawValue) {
  const value = Math.min(1, Math.max(0, Number(rawValue)));
  if (!Number.isFinite(value)) return;

  // Local audio is captured from the main WebContents; browser audio is a
  // separate source in the hidden mixer. Both follow this shared master value,
  // поэтому значение всегда уходит в main-процесс: он держит его для будущих
  // захватов и реконнектов. Прежнее условие «есть захваченная вкладка»
  // оставляло микшер на старом значении, пока захват не начнётся.
  audio.volume = value;
  window.hdab.setBrowserAudioVolume(value).catch(error => {
    console.error('Unable to update browser capture volume:', error);
  });
}

async function ensureBrowserAudioCapture(tab) {
  if (!tab || tab.closed || !tab.domReady || tab.captureBusy || tab.captureRequested) return;

  tab.captureBusy = true;
  setBrowserAudioStatusKey('browserConnecting', {}, tab);

  try {
    const sourceId = tab.view.getWebContentsId();
    tab.captureId = sourceId;
    const result = await window.hdab.startBrowserAudioCapture(
      sourceId,
      Number(volumeControl.value)
    );
    // Вкладку могли закрыть во время запроса: её источник уже остановлен.
    if (tab.closed) return;
    tab.captureRequested = true;
    await window.hdab.setBrowserAudioVolume(Number(volumeControl.value));
    if (result?.retrying) {
      setBrowserAudioStatusRaw(i18n.runtimeMessage(result.message) || t('browserReconnecting'), tab);
    } else {
      setBrowserAudioStatusRaw(i18n.runtimeMessage(result?.message) || t('browserCaptureActive'), tab);
    }
  } catch (error) {
    if (tab.closed) return;
    console.error('Browser audio capture setup failed:', error);
    tab.captureRequested = false;
    setBrowserAudioStatusKey('browserRetrying', { error: i18n.runtimeMessage(error.message || String(error)) }, tab);
    if (tab.captureRetryTimer) clearTimeout(tab.captureRetryTimer);
    tab.captureRetryTimer = setTimeout(() => {
      tab.captureRetryTimer = null;
      ensureBrowserAudioCapture(tab);
    }, 1_500);
  } finally {
    tab.captureBusy = false;
  }
}

// Capture is always on. The main process re-acquires the tab audio track when
// Chromium ends a media track, including at the end of a YouTube video.
function wireBrowserTab(tab) {
  const view = tab.view;

  view.addEventListener('dom-ready', () => {
    tab.domReady = true;
    if (tab.captureRetryTimer) {
      clearTimeout(tab.captureRetryTimer);
      tab.captureRetryTimer = null;
    }
    ensureBrowserAudioCapture(tab);
  });

  view.addEventListener('did-start-navigation', event => {
    if (event.isMainFrame) setBrowserAudioStatusKey('browserPageChanging', {}, tab);
  });

  view.addEventListener('render-process-gone', () => {
    tab.domReady = false;
    tab.captureRequested = false;
    setBrowserTabPlaying(tab, false);
    setBrowserAudioStatusKey('browserRestarting', {}, tab);
  });

  // Адресная строка следует за страницей активной вкладки.
  view.addEventListener('did-navigate', event => updateBrowserTabAddress(tab, event.url));
  view.addEventListener('did-navigate-in-page', event => {
    if (event.isMainFrame) updateBrowserTabAddress(tab, event.url);
  });

  

  view.addEventListener('page-title-updated', event => {
    tab.title = String(event.title || '').trim();
    renderBrowserTabLabel(tab);
  });

  // Звук вкладок смешивается, поэтому показываем, на какой вкладке он играет.
  view.addEventListener('media-started-playing', () => setBrowserTabPlaying(tab, true));
  view.addEventListener('media-paused', () => setBrowserTabPlaying(tab, false));
}

function findBrowserTabByCaptureId(sourceId) {
  const id = Number(sourceId);
  return browserTabs.find(tab => tab.captureId === id) || null;
}

window.hdab.onCaptureSourceEnded(sourceId => {
  const tab = findBrowserTabByCaptureId(sourceId);
  if (!tab) return;
  setBrowserAudioStatusKey('browserCaptureRestoring', {}, tab);
});

window.hdab.onCaptureSourceRestored(sourceId => {
  const tab = findBrowserTabByCaptureId(sourceId);
  if (!tab) return;
  tab.captureRequested = true;
  setBrowserAudioStatusKey('browserCaptureRestored', {}, tab);
});

function updateBrowserTabAddress(tab, url) {
  if (!url) return;
  tab.address = String(url);
  if (tab.id === activeBrowserTabId && document.activeElement !== browserUrlInput) {
    browserUrlInput.value = tab.address;
  }
  if (tab.id === activeBrowserTabId) updateBrowserBackButton();
}

function setBrowserTabPlaying(tab, playing) {
  tab.playing = Boolean(playing);
  tab.navItem.classList.toggle('is-playing', tab.playing);
}

function getBrowserTabLabel(tab) {
  // Позиция в списке, а не постоянный номер: после закрытия и перестановки
  // подписи «Вкладка N» должны совпадать с фактическим порядком.
  return tab.title || t('browserTabDefault', { n: browserTabs.indexOf(tab) + 1 });
}

function renderBrowserTabLabel(tab) {
  const label = getBrowserTabLabel(tab);
  tab.labelElement.textContent = label;
  tab.selectButton.title = label;
}

function renderBrowserTabLabels() {
  browserTabs.forEach(renderBrowserTabLabel);
}

function updateNewTabButton() {
  // Лимита вкладок нет: список растягивается по доступной высоте сайдбара
  // и скроллится, если вкладок много.
  newBrowserTabButton.disabled = false;
  newBrowserTabButton.title = t('newTab');
}

function createBrowserTabState({ id, view, wrapper, navItem, selectButton = null, labelElement = null, address }) {
  return {
    id,
    view,
    wrapper,
    navItem,
    selectButton,
    labelElement,
    title: '',
    address,
    domReady: false,
    captureRequested: false,
    captureId: null,
    captureBusy: false,
    captureRetryTimer: null,
    playing: false,
    closed: false,
    statusState: { kind: 'key', key: 'browserConnecting', args: {} }
  };
}

function createBrowserTab(url = DEFAULT_BROWSER_URL) {
  const id = nextBrowserTabId;
  nextBrowserTabId += 1;

  // Каждая вкладка — отдельный webview в своей обёртке. Неактивные обёртки
  // скрываются целиком, как и панель браузера на других разделах, поэтому
  // страницы остаются загруженными и звук в фоне не прерывается.
  const wrapper = document.createElement('div');
  wrapper.className = 'browser-tab-view';
  const view = document.createElement('webview');
  view.setAttribute('src', url);
  wrapper.appendChild(view);
  browserViewFrame.appendChild(wrapper);

  const navItem = document.createElement('div');
  navItem.className = 'browser-tab';
  navItem.dataset.browserTab = String(id);

  const selectButton = document.createElement('button');
  selectButton.type = 'button';
  selectButton.className = 'browser-tab-select';
  selectButton.insertAdjacentHTML(
    'beforeend',
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M4 9.5h16"/></svg>'
  );
  const labelElement = document.createElement('span');
  labelElement.className = 'browser-tab-title';
  selectButton.appendChild(labelElement);
  selectButton.insertAdjacentHTML(
    'beforeend',
    '<svg class="tab-audio-indicator" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10v4h4l5 4V6l-5 4z"/><path d="M16.5 9a4.2 4.2 0 0 1 0 6"/></svg>'
  );

  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'browser-tab-close';
  closeButton.dataset.i18nTitle = 'closeTab';
  closeButton.dataset.i18nAriaLabel = 'closeTab';
  closeButton.title = t('closeTab');
  closeButton.setAttribute('aria-label', t('closeTab'));
  closeButton.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>');

  navItem.append(selectButton, closeButton);
  // Кнопка «Новая вкладка» едет вместе со списком: новые вкладки встают над ней.
  browserTabsList.insertBefore(navItem, newBrowserTabButton);

  const tab = createBrowserTabState({ id, view, wrapper, navItem, selectButton, labelElement, address: url });
  browserTabs.push(tab);
  wireBrowserTab(tab);
  renderBrowserTabLabel(tab);

  selectButton.addEventListener('click', event => {
    // Клик, синтезированный сразу после перетаскивания, не должен заново
    // открывать вкладку. Фильтр — только временное окно: у клика с
    // клавиатуры (Enter) detail тоже 0, и проверка detail блокировала бы
    // активацию вкладки без мыши.
    if (Date.now() - lastTabDropAt < 400) return;
    selectBrowserTab(tab.id);
  });
  closeButton.addEventListener('click', () => closeBrowserTab(tab.id));

  // Порядок вкладок меняется перетаскиванием в списке.
  navItem.draggable = true;
  navItem.addEventListener('dragstart', event => {
    draggedTabId = tab.id;
    navItem.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(tab.id));
  });
  navItem.addEventListener('dragover', event => {
    if (draggedTabId === null || draggedTabId === tab.id) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const rect = navItem.getBoundingClientRect();
    const after = event.clientY > rect.top + rect.height / 2;
    navItem.classList.toggle('drop-before', !after);
    navItem.classList.toggle('drop-after', after);
  });
  navItem.addEventListener('dragleave', event => {
    // Уход курсора на дочернюю кнопку — не уход с вкладки: маркер не гасим.
    if (event.relatedTarget && navItem.contains(event.relatedTarget)) return;
    clearDropMarks(navItem);
  });
  navItem.addEventListener('drop', event => {
    event.preventDefault();
    clearDropMarks(navItem);
    const draggedId = Number(event.dataTransfer.getData('text/plain')) || draggedTabId;
    if (!draggedId || draggedId === tab.id) return;
    const rect = navItem.getBoundingClientRect();
    const placeAfter = event.clientY > rect.top + rect.height / 2;
    reorderBrowserTabs(draggedId, tab.id, placeAfter);
    lastTabDropAt = Date.now();
  });
  navItem.addEventListener('dragend', () => {
    navItem.classList.remove('dragging');
    clearDropMarks(navItem);
    draggedTabId = null;
  });
  updateNewTabButton();
  return tab;
}

// Перетаскивание: меняет порядок вкладки в списке и в модели, затем
// переразмещает узлы и перенумеровывает подписи.
function reorderBrowserTabs(draggedId, targetId, placeAfter) {
  if (draggedId === targetId) return;
  const from = browserTabs.findIndex(tab => tab.id === draggedId);
  if (from < 0) return;
  const [moved] = browserTabs.splice(from, 1);
  const targetIndex = browserTabs.findIndex(tab => tab.id === targetId);
  if (targetIndex < 0) {
    browserTabs.splice(from, 0, moved);
    return;
  }
  browserTabs.splice(placeAfter ? targetIndex + 1 : targetIndex, 0, moved);
  browserTabs.forEach(tab => {
    browserTabsList.insertBefore(tab.navItem, newBrowserTabButton);
    renderBrowserTabLabel(tab);
  });
  updateNavHighlight();
}

function clearDropMarks(navItem) {
  navItem.classList.remove('drop-before', 'drop-after');
}

function closeBrowserTab(id) {
  const index = browserTabs.findIndex(tab => tab.id === id);
  if (index < 0) return;

  const tab = browserTabs[index];
  tab.closed = true;
  if (tab.captureRetryTimer) {
    clearTimeout(tab.captureRetryTimer);
    tab.captureRetryTimer = null;
  }
  browserTabs.splice(index, 1);
  // Подписи «Вкладка N» — позиция в списке: после закрытия оставшиеся
  // перенумеровываются, иначе в нумерации остаётся дырка.
  renderBrowserTabLabels();

  // Если закрыта открытая вкладка, переходим к соседней слева. Закрыть можно
  // любую вкладку, включая первую: после последней панель показывает подсказку.
  if (activeBrowserTabId === id) {
    const neighbour = browserTabs[Math.max(0, index - 1)];
    if (neighbour) activateBrowserTab(neighbour.id);
    else {
      activeBrowserTabId = null;
      updateNavHighlight();
      updateBrowserEmptyState();
    }
  } else {
    updateBrowserEmptyState();
  }

  const captureId = tab.captureId;
  tab.captureId = null;
  if (captureId !== null) {
    window.hdab.stopBrowserAudioCapture(captureId).catch(error => {
      console.error('Unable to stop browser tab audio capture:', error);
    });
  }
  tab.navItem.remove();
  tab.wrapper.remove();
  updateNewTabButton();
}

// Делает вкладку активной (показывает её страницу и адрес), не меняя раздел.
function activateBrowserTab(id) {
  const tab = browserTabs.find(item => item.id === id);
  if (!tab) return;
  activeBrowserTabId = tab.id;
  for (const item of browserTabs) item.wrapper.classList.toggle('hidden', item !== tab);
  browserUrlInput.value = tab.address;
  renderBrowserStatus();
  updateNavHighlight();
  updateBrowserEmptyState();
  updateBrowserBackButton();
}

// Пустое состояние панели: без вкладок нечего показывать кроме подсказки.
// Активная вкладка сохраняется между переходами по разделам, поэтому пункт
// «Браузер» открывает именно ту, с которой пользователь работал последней.
// Кнопка «Назад» активна, только когда у активной вкладки есть история.
function updateBrowserBackButton() {
  if (!browserBackButton) return;
  const tab = getActiveBrowserTab();
  let canGoBack = false;
  try {
    canGoBack = Boolean(tab && tab.domReady && tab.view.canGoBack());
  } catch {
    canGoBack = false;
  }
  browserBackButton.disabled = !canGoBack;
}

browserBackButton.addEventListener('click', () => {
  const tab = getActiveBrowserTab();
  if (!tab?.domReady) return;
  try { tab.view.goBack(); } catch {}
  updateBrowserBackButton();
});

function updateBrowserEmptyState() {
  const empty = browserTabs.length === 0;
  if (browserEmptyState) browserEmptyState.classList.toggle('hidden', !empty);
  browserUrlInput.disabled = empty;
  const goButton = document.querySelector('.browser-go');
  if (goButton) goButton.disabled = empty;
  if (empty) browserAudioStatus.textContent = '';
  updateBrowserBackButton();
}

function selectBrowserTab(id) {
  activateBrowserTab(id);
  navigateToTab('browser');
}

const addFilesButton = document.getElementById('add-files');
const libraryPanel = document.getElementById('local-panel');

window.hdab.onImportProgress(progress => {
  if (addFilesButton.disabled) {
    addFilesButton.textContent = t('processingFiles', progress);
  }
});

async function runMediaImport(importAction, initialButtonKey) {
  if (addFilesButton.disabled) return;
  addFilesButton.disabled = true;
  addFilesButton.textContent = t(initialButtonKey);

  try {
    await libraryReadyPromise;
    const result = await importAction();
    for (const file of result.files || []) {
      tracks.push({
        id: file.id,
        name: file.name,
        path: file.path,
        url: toFileUrl(file.path),
        extractedFromVideo: Boolean(file.extractedFromVideo),
        available: file.available !== false
      });
    }
    renderPlaylists();
    renderTracks();

    if (result.errors?.length) {
      await showAppAlert(() => `${t('importSomeFailed')}\n\n${result.errors.map(error => i18n.runtimeMessage(error)).join('\n')}`);
    }
  } catch (error) {
    console.error('File import failed:', error);
    await showAppAlert(() => t('importFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
  } finally {
    addFilesButton.disabled = false;
    addFilesButton.textContent = t('addFiles');
  }
}

addFilesButton.addEventListener('click', () =>
  runMediaImport(() => window.hdab.pickFiles(), 'chooseFiles')
);

async function restoreLibrary() {
  try {
    const [library, playlistsResult] = await Promise.all([
      window.hdab.loadLibrary(),
      window.hdab.loadPlaylists()
    ]);
    tracks = (library.tracks || []).map(track => ({
      ...track,
      url: toFileUrl(track.path)
    }));
    // Состав плейлиста приводим к библиотеке: id без трека (база прошлой
    // версии, сбой каскада) не должен появляться в списке.
    const libraryIds = new Set(tracks.map(track => track.id));
    playlists = (playlistsResult.playlists || []).map(playlist => {
      const trackIds = (playlist.trackIds || []).filter(id => libraryIds.has(id));
      return { ...playlist, trackIds, trackCount: trackIds.length };
    });
    if (activePlaylistId && !playlists.some(playlist => playlist.id === activePlaylistId)) {
      activePlaylistId = null;
    }
    renderPlaylists();
    renderTracks();
  } catch (error) {
    console.error('Unable to restore library:', error);
    await showAppAlert(() => t('settingsLoadFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
  }
}

async function removeTrackById(trackId) {
  const track = tracks.find(track => track.id === trackId);
  if (!track) return;
  const confirmed = await showAppDialog({
    confirm: true,
    message: () => t('confirmDelete', { name: track.name })
  });
  if (!confirmed) return;
  const index = tracks.findIndex(item => item.id === trackId);
  if (index < 0) return;

  // current — индекс видимого списка: он же позиция трека в плейлисте.
  const view = visibleTracks();
  const wasCurrent = view[current]?.id === trackId;
  if (wasCurrent) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    current = -1;
    setPlayButtonState(false);
    document.getElementById('track-name').textContent = t('playerNothing');
    setPlayerSubtitle('playerChoose');
  }
  const viewIndex = view.findIndex(item => item.id === trackId);

  try {
    const result = await window.hdab.removeLibraryTrack(trackId);
    if (!result?.removed) throw new Error(result?.message || t('removeTrackRejected'));
    tracks.splice(index, 1);
    // База каскадом убирает трек из плейлистов: состояние интерфейса должно
    // сделать то же, иначе счётчик чипа расходился бы с составом.
    for (const playlist of playlists) {
      const memberIndex = playlist.trackIds.indexOf(trackId);
      if (memberIndex >= 0) playlist.trackIds.splice(memberIndex, 1);
      playlist.trackCount = playlist.trackIds.length;
    }
    if (!wasCurrent && viewIndex >= 0 && viewIndex < current) current -= 1;
    renderPlaylists();
    renderTracks();
  } catch (error) {
    console.error('Unable to remove library track:', error);
    await showAppAlert(() => t('deleteTrackFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
    if (wasCurrent) await playIndex(viewIndex);
  }
}

function dragContainsFiles(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}

libraryPanel.addEventListener('dragenter', event => {
  if (!dragContainsFiles(event)) return;
  event.preventDefault();
  libraryDragDepth += 1;
  libraryPanel.classList.add('drag-over');
});

libraryPanel.addEventListener('dragover', event => {
  if (!dragContainsFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  libraryPanel.classList.add('drag-over');
});

libraryPanel.addEventListener('dragleave', event => {
  if (!dragContainsFiles(event)) return;
  event.preventDefault();
  // Уход решается по relatedTarget, а не счётчиком глубины: при переносе
  // между дочерними элементами счётчик расходился, а при сбросе файла за
  // пределами окна dragend не доходил до нашего обработчика вовсе —
  // оверлей «Отпустите файлы» оставался висеть до следующего dragenter.
  if (event.relatedTarget && libraryPanel.contains(event.relatedTarget)) return;
  libraryDragDepth = 0;
  libraryPanel.classList.remove('drag-over');
});

libraryPanel.addEventListener('drop', event => {
  if (!dragContainsFiles(event)) return;
  event.preventDefault();
  event.stopPropagation();
  libraryDragDepth = 0;
  libraryPanel.classList.remove('drag-over');
  const droppedFiles = Array.from(event.dataTransfer.files || []);
  if (!droppedFiles.length) return;
  runMediaImport(() => window.hdab.importDroppedFiles(droppedFiles), 'importingFiles');
});

window.addEventListener('dragend', () => {
  libraryDragDepth = 0;
  libraryPanel.classList.remove('drag-over');
});

list.addEventListener('click', event => {
  const addButton = event.target.closest('[data-add-track]');
  if (addButton) {
    event.preventDefault();
    event.stopPropagation();
    openPlaylistMenu(addButton.dataset.addTrack, addButton);
    return;
  }
  const removeButton = event.target.closest('[data-remove-track]');
  if (removeButton) {
    event.preventDefault();
    event.stopPropagation();
    removeTrackById(removeButton.dataset.removeTrack);
    return;
  }
  const row = event.target.closest('.track');
  if (row) playIndex(Number(row.dataset.index));
});

// Плейлисты: чипы, кнопки панели и меню состава.
playlistsBar.addEventListener('click', event => {
  const removeButton = event.target.closest('[data-remove-playlist]');
  if (removeButton) {
    event.preventDefault();
    event.stopPropagation();
    deletePlaylistById(removeButton.dataset.removePlaylist);
    return;
  }
  const selectButton = event.target.closest('[data-playlist-select]');
  if (selectButton) {
    selectPlaylist(selectButton.dataset.playlistSelect);
    return;
  }
  const allChip = event.target.closest('[data-playlist-chip="all"]');
  if (allChip) selectPlaylist(null);
});

createPlaylistButton.addEventListener('click', () => createPlaylistWithPrompt());
renamePlaylistButton.addEventListener('click', renameActivePlaylist);
deletePlaylistButton.addEventListener('click', () => {
  const playlist = activePlaylist();
  if (playlist) deletePlaylistById(playlist.id);
});

document.getElementById('playlist-menu-new').addEventListener('click', async () => {
  const trackId = playlistMenuTrackId;
  closePlaylistMenu();
  await createPlaylistWithPrompt(trackId);
});

playlistMenuItems.addEventListener('click', event => {
  const item = event.target.closest('[data-playlist-item]');
  if (!item || !playlistMenuTrackId) return;
  toggleTrackInPlaylist(playlistMenuTrackId, item.dataset.playlistItem);
});

// Клик вне меню закрывает его; клик по кнопке «+» открывает его заново —
// на этом же клике меню закрываться не должно.
document.addEventListener('pointerdown', event => {
  if (playlistMenu.classList.contains('hidden')) return;
  if (playlistMenu.contains(event.target)) return;
  if (event.target.closest?.('[data-add-track]')) return;
  closePlaylistMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closePlaylistMenu();
});

// Интерфейс — как нативное приложение: его текст не выделяется. Протягивание
// курсора или двойной клик по подписям иначе оставляют синий фон под текстом,
// который висит до следующего клика (CSS user-select не убирает выделение,
// созданное раньше). Выделение снимается в момент появления; поля ввода его
// сохраняют — текст плейлиста, ссылки и токена копируют.
document.addEventListener('selectionchange', () => {
  const selection = window.getSelection && window.getSelection();
  if (!selection || selection.isCollapsed) return;
  const node = selection.anchorNode;
  const host = node && (node.parentElement || node);
  if (host && typeof host.closest === 'function' && host.closest('input, textarea, [contenteditable]')) return;
  selection.removeAllRanges();
});

// Порядок треков меняется перетаскиванием, как у вкладок браузера. Строки
// перерисовываются целиком, поэтому обработчики висят на контейнере.
let draggedTrackIndex = null;

function clearTrackDropMarks(except) {
  for (const row of list.querySelectorAll('.track.drop-before, .track.drop-after')) {
    if (row === except) continue;
    row.classList.remove('drop-before', 'drop-after');
  }
}

list.addEventListener('dragstart', event => {
  const row = event.target.closest('.track');
  if (!row || dragContainsFiles(event)) return;
  draggedTrackIndex = Number(row.dataset.index);
  row.classList.add('dragging');
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', String(draggedTrackIndex));
});

list.addEventListener('dragover', event => {
  const row = event.target.closest('.track');
  if (!row || draggedTrackIndex === null) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  const target = Number(row.dataset.index);
  if (target === draggedTrackIndex) return;
  const rect = row.getBoundingClientRect();
  const after = event.clientY > rect.top + rect.height / 2;
  clearTrackDropMarks(row);
  row.classList.toggle('drop-before', !after);
  row.classList.toggle('drop-after', after);
});

list.addEventListener('dragleave', event => {
  // Уход курсора на кнопку удаления — не уход со строки.
  if (event.relatedTarget && event.target.closest('.track')?.contains(event.relatedTarget)) return;
  clearTrackDropMarks(null);
});

list.addEventListener('drop', event => {
  const row = event.target.closest('.track');
  clearTrackDropMarks(null);
  if (!row || draggedTrackIndex === null) return;
  event.preventDefault();
  const target = Number(row.dataset.index);
  if (target === draggedTrackIndex) return;
  const rect = row.getBoundingClientRect();
  const placeAfter = event.clientY > rect.top + rect.height / 2;
  reorderTracks(draggedTrackIndex, target, placeAfter);
});

list.addEventListener('dragend', () => {
  for (const row of list.querySelectorAll('.track.dragging')) row.classList.remove('dragging');
  clearTrackDropMarks(null);
  draggedTrackIndex = null;
});

// Меняет порядок в модели, таблицах и в базе. Выбранный трек следует за собой:
// иначе после перестановки играл бы другой трек. В виде плейлиста порядок
// сохраняется в его составе, а не в библиотеке: сами треки не движутся.
async function reorderTracks(from, to, placeAfter) {
  const view = visibleTracks();
  if (from === to || from < 0 || to < 0 || from >= view.length || to >= view.length) return;
  const movedId = view[from].id;
  // Индекс цели ищется уже после удаления: если та была ниже перемещаемого,
  // удаление сдвинуло её на одну позицию вверх. Без этого трек, поднятый
  // вверх, вставал на целую строку выше места броска.
  const targetAfterRemoval = to < from ? to : to - 1;
  const insertAt = placeAfter ? targetAfterRemoval + 1 : targetAfterRemoval;
  const playlist = activePlaylist();
  if (playlist) {
    // Позиции видимого списка и trackIds совпадают: оба упорядочены одинаково.
    const [moved] = playlist.trackIds.splice(from, 1);
    playlist.trackIds.splice(Math.max(0, insertAt), 0, moved);
  } else {
    const [moved] = tracks.splice(from, 1);
    tracks.splice(Math.max(0, insertAt), 0, moved);
  }
  current = visibleTracks().findIndex(track => track.id === movedId);
  renderTracks();
  try {
    const result = playlist
      ? await window.hdab.setPlaylistTracks(playlist.id, playlist.trackIds)
      : await window.hdab.reorderLibraryTracks(tracks.map(track => track.id));
    if (!result?.ok) throw new Error(t('reorderTracksRejected'));
  } catch (error) {
    // База — источник правды: при сбое записи возвращаем её порядок.
    console.error('Unable to reorder tracks:', error);
    await showAppAlert(() => t('reorderTracksFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
    await restoreLibrary();
  }
}

async function playIndex(index) {
  const view = visibleTracks();
  if (index < 0 || index >= view.length) return;
  if (view[index].available === false) {
    setPlayerSubtitle('fileMoved');
    return;
  }
  current = index;
  audio.src = view[index].url;
  document.getElementById('track-name').textContent = view[index].name;
  setPlayerSubtitle(view[index].extractedFromVideo ? 'audioExtractedSubtitle' : 'localLibrarySubtitle');
  renderTracks();
  try {
    await audio.play();
    setPlayButtonState(true);
  } catch (error) {
    setPlayButtonState(false);
    setPlayerSubtitle(error?.name === 'NotSupportedError' ? 'noSupportedAudio' : 'playbackFailed');
    console.error(`Unable to play ${view[index].name}:`, error);
  }
}

playBtn.addEventListener('click', async () => {
  if (current < 0 && visibleTracks().length) return playIndex(0);
  if (audio.paused) {
    try {
      await audio.play();
      setPlayButtonState(true);
    } catch (error) {
      setPlayButtonState(false);
      setPlayerSubtitle('resumeFailed');
      console.error('Unable to resume local playback:', error);
    }
  } else {
    audio.pause();
    setPlayButtonState(false);
  }
});

document.getElementById('prev').addEventListener('click', () => playIndex(Math.max(0, current - 1)));
document.getElementById('next').addEventListener('click', () => playIndex(Math.min(visibleTracks().length - 1, current + 1)));

audio.addEventListener('ended', () => {
  if (current < visibleTracks().length - 1) playIndex(current + 1);
  else setPlayButtonState(false);
});

audio.addEventListener('timeupdate', () => {
  document.getElementById('current-time').textContent = fmt(audio.currentTime);
  document.getElementById('duration').textContent = fmt(audio.duration);
  document.getElementById('seek').value = audio.duration ? audio.currentTime / audio.duration * 1000 : 0;
});

document.getElementById('seek').addEventListener('input', event => {
  if (audio.duration) audio.currentTime = audio.duration * event.target.value / 1000;
});

volumeControl.addEventListener('input', event => {
  setMasterVolume(event.target.value);
  const value = document.getElementById('volume-value');
  if (value) value.textContent = `${Math.round(Number(event.target.value) * 100)}%`;
});
const initialVolumeLabel = document.getElementById('volume-value');
if (initialVolumeLabel) initialVolumeLabel.textContent = `${Math.round(Number(volumeControl.value) * 100)}%`;
setMasterVolume(volumeControl.value);

function updateNavHighlight() {
  document.querySelectorAll('.nav').forEach(item => {
    const active = item.dataset.tab === activeSection;
    item.classList.toggle('active', active);
  });
  for (const tab of browserTabs) {
    if (!tab.selectButton) continue;
    const active = activeSection === 'browser' && tab.id === activeBrowserTabId;
    tab.navItem.classList.toggle('active', active);
    tab.selectButton.setAttribute('aria-current', active ? 'page' : 'false');
  }
}

function navigateToTab(tab) {
  if (!['local', 'browser', 'settings'].includes(tab)) return;
  if (tab === 'settings' && activeSection !== 'settings') setDiscordConnectionMode('auto');
  activeSection = tab;
  document.querySelectorAll('main .panel').forEach(panel => panel.classList.add('hidden'));
  document.getElementById(`${tab}-panel`).classList.remove('hidden');
  // Панель локального плеера нужна только в Library: на других вкладках она отнимала место.
  playerBar.classList.toggle('hidden', tab !== 'local');
  updateNavHighlight();
}

document.querySelectorAll('[data-tab]').forEach(button => {
  button.addEventListener('click', () => {
    // Пункт «Браузер» просто открывает панель: вкладки не создаются.
    navigateToTab(button.dataset.tab);
  });
});

newBrowserTabButton.addEventListener('click', () => {
  const tab = createBrowserTab();
  if (!tab) return;
  selectBrowserTab(tab.id);
  browserUrlInput.focus();
  browserUrlInput.select();
});

document.getElementById('browser-form').addEventListener('submit', async event => {
  event.preventDefault();
  const tab = getActiveBrowserTab();
  if (!tab) return;
  let url = browserUrlInput.value.trim();
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(t('onlyHttp'));
    // До первого dom-ready методы webview недоступны, поэтому у только что
    // созданной вкладки адрес задаётся атрибутом src.
    if (tab.domReady) await tab.view.loadURL(parsed.toString());
    else tab.view.setAttribute('src', parsed.toString());
  } catch (error) {
    console.error('Browser navigation failed:', error);
    setBrowserAudioStatusKey('browserNavigationFailed', { error: i18n.runtimeMessage(error.message || String(error)) }, tab);
  }
});

// Загрузка видео из строки в шапке: ссылка → yt-dlp → папка Загрузок.
// Прогресс приходит событиями от главного процесса.
const ytdlpUrlInput = document.getElementById('ytdlp-url');
const ytdlpDownloadButton = document.getElementById('ytdlp-download');
const ytdlpStatus = document.getElementById('ytdlp-status');
const ytdlpButtonLabel = ytdlpDownloadButton.querySelector('span[data-i18n="ytdlpDownload"]');
let ytdlpBusy = false;

// Статус загрузки показывается прямо на кнопке. Рядом с кнопкой текста нет,
// а скрытый <p> остаётся только для скринридера и подробностей ошибки.
function setYtdlpButtonKey(key, args = {}) {
  const label = t(key, args);
  if (ytdlpButtonLabel) ytdlpButtonLabel.textContent = label;
  ytdlpDownloadButton.title = label;
  ytdlpDownloadButton.setAttribute('aria-label', label);
}

function setYtdlpStatusKey(key, args = {}) {
  ytdlpStatus.textContent = t(key, args);
}

// После «Готово»/«Ошибка» возвращаем исходный текст кнопки, как только
// пользователь снова начинает работать с полем ссылки.
function resetYtdlpButtonIfIdle() {
  if (ytdlpBusy) return;
  setYtdlpButtonKey('ytdlpDownload');
  ytdlpStatus.textContent = '';
}

// Любое следующее взаимодействие с полем ссылки возвращает кнопке обычный вид.
ytdlpUrlInput.addEventListener('focus', resetYtdlpButtonIfIdle);
ytdlpUrlInput.addEventListener('click', resetYtdlpButtonIfIdle);
ytdlpUrlInput.addEventListener('input', resetYtdlpButtonIfIdle);

document.getElementById('ytdlp-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (ytdlpBusy) return;
  const url = ytdlpUrlInput.value.trim();
  if (!url) {
    setYtdlpButtonKey('ytdlpButtonEmpty');
    setYtdlpStatusKey('ytdlpButtonEmpty');
    ytdlpUrlInput.focus();
    return;
  }
  ytdlpBusy = true;
  ytdlpDownloadButton.disabled = true;
  setYtdlpButtonKey('ytdlpButtonStarting');
  setYtdlpStatusKey('ytdlpButtonStarting');
  try {
    const result = await window.hdab.downloadVideo(url);
    if (result?.ok) {
      // В статус — только имя файла: полный путь до Загрузок известен.
      
      setYtdlpButtonKey('ytdlpButtonDone');
      setYtdlpStatusKey('ytdlpButtonDone');
    } else {
      setYtdlpButtonKey('ytdlpButtonError');
      setYtdlpStatusKey('ytdlpFailed', { error: result?.message || '' });
    }
  } catch (error) {
    console.error('Video download failed:', error);
    setYtdlpButtonKey('ytdlpButtonError');
    setYtdlpStatusKey('ytdlpFailed', { error: i18n.runtimeMessage(error.message || String(error)) });
  } finally {
    ytdlpBusy = false;
    ytdlpDownloadButton.disabled = false;
  }
});

// События прогресса: тот же URL скачивается одним вызовом, поэтому дополняем
// строку статуса, не трогая поле ввода.
window.hdab.onYtDlpProgress(payload => {
  if (payload.phase === 'progress') {
    // Остаток времени показываем только когда yt-dlp его прислал: локализуем
    // целиком строку, а не склеиваем русские слова в JS.
    setYtdlpButtonKey('ytdlpButtonProgress', { percent: payload.percent });
    setYtdlpStatusKey('ytdlpButtonProgress', { percent: payload.percent });
  } else if (payload.phase === 'merging') {
    setYtdlpButtonKey('ytdlpButtonMerging');
    setYtdlpStatusKey('ytdlpButtonMerging');
  } else if (payload.phase === 'error') {
    setYtdlpButtonKey('ytdlpButtonError');
    setYtdlpStatusKey('ytdlpFailed', { error: payload.message || '' });
  }
});

window.hdab.onUpdateStatus(state => {
  updatesState = state || { components: {} };
  renderUpdates();
});

document.getElementById('updates-check').addEventListener('click', async () => {
  const checkButton = document.getElementById('updates-check');
  checkButton.disabled = true;
  try {
    updatesState = await window.hdab.checkUpdates();
  } catch (error) {
    console.error('Component update check failed:', error);
    await showAppAlert(() => t('updatesCheckFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
  } finally {
    renderUpdates();
    checkButton.disabled = false;
  }
});

(async () => {
  try {
    updatesState = await window.hdab.getUpdatesState();
  } catch (error) {
    console.error('Unable to load component update state:', error);
  }
  renderUpdates();
})();

async function restoreDiscordSettings() {
  const tokenInput = document.getElementById('bot-token');
  const connectButton = document.getElementById('connect');
  connectButton.disabled = true;

  try {
    const saved = await window.hdab.loadDiscordSettings();
    if (saved?.found && saved.ok && saved.hasToken) {
      savedDiscordTokenExists = true;
      tokenInput.value = '';
      tokenInput.placeholder = t('savedTokenPlaceholder');
      // Сервер и канал из профиля не восстанавливаем: прямой ввод ID —
      // аварийный путь, подставлять в него старое подключение нельзя.
      setDiscordMessageRaw('');
    } else if (saved?.found && !saved.ok) {
      // Код даёт переведённый текст; сырое сообщение — запасной путь.
      if (saved.code) setDiscordMessageKey(saved.code, {});
      else setDiscordMessageRaw(saved.message || t('profileReadFailed'));
    } else {
      tokenInput.placeholder = t('tokenPlaceholder');
    }
  } catch (error) {
    console.error('Unable to load saved Discord settings:', error);
    setDiscordMessageKey('settingsLoadFailed', { error: i18n.runtimeMessage(error.message || String(error)) });
  } finally {
    connectButton.disabled = false;
  }
}

async function loadAndApplySavedLanguage() {
  try {
    const saved = await window.hdab.loadUiLanguage();
    i18n.setLanguage(saved?.language === 'en' ? 'en' : 'ru');
  } catch (error) {
    console.error('Unable to load saved interface language:', error);
    i18n.setLanguage('ru');
  }
  refreshDynamicText();
}

const languageReadyPromise = loadAndApplySavedLanguage();
document.getElementById('language-switch').addEventListener('click', async event => {
  const button = event.target.closest('[data-language]');
  if (!button) return;
  await languageReadyPromise;
  const nextLanguage = button.dataset.language;
  i18n.setLanguage(nextLanguage);
  refreshDynamicText();
  try {
    await window.hdab.saveUiLanguage(nextLanguage);
  } catch (error) {
    console.error('Unable to save interface language:', error);
    await showAppAlert(() => t('languageSaveFailed'));
  }
});

libraryReadyPromise = (async () => {
  await languageReadyPromise;
  await restoreDiscordSettings();
  await restoreLibrary();
})();

document.getElementById('guild-select').addEventListener('change', () => {
  const guildSelect = document.getElementById('guild-select');
  const guild = discoveredGuilds.find(entry => entry.id === guildSelect.value) || null;
  renderChannelOptions(guild);
});

for (const mode of ['auto', 'manual']) {
  document.getElementById(`connection-mode-${mode}`).addEventListener('click', () => {
    setDiscordConnectionMode(mode);
  });
}

let discordDiscoveryRevision = 0;
document.getElementById('bot-token').addEventListener('input', () => {
  discordDiscoveryRevision += 1;
  discoveredGuilds = [];
  renderGuildOptions();
  discoveryStatusState = { kind: 'empty' };
  renderDiscoveryStatus();
});

document.getElementById('discover-guilds').addEventListener('click', async () => {
  if (discoveryPending) return;
  const button = document.getElementById('discover-guilds');
  const revision = discordDiscoveryRevision;
  discoveryPending = true;
  button.disabled = true;
  setDiscoveryStatusKey('discoveringGuilds');

  try {
    const result = await window.hdab.discoverDiscordGuilds({
      token: document.getElementById('bot-token').value
    });
    if (revision !== discordDiscoveryRevision) return;
    if (!result?.ok) {
      setDiscoveryStatusRaw(result?.message || t('discordConnectFailed'));
      return;
    }

    discoveredGuilds = Array.isArray(result.guilds) ? result.guilds : [];
    renderGuildOptions(discoveredGuilds);
    if (!discoveredGuilds.length) {
      setDiscoveryStatusRaw(result.message || t('discoveryEmpty'));
      return;
    }
    const channelCount = discoveredGuilds.reduce((sum, guild) =>
      sum + guild.channels.filter(channel => channel.available === true).length, 0);
    setDiscoveryStatusKey('discoveryLoaded', {
      guilds: discoveredGuilds.length,
      channels: channelCount
    });
  } catch (error) {
    if (revision !== discordDiscoveryRevision) return;
    console.error('Discord discovery failed:', error);
    setDiscoveryStatusKey('discordDiscoveryFailed', {
      error: i18n.runtimeMessage(error.message || String(error))
    });
  } finally {
    discoveryPending = false;
    button.disabled = false;
  }
});

document.getElementById('connect').addEventListener('click', async () => {
  const operation = ++discordUiOperation;
  const connectButton = document.getElementById('connect');
  connectButton.disabled = true;

  try {
    // В автоматическом режиме поля ID скрыты, поэтому общая просьба «заполни
    // ID» была бы тупиком: сначала сервер и канал выбираются из списков.
    const ids = discordConnectionIds();
    if (!ids.guildId || !ids.channelId) {
      if (discordConnectionMode === 'auto') {
        // Разные причины: серверы не загружены либо в выбранном сервере нет
        // доступного канала. Подсказка и фокус должны указывать на настоящую
        // причину, а не на кнопку загрузки.
        const serversLoaded = discoveredGuilds.length > 0;
        setDiscoveryStatusKey(serversLoaded ? 'channelSelectPlaceholder' : 'discoveryNotLoaded');
        document.getElementById(serversLoaded ? 'channel-select' : 'discover-guilds').focus();
      } else {
        setDiscordMessageKey('fillServerChannel');
      }
      return;
    }
    const result = await window.hdab.connectDiscord({
      connectionMode: discordConnectionMode,
      token: document.getElementById('bot-token').value,
      ...ids
    });
    if (operation !== discordUiOperation || result.cancelled) return;
    // A verified profile is only cleared from the field after the token was
    // actually written to secure storage. Otherwise the user keeps the value
    // for a retry.
    if (result.saved) {
      savedDiscordTokenExists = true;
      const tokenInput = document.getElementById('bot-token');
      tokenInput.value = '';
      tokenInput.placeholder = t('savedTokenPlaceholder');
    }
    if (result.ok) {
      setConnectionStatus('connected');
      // Успешное подключение сбрасывает сообщение: остаются только ошибки и
      // несанкционированные отключения бота. Исключение — неудачное сохранение
      // профиля, это ошибка.
      if (result.code === 'connectedButNotSaved') {
        setDiscordMessageKey(result.code, result.args || {});
      } else {
        setDiscordMessageRaw('');
      }
    } else {
      setConnectionStatus('error');
      if (result.code && result.code !== 'discordConnectFailedDetail') {
        setDiscordMessageKey(result.code, result.args || {});
      } else {
        setDiscordMessageKey('connectionFailed', {
          error: i18n.runtimeMessage(result.message || t('discordConnectFailed'))
        });
      }
    }
  } catch (error) {
    if (operation !== discordUiOperation) return;
    console.error('Discord connection failed:', error);
    setConnectionStatus('error');
    setDiscordMessageKey('connectionFailed', { error: i18n.runtimeMessage(error.message || String(error)) });
  } finally {
    if (operation === discordUiOperation) connectButton.disabled = false;
  }
});

document.getElementById('disconnect').addEventListener('click', async () => {
  const operation = ++discordUiOperation;
  const connectButton = document.getElementById('connect');
  const disconnectButton = document.getElementById('disconnect');
  connectButton.disabled = true;
  disconnectButton.disabled = true;
  try {
    await window.hdab.disconnectDiscord();
    if (operation === discordUiOperation) setDiscordMessageRaw('');
  } catch (error) {
    if (operation !== discordUiOperation) return;
    console.error('Discord disconnect failed:', error);
    setDiscordMessageKey('disconnectionFailed', { error: i18n.runtimeMessage(error.message || String(error)) });
  } finally {
    if (operation === discordUiOperation) {
      connectButton.disabled = false;
      disconnectButton.disabled = false;
    }
  }
});

window.hdab.onDiscordStatus(({ status, message, code, args }) => {
  setConnectionStatus(status);
  // Успешное подключение к каналу сбрасывает сообщение — в том числе после
  // восстановления связи. Исключение: неудачное сохранение профиля публикуется
  // с тем же статусом, но является ошибкой и должно остаться в строке.
  if (status === 'connected') {
    if (code !== 'connectedButNotSaved') setDiscordMessageRaw('');
    return;
  }
  // В строку сообщений попадают только ошибки и несанкционированные
  // отключения/перенос бота. Обычные статусы подключения показывает индикатор
  // слева внизу.
  if (status !== 'error') return;
  if (code) setDiscordMessageKey(code, args || {});
  else if (message) setDiscordMessageRaw(message);
});

// Apply the default Russian localization immediately; saved language replaces
// it as soon as the preference row has been read from SQLite.
i18n.setLanguage('ru');
refreshDynamicText();
// Изначально вкладок нет: панель браузера показывает подсказку.
updateBrowserEmptyState();

// Версия приложения приходит из package.json через main-процесс: разметка
// держит только понятное значение до ответа. Никаких вычислений от источника
// сборки — версию меняет владелец проекта явно, под релиз.
const PLATFORM_LABELS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
function formatAppVersion(info) {
  const version = String(info?.version || '').trim();
  const platform = PLATFORM_LABELS[info?.platform] || String(info?.platform || '').trim();
  return [version, platform].filter(Boolean).join(' · ');
}
function renderAppVersion(info) {
  const badge = document.getElementById('app-version');
  if (badge) badge.textContent = formatAppVersion(info);
}
window.hdab.loadAppInfo()
  .then(renderAppVersion)
  .catch(error => console.error('Unable to read the application version:', error));
