// Плеер локальной библиотеки: воспроизведение, очередь, режимы и перемотка.
// Модуль не знает, откуда берётся список треков и как рисуется таблица:
// зависимости приходят из renderer.js, а индекс играющего трека (current)
// остаётся в renderer.js — его читают библиотека и перетаскивание.
(function () {
  'use strict';

  function createPlayer({
    audio, playBtn, controls, t,
    fmt, nextTrackIndex, prevTrackIndex,
    visibleTracks, renderTracks,
    setPlayButtonState, setPlayerSubtitle,
    getCurrent, setCurrent
  }) {
    // Генерация play-запроса: быстрый двойной клик (или spam prev/next)
    // порождает два playIndex подряд, и установка нового audio.src обрывает
    // play() первого с AbortError. Без токена catch устаревшего запроса
    // исполнялся бы уже после свежего и затирал корректную кнопку/подзаголовок
    // ложной ошибкой.
    let playRequestToken = 0;
    // Режимы очереди: shuffle выбирает случайный трек, отличный от текущего;
    // repeat: 'off' — остановиться в конце, 'all' — сначала списка, 'one' —
    // повтор текущего трека (для кнопки «дальше» ведёт себя как 'off').
    let shuffleEnabled = false;
    let repeatMode = 'off';

    async function playIndex(index) {
      const view = visibleTracks();
      if (index < 0 || index >= view.length) return;
      if (view[index].available === false) {
        setPlayerSubtitle('fileMoved');
        return;
      }
      const token = ++playRequestToken;
      setCurrent(index);
      audio.src = view[index].url;
      controls.trackName.textContent = view[index].name;
      setPlayerSubtitle(view[index].extractedFromVideo ? 'audioExtractedSubtitle' : 'localLibrarySubtitle');
      renderTracks();
      try {
        await audio.play();
        // К этому моменту мог стартовать более свежий запрос: он владеет UI.
        if (token !== playRequestToken) return;
        setPlayButtonState(true);
      } catch (error) {
        // AbortError от обрыва новым src — не ошибка пользователя: свежий
        // запрос уже рисует своё состояние, трогать UI не надо.
        if (token !== playRequestToken) return;
        setPlayButtonState(false);
        setPlayerSubtitle(error?.name === 'NotSupportedError' ? 'noSupportedAudio' : 'playbackFailed');
        console.error(`Unable to play ${view[index].name}:`, error);
      }
    }

    function nextPlayableIndex(view) {
      const current = getCurrent();
      const indices = [];
      for (let index = 0; index < view.length; index++) {
        if (view[index].available !== false || index === current) indices.push(index);
      }
      const position = indices.indexOf(current);
      if (position >= 0 && view[current].available === false) {
        indices.splice(position, 1);
        if (shuffleEnabled) return indices[Math.floor(Math.random() * indices.length)] ?? -1;
        return indices[position] ?? (repeatMode === 'all' ? indices[0] : -1) ?? -1;
      }
      const next = nextTrackIndex(position, indices.length, { shuffle: shuffleEnabled, repeat: repeatMode });
      return indices[next] ?? -1;
    }

    // Кнопки режима очереди: shuffle — «следовать случайно», repeat
    // переключается по кругу: выкл → весь плейлист → текущий трек → выкл.
    function updateModeButtons() {
      controls.shuffle.classList.toggle('active', shuffleEnabled);
      controls.shuffle.setAttribute('aria-pressed', String(shuffleEnabled));
      controls.repeat.classList.toggle('active', repeatMode !== 'off');
      controls.repeat.setAttribute('aria-pressed', String(repeatMode !== 'off'));
      controls.repeatBadge.hidden = repeatMode !== 'one';
      const repeatKey = repeatMode === 'off' ? 'repeat' : repeatMode === 'all' ? 'repeatAll' : 'repeatOne';
      const label = t(repeatKey);
      controls.repeat.title = label;
      controls.repeat.setAttribute('aria-label', label);
    }

    function bindEvents() {
      playBtn.addEventListener('click', async () => {
        if (getCurrent() < 0 && visibleTracks().length) return playIndex(0);
        if (audio.paused) {
          try {
            await audio.play();
            setPlayButtonState(true);
          } catch (error) {
            // AbortError — play() оборван параллельным playIndex (новый src):
            // UI уже владеет свежий запрос, ложный resumeFailed не нужен.
            if (error?.name === 'AbortError') return;
            setPlayButtonState(false);
            setPlayerSubtitle('resumeFailed');
            console.error('Unable to resume local playback:', error);
          }
        } else {
          audio.pause();
          setPlayButtonState(false);
        }
      });

      controls.prev.addEventListener('click', () => {
        const view = visibleTracks();
        const next = prevTrackIndex(getCurrent(), view.length, repeatMode);
        if (next >= 0) playIndex(next);
      });

      controls.next.addEventListener('click', () => {
        const view = visibleTracks();
        const next = nextPlayableIndex(view);
        if (next >= 0) playIndex(next);
      });

      controls.shuffle.addEventListener('click', () => {
        shuffleEnabled = !shuffleEnabled;
        updateModeButtons();
      });

      controls.repeat.addEventListener('click', () => {
        repeatMode = repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off';
        updateModeButtons();
      });

      audio.addEventListener('ended', () => {
        const view = visibleTracks();
        const current = getCurrent();
        // Повтор одного трека: перемотка в начало без смены источника.
        if (repeatMode === 'one' && current >= 0 && current < view.length) {
          const token = ++playRequestToken;
          audio.currentTime = 0;
          audio.play().catch(error => {
            if (token !== playRequestToken || error?.name === 'AbortError') return;
            setPlayButtonState(false);
            console.error('Unable to repeat the current track:', error);
          });
          return;
        }
        const next = nextPlayableIndex(view);
        if (next >= 0) playIndex(next);
        else setPlayButtonState(false);
      });

      audio.addEventListener('timeupdate', () => {
        controls.currentTime.textContent = fmt(audio.currentTime);
        controls.duration.textContent = fmt(audio.duration);
        controls.seek.value = audio.duration ? audio.currentTime / audio.duration * 1000 : 0;
      });

      controls.seek.addEventListener('input', event => {
        if (audio.duration) audio.currentTime = audio.duration * event.target.value / 1000;
      });
    }

    return {
      playIndex,
      nextPlayableIndex,
      updateModeButtons,
      bindEvents,
      get shuffleEnabled() { return shuffleEnabled; },
      get repeatMode() { return repeatMode; }
    };
  }

  window.hdabRendererPlayer = { createPlayer };
})();
