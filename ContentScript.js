/* global chrome */
(function () {
  'use strict';

  if (window.autoPauseContentInjected) return false;
  window.autoPauseContentInjected = true;

  if (
    window === window.top &&
    !window.opener &&
    location.protocol === 'about:'
  ) {
    window.autoPauseContentState = 3;
    return false;
  }

  var Targets = new WeakSet();

  var NoShadowElements = new WeakSet();

  var Elements = new Map();

  var MicTracks = new Map();

  var PendingMicTracks = new Map();

  var hasMic = false;

  var AudioContexts = new Map();

  var DisabledDetached = new Set();

  var getRootNode = Node.prototype.getRootNode;

  var localNameGetter = window.Element
    ? Object.getOwnPropertyDescriptor(Element.prototype, 'localName')?.get
    : null;
  var hasNativeShadowGetter =
    typeof window.Element !== 'undefined' &&
    'openOrClosedShadowRoot' in Element.prototype;
  var isUnsupportedMainWorld =
    location.protocol === 'https:' &&
    (location.hostname === 'netflix.com' ||
      location.hostname?.endsWith('.netflix.com'));
  var SHADOW_HOST_TAGS = new Set([
    'article',
    'aside',
    'blockquote',
    'body',
    'div',
    'footer',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'header',
    'main',
    'nav',
    'p',
    'section',
    'span'
  ]);

  function canHostShadow(e) {
    if (!localNameGetter) return true;
    try {
      const tag = localNameGetter.call(e);
      return (
        typeof tag === 'string' &&
        (SHADOW_HOST_TAGS.has(tag) || tag.includes('-'))
      );
    } catch {
      return false;
    }
  }

  var messageDataGetter = window.MessageEvent
    ? Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data')?.get
    : null;
  var dispatchEventFn = EventTarget.prototype.dispatchEvent;

  var disabled = false;
  var lastShortMediaAt = 0;
  window.autoPauseContentState = 1;

  function disableSelf() {
    if (disabled) return;
    disabled = true;
    window.autoPauseContentState = 2;
    DisabledDetached.clear();
    Elements.forEach((data, e) => {
      if (
        !pruneDead(e) &&
        !e.paused &&
        !data.wasPlaying &&
        getRootNode.call(e) !== e.ownerDocument
      ) {
        DisabledDetached.add(e);
        const drop = () => DisabledDetached.delete(e);
        e.addEventListener('pause', drop, {once: true, passive: true});
        e.addEventListener('emptied', drop, {once: true, passive: true});
      }
    });
    for (const [e, data] of [...Elements]) {
      detachMedia(e, data, true);
    }
    resume(false);
    Elements.clear();
    hasMic = false;
    AudioContexts.forEach((data) => {
      data.active = false;
    });
  }

  function randomPiPToken() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Pair a newly opened documentPictureInPicture window with its opener tab at document_start before any page listener can exist.
  if (window.opener && window === window.top) {
    const pipPairController = new AbortController();
    window.addEventListener(
      'autopauseextension-pip',
      (event) => {
        if (!isDocumentPiP()) return;
        event.stopImmediatePropagation();
        pipPairController.abort();
        if (disabled) return;
        const token = messageDataGetter?.call(event);
        if (typeof token === 'string' && token.length === 32) {
          send('documentPiPWindow', token);
        }
      },
      {
        capture: true,
        passive: true,
        signal: pipPairController.signal
      }
    );
  }

  if (window === window.top && window.documentPictureInPicture)
    documentPictureInPicture.addEventListener(
      'enter',
      (event) => {
        if (disabled) return;
        if (event.isTrusted && event instanceof DocumentPictureInPictureEvent) {
          const token = randomPiPToken();
          send('documentPiPOpener', token);
          dispatchEventFn.call(
            event.window,
            new MessageEvent('autopauseextension-pip', {data: token})
          );
          const pipDoc = event.window.document;
          // Track media in the top documentPictureInPicture window from the opener tab.
          addListener(pipDoc);
          // WindowScript in the documentPictureInPicture window hands its detached/shadow media to the opener.
          event.window.addEventListener(
            'autopauseextension-media',
            onMediaHandoff,
            {
              capture: true,
              passive: true
            }
          );
          event.window.addEventListener(
            'autopauseextension-shadow',
            onShadowHandoff,
            {
              capture: true,
              passive: true
            }
          );
          event.window.addEventListener(
            'autopauseextension-mic',
            onMicHandoff,
            {
              capture: true,
              passive: true
            }
          );
          event.window.addEventListener(
            'autopauseextension-webaudio',
            onWebAudioHandoff,
            {
              capture: true,
              passive: true
            }
          );
          event.window.addEventListener(
            'pagehide',
            () => {
              // Give the page's pagehide handlers and browser window teardown time to finish; pruneDead() guards the gap.
              setTimeout(() => {
                if (disabled) return;
                let removed = false;
                Elements.forEach((data, e) => {
                  if (isDeadMedia(e)) {
                    detachMedia(e, data, false);
                    removed = true;
                  }
                });
                AudioContexts.forEach((data, ctx) => {
                  if (pruneDeadAudioCtx(ctx) && data.active) removed = true;
                });
                syncMic();
                if (removed && !isPlaying()) send('pause');
              }, 100);
            },
            {passive: true}
          );
        }
      },
      {capture: true}
    );

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'disable') {
      disableSelf();
      return;
    }
    if (message.type === 'ping') {
      if (!disabled) send('pong', '', undefined, false);
      return;
    }
    if (disabled) {
      if (message.type !== 'enable') return;
      disabled = false;
      window.autoPauseContentState = 1;
      sendResponse('true');
    } else if (message.type === 'enable') {
      return;
    }
    // Top-level documentPictureInPicture media is tracked by the opener; subframes inside PiP handle messages normally.
    if (isDocumentPiP()) {
      if (message.type === 'documentPiP') sendResponse('true');
      return;
    }
    // Shadow media started without play() (e.g. autoplay) while the tab was already audible isn't tracked yet.
    if (
      [
        'toggleFastPlayback',
        'Rewind',
        'Forward',
        'next',
        'previous',
        'pause',
        'pauseOther'
      ].includes(message.type)
    )
      checkShadow(document);
    switch (message.type) {
      case 'visiblePopup':
        if (!visiblePopup()) break;
        sendResponse('true');
        break;
      case 'toggleFastPlayback':
        toggleRate();
        break;
      case 'Rewind':
        Rewind();
        break;
      case 'Forward':
        Forward();
        break;
      case 'allowplayback':
        resume(false);
        break;
      case 'next':
        next();
        break;
      case 'previous':
        previous();
        break;
      case 'pause':
        pause();
        break;
      case 'play':
        // When there's media already playing, tell the background script.
        if (isPlaying()) send('play', '', undefined, false);
        resume(true);
        break;
      case 'audible':
        if (!hasAudibleMediaElement()) {
          checkDOM(document);
          if (!hasAudibleMediaElement()) checkShadow(document);
        }
        Elements.forEach((data, e) => {
          if (
            !data.wasPlaying &&
            !isPaused(e) &&
            !isMuted(e) &&
            validMedia(e)
          ) {
            onPlay(e, false);
          }
        });
        if (
          message.body === true ||
          (message.body === 'ignoreshort' &&
            Date.now() - lastShortMediaAt >= 2500)
        ) {
          activateWebAudio();
        }
        break;
      case 'inaudible':
        deactivateSilentWebAudio();
        break;
      case 'hidden':
        checkVisibility();
        break;
      case 'isplaying':
        if (!isPlaying()) break;
        sendResponse('true');
        break;
      case 'hasMic':
        syncMic();
        if (!hasMic) break;
        sendResponse('true');
        break;
      case 'syncMic':
        syncMic();
        if (hasMic) send('micStart', '', undefined, true);
        break;
      case 'pauseOther':
        pauseOther(message.body);
        break;
      case 'enable':
      case 'new': {
        if (DisabledDetached.size > 0) {
          for (const e of DisabledDetached) {
            if (!isPaused(e) && validMedia(e)) addMedia(e);
          }
          DisabledDetached.clear();
        }
        checkShadow(document);
        checkDOM(document);
        Elements.forEach((data, e) => {
          if (!isPaused(e) && validMedia(e)) onPlay(e, false);
        });
        notifyRunningWebAudio();
        const prevMic = hasMic;
        if (PendingMicTracks.size > 0) {
          for (const [t, win] of PendingMicTracks) {
            PendingMicTracks.delete(t);
            verifyMicTrack(t, win, false);
          }
        }
        syncMic(false);
        if (prevMic && hasMic) send('micStart', '', undefined, false);
        break;
      }
    }
  });

  function hasAudibleMediaElement() {
    for (const [e, data] of Elements) {
      if (!data.wasPlaying && !isPaused(e) && !isMuted(e)) return true;
    }
    return false;
  }

  function hasPlayingTrackedItem() {
    for (const [e, data] of Elements) {
      if ((data.wasPlaying ? !e.paused : !isPaused(e)) && !isMuted(e))
        return true;
    }
    for (const [ctx, data] of AudioContexts) {
      if (pruneDeadAudioCtx(ctx)) continue;
      if (
        data.active &&
        (data.wasPlaying || getAudioCtxState(ctx, data.win) === 'running')
      )
        return true;
    }
    return false;
  }

  function isPlaying() {
    if (hasPlayingTrackedItem()) return true;
    checkShadow(document);
    return hasPlayingTrackedItem();
  }

  function isPaused(e) {
    if (pruneDead(e)) return true;
    return e.paused || e.playbackRate === 0;
  }

  function next() {
    Elements.forEach((data, e) => {
      if (isPaused(e)) return;
      if (isFinite(e.duration)) {
        e.currentTime = e.duration;
      } else if (e.seekable?.length > 0) {
        // Live stream: go to the live edge.
        e.currentTime = e.seekable.end(e.seekable.length - 1);
      }
    });
  }

  function previous() {
    Elements.forEach((data, e) => {
      if (isPaused(e)) return;
      // Go to start of media
      e.currentTime = 0;
    });
  }

  // Controlled by global fast forward shortcut
  function toggleRate() {
    Elements.forEach((data, e) => {
      if (isPaused(e)) return;
      if (e.playbackRate > 1) {
        e.playbackRate = 1;
      } else {
        e.playbackRate = 2;
      }
    });
  }

  function pauseOther(id) {
    Elements.forEach((data, e) => {
      if (pruneDead(e) || e.paused || isMuted(e)) return;
      if (data.id !== id) e.pause();
    });
  }

  // Controlled by global rewind shortcut
  function Rewind() {
    Elements.forEach((data, e) => {
      if (isPaused(e)) return;
      e.currentTime -= 30;
    });
  }

  // Controlled by global forward shortcut
  function Forward() {
    Elements.forEach((data, e) => {
      if (isPaused(e)) return;
      if (isFinite(e.duration)) {
        e.currentTime = Math.min(e.currentTime + 30, e.duration);
      } else if (e.seekable?.length > 0) {
        e.currentTime = Math.min(
          e.currentTime + 30,
          e.seekable.end(e.seekable.length - 1)
        );
      } else {
        e.currentTime += 30;
      }
    });
  }

  function onPlay(e, activation = false) {
    let data = Elements.get(e);
    if (!data || isPaused(e)) return;
    const act = Boolean(activation);
    const muted = isMuted(e);
    data.lastMuted = muted;
    if (muted) {
      send('playMuted', '', undefined, false);
      return;
    }
    // If duration is unknown, wait for metadata before reporting to background.
    // This lets the background correctly identify short media (e.g. notification sounds).
    if (isNaN(e.duration)) {
      let sent = false;
      const sendOnce = () => {
        if (sent) return;
        sent = true;
        if (Elements.get(e) === data && !isPaused(e) && !isMuted(e)) {
          data.lastMuted = false;
          if (isFinite(e.duration) && e.duration > 0 && e.duration < 3) {
            lastShortMediaAt = Date.now();
          }
          send('play', data.id, e.duration, act);
        }
      };
      e.addEventListener('durationchange', sendOnce, {
        once: true,
        signal: data.controller.signal
      });
      setTimeout(sendOnce, 500);
      return;
    }
    if (isFinite(e.duration) && e.duration > 0 && e.duration < 3) {
      lastShortMediaAt = Date.now();
    }
    send('play', data.id, e.duration, act);
  }

  // Cross-realm brand check: the native getter throws unless e is a real HTMLMediaElement (from any realm).
  var pausedGetter = Object.getOwnPropertyDescriptor(
    HTMLMediaElement.prototype,
    'paused'
  ).get;

  var relatedTargetGetter = window.MouseEvent
    ? Object.getOwnPropertyDescriptor(MouseEvent.prototype, 'relatedTarget')
        ?.get
    : null;
  var trackKindGetter = window.MediaStreamTrack
    ? Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'kind')?.get
    : null;
  var trackStateGetter = window.MediaStreamTrack
    ? Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'readyState')
        ?.get
    : null;
  var trackGetSettings = window.MediaStreamTrack?.prototype?.getSettings;
  var mediaDevicesObj = navigator.mediaDevices;
  var enumerateDevicesFn = window.MediaDevices?.prototype?.enumerateDevices;

  var audioCtxProto = (
    window.BaseAudioContext ||
    window.AudioContext ||
    window.webkitAudioContext
  )?.prototype;
  var audioCtxStateGetter = audioCtxProto
    ? Object.getOwnPropertyDescriptor(audioCtxProto, 'state')?.get
    : null;
  var realAudioCtxProto = (window.AudioContext || window.webkitAudioContext)
    ?.prototype;
  var audioCtxSuspend = realAudioCtxProto?.suspend || audioCtxProto?.suspend;
  var audioCtxResume = realAudioCtxProto?.resume || audioCtxProto?.resume;
  var audioCtxLatencyGetter = realAudioCtxProto
    ? Object.getOwnPropertyDescriptor(realAudioCtxProto, 'baseLatency')?.get
    : null;

  function isMediaElement(e) {
    try {
      pausedGetter.call(e);
      return true;
    } catch {
      return false;
    }
  }

  function isAudioTrack(t) {
    try {
      return trackKindGetter?.call(t) === 'audio';
    } catch {
      return false;
    }
  }

  function isLiveAudioTrack(t, win) {
    try {
      if (win?.closed) return false;
      return isAudioTrack(t) && trackStateGetter?.call(t) === 'live';
    } catch {
      return false;
    }
  }

  function isAudioContext(ctx) {
    if (isDocumentPiP()) return false;
    try {
      return (
        typeof audioCtxStateGetter?.call(ctx) === 'string' &&
        typeof audioCtxLatencyGetter?.call(ctx) === 'number'
      );
    } catch {
      return false;
    }
  }

  function getAudioCtxState(ctx, win) {
    try {
      if (win?.closed) return 'closed';
      return audioCtxStateGetter?.call(ctx) ?? null;
    } catch {
      return null;
    }
  }

  function pruneDeadAudioCtx(ctx) {
    const data = AudioContexts.get(ctx);
    const st = getAudioCtxState(ctx, data?.win);
    if (st && st !== 'closed') return false;
    try {
      data?.controller?.abort();
    } catch {}
    AudioContexts.delete(ctx);
    return true;
  }

  function isDocumentPiP() {
    try {
      return opener.documentPictureInPicture.window === window;
    } catch {
      return false;
    }
  }

  function isDeadMedia(e) {
    try {
      return !e.ownerDocument?.defaultView;
    } catch {
      return true;
    }
  }

  function pruneDead(e) {
    if (!isDeadMedia(e)) return false;
    const data = Elements.get(e);
    if (data) finishDetached(data);
    Elements.delete(e);
    return true;
  }

  function validMedia(e) {
    // documentPictureInPicture window.top media is tracked by the opener.
    if (isDocumentPiP()) return false;

    return isMediaElement(e);
  }

  function addListener(src) {
    if (Targets.has(src)) return;
    Targets.add(src);
    // On media play event
    src.addEventListener(
      'play',
      function (event) {
        if (disabled) return;
        const target = event.srcElement;
        if (validMedia(target)) {
          addMedia(target);
          const data = Elements.get(target);
          if (data) {
            data.pauseSeq++;
            if (data.wasPlaying) {
              normalPlayback(target, target.playbackRate === 0);
            }
          }
          onPlay(target, navigator.userActivation.isActive);
        }
      },
      {
        capture: true,
        passive: true
      }
    );
  }

  function isMuted(e) {
    if (pruneDead(e)) return true;
    if (e.muted) return true;
    if (Elements.has(e)) {
      let data = Elements.get(e);
      if (data.wasPlaying) {
        return data.wasVolume === 0;
      }
    }
    return e.volume === 0;
  }

  function addMedia(src) {
    if (Elements.has(src)) return;

    let mediaID = '';
    try {
      mediaID = crypto.randomUUID();
    } catch {
      // On insecure websites we can't have an ID :(
    }

    let controller = new AbortController();
    let data = {
      id: mediaID,
      controller,
      detached: false,
      internalTimer: null,
      clampTimer: null,
      clampingVolume: false,
      lastMuted: isMuted(src),
      wasMuted: src.muted,
      volumeSeq: 0,
      pauseSeq: 0,
      internalVolumeChanges: 0,
      internalRateChanges: 0
    };
    Elements.set(src, data);

    src.addEventListener(
      'volumechange',
      async (event) => {
        const target = event.srcElement;
        if (data.internalVolumeChanges > 0) {
          const muteChangedWhilePaused =
            data.wasPlaying &&
            !disabled &&
            !data.detached &&
            validMedia(target) &&
            target.muted !== data.wasMuted;
          if (!muteChangedWhilePaused) {
            data.internalVolumeChanges--;
            event.stopImmediatePropagation();
            if (data.internalVolumeChanges === 0 && data.clampTimer === null) {
              data.clampingVolume = false;
            }
            if (
              data.internalVolumeChanges === 0 &&
              data.internalRateChanges === 0
            ) {
              clearInternalTimer(data);
              if (data.detached) finishDetached(data);
            }
            return;
          }
        }
        if (disabled || data.detached) return;
        if (Elements.get(target) !== data || !validMedia(target)) return;
        const activation = navigator.userActivation.isActive;
        if (data.wasPlaying) {
          const muteToggled = target.muted !== data.wasMuted;
          data.wasMuted = target.muted;
          if (target.volume !== 0) {
            data.clampingVolume = false;
            clearClampTimer(data);
            data.wasVolume = target.volume;
            queueMicrotask(() => {
              if (
                !disabled &&
                !data.detached &&
                data.wasPlaying &&
                Elements.get(target) === data &&
                !data.controller.signal.aborted &&
                target.volume !== 0
              ) {
                setInternalVolume(target, data, 0);
              }
            });
          } else if (!muteToggled) {
            if (data.clampingVolume) {
              event.stopImmediatePropagation();
              return;
            }
            data.wasVolume = 0;
          }
          const muted = isMuted(target);
          if (muted === data.lastMuted) return;
          const seq = ++data.volumeSeq;
          if (muted) {
            await sleep(200);
            if (
              disabled ||
              data.detached ||
              seq !== data.volumeSeq ||
              Elements.get(target) !== data ||
              !validMedia(target) ||
              !data.wasPlaying ||
              !isMuted(target)
            )
              return;
            data.lastMuted = true;
            send('playMuted', '', undefined, false);
          } else {
            data.lastMuted = false;
            send('play', data.id, target.duration, activation);
          }
          return;
        }
        if (isPaused(target)) return;
        const muted = isMuted(target);
        if (muted === data.lastMuted) return;
        const seq = ++data.volumeSeq;
        if (muted) {
          await sleep(200);
          if (
            disabled ||
            data.detached ||
            seq !== data.volumeSeq ||
            Elements.get(target) !== data ||
            !validMedia(target) ||
            isPaused(target)
          )
            return;
        }
        onPlay(target, activation);
      },
      {
        signal: controller.signal,
        capture: true,
        passive: true
      }
    );

    const handlePauseEvent = (event) => {
      if (disabled || data.detached) return;
      onPause(event.srcElement, data);
    };

    for (const type of ['pause', 'abort', 'emptied']) {
      src.addEventListener(type, handlePauseEvent, {
        signal: controller.signal,
        capture: true,
        passive: true
      });
    }

    // Don't tell the media, please.
    src.addEventListener(
      'ratechange',
      function (event) {
        const target = event.srcElement;
        if (validMedia(target)) {
          if (data.internalRateChanges > 0) {
            data.internalRateChanges--;
            event.stopImmediatePropagation();
            if (
              data.internalVolumeChanges === 0 &&
              data.internalRateChanges === 0
            ) {
              clearInternalTimer(data);
              if (data.detached) finishDetached(data);
            }
            return;
          }
          if (disabled || data.detached) return;
          if (data.wasPlaying) {
            if (target.playbackRate === 0) {
              event.stopImmediatePropagation();
            } else {
              data.wasPlaybackRate = target.playbackRate;
              queueMicrotask(() => {
                if (
                  !disabled &&
                  !data.detached &&
                  data.wasPlaying &&
                  Elements.get(target) === data &&
                  !data.controller.signal.aborted &&
                  target.playbackRate !== 0
                ) {
                  setInternalRate(target, data, 0);
                }
              });
            }
            return;
          }
          if (!isPaused(target)) {
            onPlay(target, navigator.userActivation.isActive);
          }
        }
      },
      {
        signal: controller.signal,
        capture: true
      }
    );
  }

  addListener(document);

  // WindowScript hands over detached and shadow root media (e.g. new Audio().play()) via relatedTarget, no DOM changes needed.
  // Security: The event can be dispatched by the website, the brand check ensures only real media is tracked.
  function onMediaHandoff(event) {
    const e = relatedTargetGetter?.call(event);
    if (validMedia(e)) {
      event.stopImmediatePropagation();
      addListener(e);
    }
  }

  function syncMic(activation) {
    if (disabled) return;
    for (const [t, win] of MicTracks) {
      if (!isLiveAudioTrack(t, win)) MicTracks.delete(t);
    }
    const active = MicTracks.size > 0;
    if (active !== hasMic) {
      hasMic = active;
      send(active ? 'micStart' : 'micStop', '', undefined, activation);
    }
  }

  async function verifyMicTrack(t, win, activation) {
    if (!isLiveAudioTrack(t, win) || MicTracks.has(t)) {
      syncMic();
      return;
    }
    let deviceId;
    try {
      deviceId = trackGetSettings?.call(t)?.deviceId;
    } catch {}
    if (
      typeof deviceId !== 'string' ||
      deviceId.length === 0 ||
      !mediaDevicesObj ||
      !enumerateDevicesFn
    )
      return;
    try {
      const devices = await enumerateDevicesFn.call(mediaDevicesObj);
      if (
        !devices.some((d) => d.kind === 'audioinput' && d.deviceId === deviceId)
      )
        return;
    } catch {
      return;
    }
    if (!isLiveAudioTrack(t, win) || MicTracks.has(t)) {
      syncMic();
      return;
    }
    MicTracks.set(t, win);
    t.addEventListener('ended', () => syncMic(), {once: true, passive: true});
    if (!disabled) syncMic(activation);
  }

  function onMicHandoff(event) {
    if (isDocumentPiP()) return;
    const t = relatedTargetGetter?.call(event);
    if (!isAudioTrack(t)) return;
    event.stopImmediatePropagation();
    const win = event.currentTarget;
    if (disabled) {
      for (const [pt, pw] of PendingMicTracks) {
        if (!isLiveAudioTrack(pt, pw)) PendingMicTracks.delete(pt);
      }
      if (isLiveAudioTrack(t, win) && !MicTracks.has(t)) {
        PendingMicTracks.set(t, win);
      }
      return;
    }
    verifyMicTrack(t, win, navigator.userActivation.isActive);
  }

  function syncAudioContext(ctx, data, ev) {
    if (disabled) return;
    const nextState = getAudioCtxState(ctx, data.win);
    if (!nextState || nextState === 'closed') {
      data.controller.abort();
      AudioContexts.delete(ctx);
      if (data.active && !isPlaying()) send('pause', '', undefined, false);
    } else if (nextState === 'suspended') {
      if (data.wasPlaying || data.suspending > 0) {
        ev?.stopImmediatePropagation();
      } else if (data.active) {
        data.active = false;
        if (!isPlaying()) send('pause', '', undefined, false);
      }
    } else if (nextState === 'running') {
      if (data.wasPlaying || data.active) {
        const fromResume = data.wasPlaying;
        data.wasPlaying = false;
        data.active = true;
        send(
          'play',
          '',
          undefined,
          fromResume ? false : navigator.userActivation.isActive
        );
      } else if (!hasAudibleMediaElement()) {
        send('webaudio', '', undefined, false);
      }
    }
  }

  function onWebAudioHandoff(event) {
    const ctx = relatedTargetGetter?.call(event);
    if (!isAudioContext(ctx)) return;
    event.stopImmediatePropagation();
    if (AudioContexts.has(ctx)) return;
    const win = event.currentTarget;
    const st = getAudioCtxState(ctx, win);
    if (!st || st === 'closed') return;
    const controller = new AbortController();
    const data = {
      active: false,
      wasPlaying: false,
      suspending: 0,
      controller,
      win
    };
    AudioContexts.set(ctx, data);
    ctx.addEventListener(
      'statechange',
      (ev) => {
        syncAudioContext(ctx, data, ev);
      },
      {signal: controller.signal, capture: true}
    );
    if (!disabled && st === 'running' && !hasAudibleMediaElement()) {
      send('webaudio', '', undefined, false);
    }
  }

  function notifyRunningWebAudio() {
    if (hasAudibleMediaElement()) return;
    for (const [ctx, data] of AudioContexts) {
      if (pruneDeadAudioCtx(ctx)) continue;
      if (getAudioCtxState(ctx, data.win) === 'running') {
        send('webaudio', '', undefined, false);
        return;
      }
    }
  }

  function activateWebAudio() {
    if (hasAudibleMediaElement()) return;
    let activated = false;
    AudioContexts.forEach((data, ctx) => {
      if (pruneDeadAudioCtx(ctx)) return;
      if (getAudioCtxState(ctx, data.win) === 'running') {
        data.active = true;
        activated = true;
      }
    });
    if (activated) send('play', '', undefined, false);
  }

  function deactivateSilentWebAudio() {
    let changed = false;
    AudioContexts.forEach((data, ctx) => {
      if (pruneDeadAudioCtx(ctx)) return;
      if (data.active && !data.wasPlaying && data.suspending === 0) {
        data.active = false;
        changed = true;
      }
    });
    if (changed && !isPlaying()) send('pause', '', undefined, false);
  }

  function onShadowHandoff(event) {
    if (isDocumentPiP()) return;
    const host = relatedTargetGetter?.call(event);
    if (!host || !canHostShadow(host)) return;
    event.stopImmediatePropagation();
    NoShadowElements.delete(host);
    const shadowDOM = shadow(host);
    if (shadowDOM === null) return;
    addListener(shadowDOM);
    if (!disabled) {
      for (const m of shadowDOM.querySelectorAll('audio, video')) {
        if (!isPaused(m) && validMedia(m)) {
          addMedia(m);
          onPlay(m, navigator.userActivation.isActive);
        }
      }
    }
  }

  window.addEventListener('autopauseextension-media', onMediaHandoff, {
    capture: true,
    passive: true
  });

  window.addEventListener('autopauseextension-shadow', onShadowHandoff, {
    capture: true,
    passive: true
  });

  window.addEventListener('autopauseextension-mic', onMicHandoff, {
    capture: true,
    passive: true
  });

  window.addEventListener('autopauseextension-webaudio', onWebAudioHandoff, {
    capture: true,
    passive: true
  });

  async function onPause(src, data) {
    const seq = ++data.pauseSeq;
    await sleep(200);
    if (
      disabled ||
      data.detached ||
      seq !== data.pauseSeq ||
      Elements.get(src) !== data ||
      !validMedia(src) ||
      !src.paused
    )
      return;
    detachMedia(src, data, false);
    // Check if all elements have paused.
    if (!isPlaying()) {
      send('pause', '', undefined, false);
    }
  }

  function clearClampTimer(data) {
    if (data.clampTimer !== null) {
      clearTimeout(data.clampTimer);
      data.clampTimer = null;
    }
  }

  function clearInternalTimer(data) {
    if (data.internalTimer !== null) {
      clearTimeout(data.internalTimer);
      data.internalTimer = null;
    }
  }

  function armInternalTimer(data) {
    clearInternalTimer(data);
    data.internalTimer = setTimeout(() => {
      data.internalTimer = null;
      data.internalVolumeChanges = 0;
      data.internalRateChanges = 0;
      data.clampingVolume = false;
      clearClampTimer(data);
      if (data.detached) finishDetached(data);
    }, 250);
  }

  function setInternalVolume(e, data, vol) {
    const prev = e.volume;
    e.volume = vol;
    if (e.volume !== prev && !data.controller.signal.aborted) {
      data.internalVolumeChanges++;
      armInternalTimer(data);
      clearClampTimer(data);
      if (vol === 0 && data.wasPlaying && !data.detached) {
        data.clampingVolume = true;
        data.clampTimer = setTimeout(() => {
          data.clampTimer = null;
          if (data.internalVolumeChanges === 0) {
            data.clampingVolume = false;
          }
        }, 0);
      } else {
        data.clampingVolume = false;
      }
    }
  }

  function setInternalRate(e, data, rate) {
    const prev = e.playbackRate;
    e.playbackRate = rate;
    if (e.playbackRate !== prev && !data.controller.signal.aborted) {
      data.internalRateChanges++;
      armInternalTimer(data);
    }
  }

  function finishDetached(data) {
    clearInternalTimer(data);
    clearClampTimer(data);
    data.clampingVolume = false;
    try {
      data.controller?.abort();
    } catch {}
  }

  function detachMedia(e, data, pauseFirst = false) {
    data.detached = true;
    const dead = isDeadMedia(e);
    try {
      if (pauseFirst && data.wasPlaying && !dead) e.pause();
      normalPlayback(e);
    } catch {}
    Elements.delete(e);
    if (
      dead ||
      (data.internalVolumeChanges === 0 && data.internalRateChanges === 0)
    ) {
      finishDetached(data);
    } else if (data.internalTimer === null) {
      armInternalTimer(data);
    }
  }

  function normalPlayback(src, restoreRate = true) {
    let data = Elements.get(src);
    if (data?.wasPlaying) {
      data.wasPlaying = false;
      data.clampingVolume = false;
      clearClampTimer(data);
      if (src.volume !== data.wasVolume) {
        setInternalVolume(src, data, data.wasVolume);
      }
      if (restoreRate && src.playbackRate !== data.wasPlaybackRate) {
        setInternalRate(src, data, data.wasPlaybackRate);
      }
    }
  }

  function pauseElement(e, data) {
    // If media attempts to play when it should be paused, don't change its old values.
    if (!data.wasPlaying) {
      data.wasVolume = e.volume;
      data.wasPlaybackRate = e.playbackRate;
      data.wasMuted = e.muted;
    }
    // Rate and volume change events will stopImmediatePropagation.
    data.wasPlaying = true;
    if (e.playbackRate !== 0) {
      setInternalRate(e, data, 0);
    }
    if (e.volume !== 0) {
      setInternalVolume(e, data, 0);
    }
    Elements.set(e, data);
  }

  async function pause() {
    Elements.forEach((data, e) => {
      if (isPaused(e)) return;
      pauseElement(e, data);
    });
    AudioContexts.forEach((data, ctx) => {
      if (pruneDeadAudioCtx(ctx) || !data.active) return;
      if (getAudioCtxState(ctx, data.win) === 'running') {
        data.wasPlaying = true;
        data.suspending++;
        Promise.resolve(audioCtxSuspend?.call(ctx))
          .catch(() => {})
          .finally(() => {
            setTimeout(() => {
              if (data.suspending > 0) data.suspending--;
            }, 0);
          });
      }
    });
  }

  async function resume(shouldPlay) {
    Elements.forEach((data, e) => {
      if (!data.wasPlaying || pruneDead(e)) return;
      // Pause foreground media normally.
      if (shouldPlay === false) e.pause();
      normalPlayback(e);
    });
    AudioContexts.forEach((data, ctx) => {
      if (!data.wasPlaying || pruneDeadAudioCtx(ctx)) return;
      data.wasPlaying = false;
      if (shouldPlay === false) {
        data.active = false;
        const wasSuspending = data.suspending > 0;
        data.suspending = 0;
        if (!wasSuspending || getAudioCtxState(ctx, data.win) === 'suspended') {
          try {
            dispatchEventFn.call(ctx, new data.win.Event('statechange'));
          } catch {}
        }
        return;
      }
      Promise.resolve(audioCtxResume?.call(ctx)).catch(() => {});
    });
  }

  // Pure discovery: finds playing shadow media without re-emitting play for already-tracked elements.
  function checkShadow(DOM = document, onDiscovered = null) {
    // If we are checking this document, also check documentPictureInPicture.
    if (
      DOM === document &&
      window.documentPictureInPicture &&
      documentPictureInPicture.window
    )
      checkShadow(documentPictureInPicture.window.document, onDiscovered);
    for (const e of DOM.querySelectorAll('*')) {
      if (NoShadowElements.has(e)) continue;
      if (!canHostShadow(e)) {
        NoShadowElements.add(e);
        continue;
      }
      let shadowDOM = shadow(e);
      if (shadowDOM !== null) {
        checkShadow(shadowDOM, onDiscovered);
        addListener(shadowDOM);
        for (const m of shadowDOM.querySelectorAll('audio, video')) {
          if (!isPaused(m) && validMedia(m)) {
            const isNew = !Elements.has(m);
            addMedia(m);
            if (isNew && onDiscovered) onDiscovered(m);
          }
        }
      } else if (!isUnsupportedMainWorld) {
        NoShadowElements.add(e);
      }
    }
  }

  function checkDOM(DOM = document) {
    if (
      DOM === document &&
      window.documentPictureInPicture &&
      documentPictureInPicture.window
    ) {
      addListener(documentPictureInPicture.window.document);
      checkDOM(documentPictureInPicture.window.document);
    }
    for (const e of DOM.querySelectorAll('audio, video')) {
      if (!isPaused(e)) {
        if (validMedia(e)) {
          addMedia(e);
        }
      }
    }
  }

  function send(message, body = '', duration, activation = false) {
    if (disabled) return;
    const msg = {
      type: message,
      body: body,
      userActivation: Boolean(activation)
    };
    if (duration !== undefined) msg.duration = duration;
    chrome.runtime.sendMessage(msg)?.catch?.(() => {});
  }

  window.addEventListener(
    'pagehide',
    () => {
      if (disabled || isDocumentPiP()) return;
      if (hasMic) {
        hasMic = false;
        MicTracks.clear();
        send('micStop', '', undefined, false);
      }
      let hasActiveAudioCtx = false;
      for (const [, data] of AudioContexts) {
        if (data.active || data.wasPlaying) {
          hasActiveAudioCtx = true;
          break;
        }
      }
      if (Elements.size > 0 || hasActiveAudioCtx) {
        send('pause', '', undefined, false);
      }
    },
    {
      passive: true
    }
  );

  function visiblePopup() {
    if (window.documentPictureInPicture) {
      if (documentPictureInPicture.window !== null) return true;
    }
    return (
      document.visibilityState !== 'hidden' || document.pictureInPictureElement
    );
  }

  function checkVisibility() {
    if (disabled || isDocumentPiP()) return;
    if (!visiblePopup()) {
      let foundMutedShadow = false;
      checkShadow(document, (m) => {
        if (isMuted(m)) foundMutedShadow = true;
      });
      if (foundMutedShadow) send('playMuted', '', undefined, false);
      if (Elements.size > 0) send('hidden', '', undefined, false);
    }
  }

  window.addEventListener('visibilitychange', checkVisibility, {
    capture: true,
    passive: true
  });

  function shadow(e) {
    try {
      return hasNativeShadowGetter
        ? e.openOrClosedShadowRoot
        : chrome.dom.openOrClosedShadowRoot(e);
    } catch {
      return null;
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  return true;
})();
