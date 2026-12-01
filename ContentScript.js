'use strict';
/* global chrome */

var Targets = new WeakSet();

var Elements = new Map();

if (window.documentPictureInPicture)
  documentPictureInPicture.addEventListener('enter', (event) => {
    if (event.isTrusted && event instanceof DocumentPictureInPictureEvent) {
      const pipDoc = event.window.document;
      // For the top documentPictureInPicture window, we share the opener tab's audible value.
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
      // The documentPictureInPicture window can be audible instead of this tab; its content script fires these.
      event.window.addEventListener(
        'autopauseextension-audible',
        () => {
          checkShadow(pipDoc);
          send('documentPiPAudible', true);
        },
        {
          capture: true,
          passive: true
        }
      );
      event.window.addEventListener(
        'autopauseextension-inaudible',
        () => send('documentPiPAudible', false),
        {
          capture: true,
          passive: true
        }
      );
      event.window.addEventListener('focus', (e) => {
        if (e.isTrusted) send('tabFocus');
      });
      event.window.addEventListener(
        'pagehide',
        () => {
          send('documentPiPClose');
          // Give the page's pagehide handlers a chance to move media back to the opener.
          setTimeout(() => {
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
            if (removed && !isPlaying()) send('pause');
          }, 100);
        },
        {passive: true}
      );
      // The documentPictureInPicture window takes focus when it opens, possibly before the listener above.
      send('tabFocus');
    }
  });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Shadow media started without play() (e.g. autoplay) while the tab was already audible isn't tracked yet.
  if (
    [
      'toggleFastPlayback',
      'Rewind',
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
      break;
    case 'hidden':
      checkVisibility();
      break;
    case 'isplaying':
      if (!isPlaying()) break;
      sendResponse('true');
      break;
    case 'documentPiP':
      if (!isDocumentPiP()) break;
      sendResponse('true');
      break;
    case 'documentPiPAudible':
      if (isDocumentPiP())
        window.dispatchEvent(
          new Event(
            message.body
              ? 'autopauseextension-audible'
              : 'autopauseextension-inaudible'
          )
        );
      break;
    case 'documentPiPPlaying':
      if (isDocumentPiPPlaying()) sendResponse('true');
      break;
    case 'pauseOther':
      pauseOther(message.body);
      break;
    case 'new':
      checkShadow();
      checkDOM();
      break;
  }
});

function isPlaying() {
  checkShadow();
  const audibleElements = [...Elements].filter((e, data) => !isMuted(e[0]));
  return audibleElements.length !== 0;
}

function isPaused(e) {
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
    if (e.paused || isMuted(e)) return;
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

function onPlay(e) {
  let data = Elements.get(e);
  if (isMuted(e)) {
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
      if (!isPaused(e) && !isMuted(e)) {
        send('play', data.id, e.duration);
      }
    };
    e.addEventListener('durationchange', sendOnce, {once: true});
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

function isMediaElement(e) {
  try {
    pausedGetter.call(e);
    return true;
  } catch {
    return false;
  }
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

function isInDocument(e, doc) {
  let root = e.getRootNode();
  while (root && root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && root.host) {
    root = root.host.getRootNode();
  }
  return root === doc || e.ownerDocument === doc;
}

function isDocumentPiPPlaying() {
  if (!window.documentPictureInPicture?.window) return false;
  const pipDoc = documentPictureInPicture.window.document;
  checkShadow(pipDoc, false);
  for (const e of Elements.keys()) {
    if (!isPaused(e) && !isMuted(e) && isInDocument(e, pipDoc)) return true;
  }
  return false;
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
      if (validMedia(event.srcElement)) {
        addMedia(event.srcElement);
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
  Elements.set(src, {id: mediaID, controller});

  src.addEventListener(
    'volumechange',
    async (event) => {
      if (validMedia(event.srcElement) && !isPaused(event.srcElement)) {
        if (isMuted(event.srcElement)) await sleep(200);
        onPlay(event.srcElement);
      }
    },
    {
      signal: controller.signal,
      capture: true,
      passive: true
    }
  );

  src.addEventListener(
    'pause',
    (event) => {
      let src = event.srcElement;
      onPause(src, controller);
    },
    {
      signal: controller.signal,
      capture: true,
      passive: true
    }
  );

  src.addEventListener(
    'abort',
    (event) => {
      onPause(event.srcElement, controller);
    },
    {
      signal: controller.signal,
      capture: true,
      passive: true
    }
  );

  // Don't tell the media, please.
  src.addEventListener(
    'ratechange',
    function (event) {
      if (validMedia(event.srcElement)) {
        let data = Elements.has(event.srcElement)
          ? Elements.get(event.srcElement)
          : {};
        if (event.srcElement.playbackRate === 0 && data.wasPlaying) {
          event.stopPropagation();
        }
        if (!isPaused(event.srcElement)) {
          onPlay(event.srcElement);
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
  const e = event.relatedTarget;
  if (validMedia(e)) addListener(e);
}

window.addEventListener('autopauseextension-media', onMediaHandoff, {
  capture: true,
  passive: true
});

async function onPause(src, controller) {
  await sleep(200);
  if (validMedia(src) && src.paused) {
    controller.abort();
    normalPlayback(src);
    Elements.delete(src);
    // Check if all elements have paused.
    if (!isPlaying()) {
      send('pause');
    }
  }
}

function normalPlayback(src) {
  let data = Elements.has(src) ? Elements.get(src) : {};
  if (data.wasPlaying) {
    src.volume = data.wasVolume;
    src.playbackRate = data.wasPlaybackRate;
    data.wasPlaying = false;
  }
}

function pauseElement(e, data) {
  // If media attempts to play when it should be paused, don't change its old values.
  if (!data.wasPlaying) {
    data.wasVolume = e.volume;
    data.wasPlaybackRate = e.playbackRate;
  }
  // Rate change event will stopPropagation.
  data.wasPlaying = true;
  e.playbackRate = 0;
  e.volume = 0;
  Elements.set(e, data);
}

async function pause() {
  Elements.forEach((data, e) => {
    if (isPaused(e)) return;
    pauseElement(e, data);
  });
}

async function resume(shouldPlay) {
  Elements.forEach((data, e) => {
    if (!data.wasPlaying) return;
    // Pause foreground media normally.
    if (shouldPlay === false) e.pause();
    normalPlayback(e);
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
  [...DOM.querySelectorAll('*')].map((e) => {
    let shadowDOM = shadow(e);
    if (shadowDOM !== null) {
      checkShadow(shadowDOM, report);
      addListener(shadowDOM);
      [...shadowDOM.querySelectorAll('audio, video')].map((e) => {
        if (!isPaused(e)) {
          if (validMedia(e)) {
            addMedia(e);
            if (report) onPlay(e);
          }
        }
      });
    }
  });
}

function checkDOM() {
  for (const e of document.querySelectorAll('audio, video')) {
    if (!isPaused(e)) {
      if (validMedia(e)) {
        addMedia(e);
        onPlay(e);
      }
    }
  }
}

function send(message, body = '', duration) {
  const msg = {
    type: message,
    body: body,
    userActivation: navigator.userActivation.isActive
  };
  if (duration !== undefined) msg.duration = duration;
  chrome.runtime.sendMessage(msg);
}

window.addEventListener(
  'pagehide',
  () => {
    if (window.documentPictureInPicture) send('documentPiPClose');
    send('pause');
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
  if (!visiblePopup()) {
    checkShadow();
    send('hidden');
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
