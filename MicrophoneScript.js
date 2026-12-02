// Security: Code here is exposed to the website (opt-in via pauseonmic option).
// Hand active microphone audio tracks to the content script without changing the DOM.
(function () {
  'use strict';

  if (window.autoPauseMicrophoneInjected) return;
  window.autoPauseMicrophoneInjected = true;

  if (!window.MediaDevices || !window.MediaStreamTrack) return;

  const tracked = new WeakSet();

  function notify(track) {
    try {
      window.dispatchEvent(
        new MouseEvent('autopauseextension-mic', {relatedTarget: track})
      );
    } catch {
      // Extension errors should not affect the API.
    }
  }

  function trackAudio(track) {
    if (!(track instanceof MediaStreamTrack) || track.kind !== 'audio') return;
    if (tracked.has(track)) return;
    tracked.add(track);
    notify(track);
  }

  const getUserMedia = window.MediaDevices.prototype.getUserMedia;
  if (typeof getUserMedia === 'function') {
    window.MediaDevices.prototype.getUserMedia = function () {
      const promise = getUserMedia.apply(this, arguments);
      try {
        Promise.resolve(promise).then(
          (stream) => {
            try {
              if (stream && typeof stream.getAudioTracks === 'function') {
                for (const track of stream.getAudioTracks()) {
                  if (track.readyState === 'live') trackAudio(track);
                }
              }
            } catch {}
          },
          () => {}
        );
      } catch {}
      return promise;
    };
  }

  const stop = window.MediaStreamTrack.prototype.stop;
  if (typeof stop === 'function') {
    window.MediaStreamTrack.prototype.stop = function () {
      const result = stop.apply(this, arguments);
      try {
        if (tracked.has(this)) notify(this);
      } catch {}
      return result;
    };
  }

  const clone = window.MediaStreamTrack.prototype.clone;
  if (typeof clone === 'function') {
    window.MediaStreamTrack.prototype.clone = function () {
      const cloned = clone.apply(this, arguments);
      try {
        if (tracked.has(this) && cloned?.readyState === 'live') {
          trackAudio(cloned);
        }
      } catch {}
      return cloned;
    };
  }
})();
