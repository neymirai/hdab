const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('hdab', {
  pickFiles: () => ipcRenderer.invoke('files:pick'),
  loadLibrary: () => ipcRenderer.invoke('library:load'),
  removeLibraryTrack: trackId => ipcRenderer.invoke('library:remove', trackId),
  reorderLibraryTracks: orderedIds => ipcRenderer.invoke('library:reorder', orderedIds),
  loadPlaylists: () => ipcRenderer.invoke('playlists:load'),
  createPlaylist: name => ipcRenderer.invoke('playlists:create', name),
  renamePlaylist: (playlistId, name) => ipcRenderer.invoke('playlists:rename', playlistId, name),
  deletePlaylist: playlistId => ipcRenderer.invoke('playlists:delete', playlistId),
  setPlaylistTracks: (playlistId, trackIds) =>
    ipcRenderer.invoke('playlists:set-tracks', playlistId, trackIds),
  importDroppedFiles: files => {
    const filePaths = Array.from(files || []).map(file => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    }).filter(Boolean);
    return ipcRenderer.invoke('files:import-dropped', filePaths);
  },
  onImportProgress: callback => {
    ipcRenderer.on('files:import-progress', (_event, progress) => callback(progress));
  },
  loadUiLanguage: () => ipcRenderer.invoke('app-language:load'),
  saveUiLanguage: language => ipcRenderer.invoke('app-language:save', language),
  loadAppInfo: () => ipcRenderer.invoke('app:info'),
  loadDiscordSettings: () => ipcRenderer.invoke('discord:settings:load'),
  discoverDiscordGuilds: details => ipcRenderer.invoke('discord:discover', details),
  connectDiscord: details => ipcRenderer.invoke('discord:connect', details),
  disconnectDiscord: () => ipcRenderer.invoke('discord:disconnect'),
  startBrowserAudioCapture: (webContentsId, gain) =>
    ipcRenderer.invoke('audio-capture:start-browser', webContentsId, gain),
  stopBrowserAudioCapture: webContentsId =>
    ipcRenderer.invoke('audio-capture:stop-browser', webContentsId),
  setBrowserAudioVolume: value =>
    ipcRenderer.invoke('audio-capture:set-browser-volume', value),
  downloadVideo: url => ipcRenderer.invoke('ytdlp:download', url),
  getUpdatesState: () => ipcRenderer.invoke('updates:state'),
  checkUpdates: () => ipcRenderer.invoke('updates:check'),
  setLocalAudioPlaying: playing =>
    ipcRenderer.send('local-audio:playing', Boolean(playing)),
  onCaptureSourceEnded: callback => {
    ipcRenderer.on('audio-capture:source-ended', (_event, id) => callback(id));
  },
  onCaptureSourceRestored: callback => {
    ipcRenderer.on('audio-capture:source-restored', (_event, id) => callback(id));
  },
  onDiscordStatus: callback => {
    ipcRenderer.on('discord:status', (_event, payload) => callback(payload));
  },
  onYtDlpProgress: callback => {
    ipcRenderer.on('ytdlp:progress', (_event, payload) => callback(payload));
  },
  onUpdateStatus: callback => {
    ipcRenderer.on('updates:status', (_event, payload) => callback(payload));
  }
});
