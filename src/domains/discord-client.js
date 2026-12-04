/**
 * Домен Discord-клиента.
 *
 * Владеет сессией дискорда и её токенами, очередью операций (вход и
 * подключение не пересекаются), отменой и загрузкой списка серверов для
 * панели настроек. Голос и статусы живут в discord-voice.
 */

const { Client, GatewayIntentBits, ChannelType, PermissionFlagsBits } = require('discord.js');
const { discordConnectError } = require('./errors.js');
const { loadDiscordProfile, saveDiscordProfile } = require('./settings.js');
const { DISCORD_DISCOVERY_TIMEOUT_MS } = require('../constants.js');

// --- Состояние сессии ---
let discordClient = null;
// Токен, которым аутентифицирован конкретный клиент: discord.js хранит его во
// внутреннем поле client.token, поэтому полагаться на него нельзя.
const discordClientTokens = new WeakMap();
function rememberDiscordClientToken(client, token) {
  if (client) discordClientTokens.set(client, cleanDiscordToken(token));
}
function discordClientToken(client) {
  return client ? (discordClientTokens.get(client) || '') : '';
}

// Снимает текущий клиент и закрывает его соединение. Ожидание не используется:
// destroy() может ждать закрытия websocket, а событие терминальное.
function detachDiscordClient() {
  const client = discordClient;
  discordClient = null;
  if (!client || typeof client.destroy !== 'function') return;
  Promise.resolve()
    .then(() => client.destroy())
    .catch(() => {});
}

let discordGeneration = 0;
let discordOperationQueue = Promise.resolve();
let discordConnectController = null;

let discordDiscoveryController = null;


function queueDiscordOperation(operation) {
  const result = discordOperationQueue.then(operation);
  discordOperationQueue = result.catch(() => {});
  return result;
}

function cancelDiscordConnect() {
  discordGeneration += 1;
  if (discordConnectController) {
    const cancellation = new Error('Подключение к Discord отменено.');
    cancellation.code = 'discordConnectCancelled';
    discordConnectController.abort(cancellation);
    discordConnectController = null;
  }
  return discordGeneration;
}

function waitForDiscordOperation(operation, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => {
      if (signal.aborted) throw signal.reason;
      return operation();
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function cleanDiscordToken(value) {
  let token = String(value || '').trim();
  token = token.replace(/^["']|["']$/g, '').trim();
  if (/^bot\s+/i.test(token)) token = token.replace(/^bot\s+/i, '').trim();
  return token;
}


function discordTokenInvalidError() {
  return discordConnectError(
    'discordTokenInvalid',
    'Discord отклонил токен. Проверь, что скопирован токен бота, а не приложения.'
  );
}


// Ошибки REST дискорда приходят с числовым кодом и английским текстом. Наружу
// такие ошибки уходят только своими локализованными кодами: иначе интерфейс
// показывает сырой номер (429, 50001) вместо перевода.
const DISCORD_DISCOVERY_PASSTHROUGH_CODES = new Set([
  'discordDiscoveryCancelled',
  'discordDiscoveryTimeout',
  'provideToken',
  'discordTokenInvalid'
]);

function rethrowDiscordDiscoveryError(error) {
  const code = error?.code;
  if (typeof code === 'string' && DISCORD_DISCOVERY_PASSTHROUGH_CODES.has(code)) throw error;
  throw discordConnectError(
    'discordDiscoveryFailed',
    `Не удалось получить список серверов: ${error.message || error}`
  );
}


async function ensureDiscordPermissionRoles(guild, member, wait) {
  const complete = () => {
    const cache = guild.roles?.cache;
    const valid = id => cache?.get(id)?.permissions != null;
    return Boolean(member && Array.isArray(member._roles) && valid(guild.id) && member._roles.every(valid));
  };
  if (!complete() && typeof guild.roles?.fetch === 'function') {
    await wait(() => guild.roles.fetch());
  }
  if (!complete()) {
    throw discordConnectError(
      'discordLookupFailed',
      'Не удалось получить роли бота для проверки прав канала. Попробуй ещё раз.'
    );
  }
}


function abortDiscordDiscovery() {
  if (!discordDiscoveryController) return;
  const cancellation = discordConnectError('discordDiscoveryCancelled', 'Получение списка серверов отменено.');
  const controller = discordDiscoveryController;
  controller.abort(cancellation);
  return controller.cleanup;
}

// Reads the guild and voice channel list for the settings picker. It never
// writes the profile: only a successful voice connection may do that.

async function discoverDiscordGuilds(details = {}) {
  let token = cleanDiscordToken(details.token);
  const previousCleanup = abortDiscordDiscovery();
  const controller = new AbortController();
  let finishCleanup;
  controller.cleanup = new Promise(resolve => { finishCleanup = resolve; });
  discordDiscoveryController = controller;
  const { signal } = controller;
  const wait = operation => waitForDiscordOperation(operation, signal);
  let timeoutTimer = null;
  let temporaryClient = null;

  try {
    await wait(() => previousCleanup);
    timeoutTimer = setTimeout(() => {
      const timeout = discordConnectError(
        'discordDiscoveryTimeout',
        'Истекло время получения списка серверов (20 секунд).'
      );
      controller.abort(timeout);
    }, DISCORD_DISCOVERY_TIMEOUT_MS);

    if (!token) {
      const saved = await wait(() => loadDiscordProfile());
      if (!saved.ok || !saved.found || !saved.token) {
        throw discordConnectError(
          'provideToken',
          saved.message || 'Вставь токен бота или восстанови доступ к сохранённому токену.'
        );
      }
      token = cleanDiscordToken(saved.token);
    }

    // Reuse only the session authenticated with the requested token.
    let client = discordClient && discordClientToken(discordClient) === token
      ? discordClient
      : null;
    if (!client) {
      temporaryClient = new Client({
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
        rest: { timeout: 15_000, retries: 0 }
      });
      client = temporaryClient;
      try {
        await wait(() => temporaryClient.login(token));
        rememberDiscordClientToken(temporaryClient, token);
      } catch (error) {
        if (
          error?.code === 'TokenInvalid' ||
          error?.code === 'TokenMissing' ||
          /invalid token/i.test(String(error?.message || ''))
        ) {
          throw discordTokenInvalidError();
        }
        throw error;
      }
    }

    let guilds = [...client.guilds.cache.values()];
    if (!guilds.length) {
      try {
        const oauthGuilds = await wait(() => client.guilds.fetch());
        guilds = [];
        for (const oauthGuild of oauthGuilds.values()) {
          try {
            guilds.push(await wait(() => client.guilds.fetch(oauthGuild.id)));
          } catch (error) {
            if (signal.aborted) throw signal.reason;
            console.warn(`Could not fetch guild ${oauthGuild.id} for discovery:`, error);
          }
        }
      } catch (error) {
        rethrowDiscordDiscoveryError(error);
      }
    }

    const resultGuilds = [];
    for (const guild of guilds) {
      let channels = guild.channels?.cache;
      if (channels && !channels.size && typeof guild.channels?.fetch === 'function') {
        try {
          await wait(() => guild.channels.fetch());
          channels = guild.channels.cache;
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          console.warn(`Could not fetch channels for guild ${guild.id}:`, error);
        }
      }
      if (!channels) continue;

      let me = guild.members?.me || null;
      if (!me && typeof guild.members?.fetchMe === 'function') {
        try {
          me = await wait(() => guild.members.fetchMe());
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          console.warn(`Could not fetch the bot member for guild ${guild.id}:`, error);
        }
      }

      let rolesReady = false;
      try {
        await ensureDiscordPermissionRoles(guild, me, wait);
        rolesReady = true;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        console.warn(`Could not fetch permission roles for guild ${guild.id}:`, error);
      }

      const voiceChannels = [];
      for (const channel of channels.values()) {
        if (channel.type !== ChannelType.GuildVoice) continue;

        let permissions = null;
        let permissionsUnknown = !rolesReady;
        try {
          if (rolesReady && typeof channel.permissionsFor === 'function') {
            permissions = channel.permissionsFor(me);
          }
        } catch (error) {
          console.warn(`Could not compute permissions for channel ${channel.id}:`, error);
          permissionsUnknown = true;
        }
        const has = flag => Boolean(permissions && permissions.has(flag));
        const view = has(PermissionFlagsBits.ViewChannel);
        const connect = has(PermissionFlagsBits.Connect);
        const speak = has(PermissionFlagsBits.Speak);
        const full = channel.full === true;
        // Discord пускает в заполненный канал того, у кого есть право
        // перемещения участников, поэтому лимит учитываем только без него.
        const canBypassLimit = has(PermissionFlagsBits.MoveMembers);
        const reasons = [];
        // Непроверенные права — не отсутствие прав: иначе канал выглядит
        // навсегда недоступным из-за разовой ошибки запроса ролей.
        if (permissionsUnknown) reasons.push('permissionsUnknown');
        if (!view) reasons.push('noView');
        if (!connect) reasons.push('noConnect');
        if (!speak) reasons.push('noSpeak');
        if (full && !canBypassLimit) reasons.push('full');

        voiceChannels.push({
          id: channel.id,
          name: channel.name || channel.id,
          parentId: channel.parentId || '',
          parentName: channel.parent?.name || '',
          position: Number(channel.rawPosition) || 0,
          userLimit: Number(channel.userLimit) || 0,
          full,
          permissions: { view, connect, speak },
          available: reasons.length === 0,
          unavailableReasons: reasons
        });
      }
      voiceChannels.sort((a, b) => (a.position - b.position) || a.name.localeCompare(b.name));
      if (!voiceChannels.length) continue;
      resultGuilds.push({
        id: guild.id,
        name: guild.name || guild.id,
        channels: voiceChannels
      });
    }
    resultGuilds.sort((a, b) => a.name.localeCompare(b.name));

    // Токен подтверждён успешной загрузкой серверов — сохраняем его сразу,
    // не дожидаясь голосового подключения. Сервер и канал не пишем: ID в базу
    // не попадают, как и в connect-потоке.
    try {
      await saveDiscordProfile({
        token,
        botTag: client.user?.tag || client.user?.username || ''
      });
    } catch (error) {
      // Список серверов уже загружен: сбой записи не должен его отменять.
      console.warn('Discord servers loaded, but the token could not be saved:', error);
    }

    return {
      ok: true,
      guilds: resultGuilds,
      botTag: client.user?.tag || '',
      message: resultGuilds.length
        ? ''
        : 'Бот не добавлен ни на один сервер или на серверах нет голосовых каналов.'
    };
  } catch (error) {
    if (signal.aborted && signal.reason) throw signal.reason;
    rethrowDiscordDiscoveryError(error);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (temporaryClient) {
      try {
        await temporaryClient.destroy();
      } catch {}
    }
    finishCleanup();
    if (discordDiscoveryController === controller) discordDiscoveryController = null;
  }
}


// --- Экспорт ---
// Функции и состояние, которыми пользуется connect-путь и IPC-слой main.js.
module.exports = {
  cleanDiscordToken,
  discordTokenInvalidError,
  ensureDiscordPermissionRoles,
  discoverDiscordGuilds,
  abortDiscordDiscovery,
  queueDiscordOperation,
  cancelDiscordConnect,
  waitForDiscordOperation,
  rememberDiscordClientToken,
  discordClientToken,
  detachDiscordClient,
  rethrowDiscordDiscoveryError,
  DISCORD_DISCOVERY_PASSTHROUGH_CODES,
  getDiscordClient: () => discordClient,
  setDiscordClient: client => { discordClient = client; },
  getDiscordGeneration: () => discordGeneration,
  getDiscordConnectController: () => discordConnectController,
  setDiscordConnectController: controller => { discordConnectController = controller; }
};
