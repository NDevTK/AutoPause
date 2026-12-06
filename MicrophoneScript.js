// Security: Code here is exposed to the website (opt-in via pauseonmic option).
// Hand active microphone audio tracks to the content script without changing the DOM.
(function () {
  'use strict';

  if (window.autoPauseMicrophoneInjected) return;
  window.autoPauseMicrophoneInjected = true;

  if (
    window === window.top &&
    !window.opener &&
    window.location?.protocol === 'about:'
  )
    return;

  if (!window.MediaDevices || !window.MediaStreamTrack) return;

  const NativeMediaStreamTrack = window.MediaStreamTrack;
  const dispatchEvent = window.EventTarget.prototype.dispatchEvent;
  const NativeMouseEvent = window.MouseEvent;
  const trackKindGetter = Object.getOwnPropertyDescriptor(
    NativeMediaStreamTrack.prototype,
    'kind'
  )?.get;
  const trackStateGetter = Object.getOwnPropertyDescriptor(
    NativeMediaStreamTrack.prototype,
    'readyState'
  )?.get;
  const getAudioTracks = window.MediaStream?.prototype?.getAudioTracks;
  const PromiseResolve = Promise.resolve.bind(Promise);
  const promiseThen = Promise.prototype.then;

  const tracked = new WeakSet();

  function notify(track) {
    try {
      dispatchEvent.call(
        window,
        new NativeMouseEvent('autopauseextension-mic', {relatedTarget: track})
      );
    } catch {
      // Extension errors should not affect the API.
    }
  }

  function trackAudio(track) {
    if (
      !(track instanceof NativeMediaStreamTrack) ||
      trackKindGetter?.call(track) !== 'audio'
    )
      return;
    if (tracked.has(track)) return;
    tracked.add(track);
    notify(track);
  }

  const getUserMedia = window.MediaDevices.prototype.getUserMedia;
  if (typeof getUserMedia === 'function') {
    window.MediaDevices.prototype.getUserMedia = function () {
      const promise = getUserMedia.apply(this, arguments);
      try {
        promiseThen.call(
          PromiseResolve(promise),
          (stream) => {
            try {
              const tracks = getAudioTracks
                ? getAudioTracks.call(stream)
                : stream?.getAudioTracks?.();
              if (tracks) {
                for (let i = 0; i < tracks.length; i++) {
                  const track = tracks[i];
                  if (trackStateGetter?.call(track) === 'live')
                    trackAudio(track);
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

  const stop = NativeMediaStreamTrack.prototype.stop;
  if (typeof stop === 'function') {
    NativeMediaStreamTrack.prototype.stop = function () {
      const result = stop.apply(this, arguments);
      try {
        if (tracked.has(this)) notify(this);
      } catch {}
      return result;
    };
  }

  const clone = NativeMediaStreamTrack.prototype.clone;
  if (typeof clone === 'function') {
    NativeMediaStreamTrack.prototype.clone = function () {
      const cloned = clone.apply(this, arguments);
      try {
        if (tracked.has(this) && trackStateGetter?.call(cloned) === 'live') {
          trackAudio(cloned);
        }
      } catch {}
      return cloned;
    };
  }
})();
