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

  var Elements = new Map();

  var MicTracks = new Map();

  var PendingMicTracks = new Map();

  var hasMic = false;

  var AudioContexts = new Map();

  var DisabledDetached = new Set();

  var getRootNode = Node.prototype.getRootNode;

  var messageDataGetter = window.MessageEvent
    ? Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data')?.get
    : null;
  var dispatchEventFn = EventTarget.prototype.dispatchEvent;

  var disabled = false;
  window.autoPauseContentState = 1;

  function matchesPattern(url, pattern) {
    if (typeof pattern !== 'string') return false;
    const protocol = url.protocol;
    if (pattern === '<all_urls>') {
      return (
        protocol === 'http:' ||
        protocol === 'https:' ||
        protocol === 'file:' ||
        protocol === 'ftp:'
      );
    }
    if (pattern === 'file:///*') return protocol === 'file:';
    const schemeSep = pattern.indexOf('://');
    if (schemeSep === -1 || !pattern.endsWith('/*')) return false;
    const scheme = pattern.slice(0, schemeSep).toLowerCase();
    if (
      scheme === '*'
        ? protocol !== 'http:' && protocol !== 'https:'
        : `${scheme}:` !== protocol
    ) {
      return false;
    }
    const authority = pattern.slice(schemeSep + 3, -2);
    let rawHost = authority;
    let port = null;
    if (authority.startsWith('[')) {
      const closeIdx = authority.indexOf(']');
      if (closeIdx === -1) return false;
      rawHost = authority.slice(0, closeIdx + 1);
      if (authority.length > closeIdx + 1) {
        if (authority[closeIdx + 1] !== ':') return false;
        port = authority.slice(closeIdx + 2);
      }
    } else {
      const colonIdx = authority.indexOf(':');
      if (colonIdx !== -1) {
        rawHost = authority.slice(0, colonIdx);
        port = authority.slice(colonIdx + 1);
      }
    }
    if (port !== null && port !== '*') {
      const effectivePort =
        url.port ||
        (protocol === 'https:'
          ? '443'
          : protocol === 'http:'
            ? '80'
            : protocol === 'ftp:'
              ? '21'
              : '');
      if (port !== effectivePort) return false;
    }
    const normHost = rawHost.toLowerCase();
    if (normHost === '*') return true;
    const urlHost = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (normHost.startsWith('*.')) {
      const base = normHost.slice(2);
      return urlHost === base || urlHost.endsWith(`.${base}`);
    }
    return normHost === urlHost;
  }

  function isCurrentDocAllowed(origins, exclude) {
    if (!Array.isArray(origins) || origins.length === 0) return false;
    const raw =
      location.protocol === 'http:' ||
      location.protocol === 'https:' ||
      location.protocol === 'file:' ||
      location.protocol === 'ftp:'
        ? location.href
        : location.origin;
    if (!raw || raw === 'null') {
      return (
        origins.includes('<all_urls>') &&
        (!Array.isArray(exclude) || exclude.length === 0)
      );
    }
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return false;
    }
    if (!origins.some((p) => matchesPattern(parsed, p))) return false;
    if (
      Array.isArray(exclude) &&
      exclude.some((p) => matchesPattern(parsed, p))
    ) {
      return false;
    }
    return true;
  }

  function disableSelf(notifySubframe) {
    if (disabled) return;
    let hadActiveMedia = Elements.size > 0;
    if (!hadActiveMedia) {
      for (const [, data] of AudioContexts) {
        if (data.active || data.wasPlaying) {
          hadActiveMedia = true;
          break;
        }
      }
    }
    const hadActiveMic = hasMic;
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
    resume(false);
    Elements.forEach((data) => {
      try {
        data.controller?.abort();
      } catch {}
    });
    Elements.clear();
    hasMic = false;
    AudioContexts.forEach((data) => {
      data.active = false;
    });
    if (notifySubframe && (hadActiveMedia || hadActiveMic)) {
      chrome.runtime.sendMessage({
        type: 'subframeDisabled',
        userActivation: false
      });
    }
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
                    try {
                      data.controller?.abort();
                      normalPlayback(e);
                    } catch {}
                    Elements.delete(e);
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
      disableSelf(false);
      return;
    }
    if (message.type === 'syncAccess') {
      if (
        !disabled &&
        !isCurrentDocAllowed(message.body?.origins, message.body?.exclude)
      ) {
        disableSelf(true);
      }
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
      checkShadow(document, false);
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
        if (isPlaying()) send('play');
        resume(true);
        break;
      case 'audible':
        checkShadow();
        if (message.body === true) activateWebAudio();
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
        checkShadow(document, false);
        checkDOM(document, false);
        Elements.forEach((data, e) => {
          if (!isPaused(e) && validMedia(e)) onPlay(e);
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

  function isPlaying() {
    checkShadow();
    for (const [e] of Elements) {
      if (!e.paused && !isMuted(e)) return true;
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

  function onPlay(e) {
    let data = Elements.get(e);
    if (!data || isPaused(e)) return;
    const muted = isMuted(e);
    data.lastMuted = muted;
    if (muted) {
      send('playMuted');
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
          send('play', data.id, e.duration);
        }
      };
      e.addEventListener('durationchange', sendOnce, {
        once: true,
        signal: data.controller.signal
      });
      setTimeout(sendOnce, 500);
      return;
    }
    send('play', data.id, e.duration);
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
    try {
      Elements.get(e)?.controller?.abort();
    } catch {}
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
        if (validMedia(event.srcElement)) {
          addMedia(event.srcElement);
          const data = Elements.get(event.srcElement);
          if (data) data.pauseSeq++;
          onPlay(event.srcElement);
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
      lastMuted: isMuted(src),
      volumeSeq: 0,
      pauseSeq: 0,
      internalVolumeChanges: 0,
      internalRateChanges: 0
    };
    Elements.set(src, data);

    src.addEventListener(
      'volumechange',
      async (event) => {
        if (disabled) return;
        const target = event.srcElement;
        if (data.internalVolumeChanges > 0) {
          data.internalVolumeChanges--;
          event.stopImmediatePropagation();
          return;
        }
        if (
          Elements.get(target) !== data ||
          !validMedia(target) ||
          isPaused(target)
        )
          return;
        const muted = isMuted(target);
        if (muted === data.lastMuted) return;
        const seq = ++data.volumeSeq;
        if (muted) {
          await sleep(200);
          if (
            disabled ||
            seq !== data.volumeSeq ||
            Elements.get(target) !== data ||
            !validMedia(target) ||
            isPaused(target)
          )
            return;
        }
        onPlay(target);
      },
      {
        signal: controller.signal,
        capture: true,
        passive: true
      }
    );

    const handlePauseEvent = (event) => {
      if (disabled) return;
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
        if (disabled) return;
        const target = event.srcElement;
        if (validMedia(target)) {
          if (
            data.internalRateChanges > 0 ||
            (target.playbackRate === 0 && data.wasPlaying)
          ) {
            if (data.internalRateChanges > 0) data.internalRateChanges--;
            event.stopImmediatePropagation();
          }
          if (!isPaused(target)) {
            onPlay(target);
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
      if (data.active && !isPlaying()) send('pause');
    } else if (nextState === 'suspended') {
      if (data.wasPlaying || data.suspending > 0) {
        ev?.stopImmediatePropagation();
      } else if (data.active) {
        data.active = false;
        if (!isPlaying()) send('pause');
      }
    } else if (nextState === 'running') {
      if (data.wasPlaying || data.active) {
        data.wasPlaying = false;
        data.active = true;
        send('play');
      } else if (Elements.size === 0) {
        send('webaudio');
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
    if (!disabled && st === 'running' && Elements.size === 0) send('webaudio');
  }

  function notifyRunningWebAudio() {
    if (Elements.size > 0) return;
    for (const [ctx, data] of AudioContexts) {
      if (pruneDeadAudioCtx(ctx)) continue;
      if (getAudioCtxState(ctx, data.win) === 'running') {
        send('webaudio');
        return;
      }
    }
  }

  function activateWebAudio() {
    if (Elements.size > 0) return;
    let activated = false;
    AudioContexts.forEach((data, ctx) => {
      if (pruneDeadAudioCtx(ctx)) return;
      if (getAudioCtxState(ctx, data.win) === 'running') {
        data.active = true;
        activated = true;
      }
    });
    if (activated) send('play');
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
    if (changed && !isPlaying()) send('pause');
  }

  window.addEventListener('autopauseextension-media', onMediaHandoff, {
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
      seq !== data.pauseSeq ||
      Elements.get(src) !== data ||
      !validMedia(src) ||
      !src.paused
    )
      return;
    data.controller.abort();
    normalPlayback(src);
    Elements.delete(src);
    // Check if all elements have paused.
    if (!isPlaying()) {
      send('pause');
    }
  }

  function normalPlayback(src) {
    let data = Elements.get(src);
    if (data?.wasPlaying) {
      const active = !data.controller.signal.aborted;
      if (src.volume !== data.wasVolume) {
        if (active)
          data.internalVolumeChanges = (data.internalVolumeChanges || 0) + 1;
        src.volume = data.wasVolume;
      }
      if (src.playbackRate !== data.wasPlaybackRate) {
        if (active)
          data.internalRateChanges = (data.internalRateChanges || 0) + 1;
        src.playbackRate = data.wasPlaybackRate;
      }
      data.wasPlaying = false;
    }
  }

  function pauseElement(e, data) {
    // If media attempts to play when it should be paused, don't change its old values.
    if (!data.wasPlaying) {
      data.wasVolume = e.volume;
      data.wasPlaybackRate = e.playbackRate;
    }
    // Rate and volume change events will stopImmediatePropagation.
    data.wasPlaying = true;
    if (e.playbackRate !== 0) {
      data.internalRateChanges = (data.internalRateChanges || 0) + 1;
      e.playbackRate = 0;
    }
    if (e.volume !== 0) {
      data.internalVolumeChanges = (data.internalVolumeChanges || 0) + 1;
      e.volume = 0;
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

  // report: false finds playing media without telling the background it just started playing.
  function checkShadow(DOM = document, report = true) {
    // If we are checking this document, also check documentPictureInPicture.
    if (
      DOM === document &&
      window.documentPictureInPicture &&
      documentPictureInPicture.window
    )
      checkShadow(documentPictureInPicture.window.document, report);
    for (const e of DOM.querySelectorAll('*')) {
      let shadowDOM = shadow(e);
      if (shadowDOM !== null) {
        checkShadow(shadowDOM, report);
        addListener(shadowDOM);
        for (const m of shadowDOM.querySelectorAll('audio, video')) {
          if (!isPaused(m) && validMedia(m)) {
            addMedia(m);
            if (report) onPlay(m);
          }
        }
      }
    }
  }

  function checkDOM(DOM = document, report = true) {
    if (
      DOM === document &&
      window.documentPictureInPicture &&
      documentPictureInPicture.window
    ) {
      addListener(documentPictureInPicture.window.document);
      checkDOM(documentPictureInPicture.window.document, report);
    }
    for (const e of DOM.querySelectorAll('audio, video')) {
      if (!isPaused(e)) {
        if (validMedia(e)) {
          addMedia(e);
          if (report) onPlay(e);
        }
      }
    }
  }

  function send(message, body = '', duration, activation) {
    if (disabled) return;
    const msg = {
      type: message,
      body: body,
      userActivation:
        typeof activation === 'boolean'
          ? activation
          : navigator.userActivation.isActive
    };
    if (duration !== undefined) msg.duration = duration;
    chrome.runtime.sendMessage(msg);
  }

  window.addEventListener(
    'pagehide',
    () => {
      if (disabled || isDocumentPiP()) return;
      if (hasMic) {
        hasMic = false;
        MicTracks.clear();
        send('micStop');
      }
      if (Elements.size > 0 || AudioContexts.size > 0) send('pause');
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
      checkShadow();
      if (Elements.size > 0) send('hidden');
    }
  }

  window.addEventListener('visibilitychange', checkVisibility, {
    capture: true,
    passive: true
  });

  function hasProperty(value, key) {
    return Object.prototype.hasOwnProperty.call(value, key);
  }

  function shadow(e) {
    try {
      if ('openOrClosedShadowRoot' in e) {
        return e.openOrClosedShadowRoot;
      } else {
        return chrome.dom.openOrClosedShadowRoot(e);
      }
    } catch {
      return null;
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  return true;
})();
