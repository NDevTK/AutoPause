/* global chrome */
import {
  isUrlPermitted,
  isValidPatternPort,
  matchesAnyPattern,
  normalizeMatchPattern
} from './match-pattern.js';

const validatePort =
  location.protocol === 'moz-extension:' ? () => false : isValidPatternPort;

var state = {};

const resumelimit = 5;
const shortMediaDuration = 3; // seconds
const shortMediaDebounce = 5000; // ms, for tabs without content script access
const pendingAudible = new Map();
const pendingWebAudio = new Map();
const pendingPiPTokens = new Map();
const messageAllowList = new Set();
const seenPongDocs = new Set();
let pongCheckPermissions = false;
let pongPermittedOrigins = null;
let pongCloseTimer = null;
const lastResumed = new Map();
let focusTimer = null;
const setItems = [
  'media',
  'pendingMedia',
  'pendingAuthorized',
  'backgroundaudio',
  'otherTabs',
  'mutedTabs',
  'ignoredTabs',
  'mutedMedia',
  'legacyMedia',
  'audiblePiP',
  'micTabs'
];

var options = {};

state.media = new Set(); // List of tabs with confirmed-audible media.
state.pendingMedia = new Set(); // Tabs with playing/paused content-script media not yet audible.
state.pendingAuthorized = new Set(); // Unconfirmed media tabs currently allowed to play (not paused by AutoPause).
state.backgroundaudio = new Set();
state.mediaPlaying = null; // Tab ID of active media.
state.activeTab = null;
state.activeWindowId = null;
state.lastPlaying = null;
state.lastToggled = null;
state.lastLocked = null;
state.heldByMic = false;
state.heldByOther = false;
state.otherTabs = new Set(); // Tab IDs of media with no permission to access.
state.mutedTabs = new Set(); // Tab IDs of all muted media.
state.ignoredTabs = new Set();
state.mutedMedia = new Set(); // Tab IDs of resumable muted media.
state.legacyMedia = new Set(); // Tab IDs of old media.
state.audiblePiP = new Set(); // Opener tab IDs whose documentPictureInPicture tab is audible.
state.pipOpeners = new Map(); // Document PiP tab ID -> opener tab ID.
state.micTabs = new Set(); // Tab IDs with an active microphone stream.
state.mediaSeq = new Map(); // Tab ID -> play sequence number.
state.playSeq = 0;
state.manualPaused = false;
state.autoPauseWindow = null;
state.locked = false;

let resolveInitialization;
const initializationCompletePromise = new Promise((resolve) => {
  resolveInitialization = resolve;
});

let savePending = false;
let activeSavePending = false;

function serializeState() {
  const temp = Object.assign({}, state);
  for (const value of setItems) {
    temp[value] = [...temp[value]];
  }
  temp.pipOpeners = [...state.pipOpeners];
  temp.mediaSeq = [...state.mediaSeq];
  return temp;
}

function save() {
  if (savePending) return;
  savePending = true;
  queueMicrotask(() => {
    savePending = false;
    activeSavePending = false;
    chrome.storage.session.set({
      state: serializeState(),
      active: {
        activeTab: state.activeTab,
        activeWindowId: state.activeWindowId
      }
    });
  });
}

function saveActive() {
  if (savePending || activeSavePending) return;
  activeSavePending = true;
  queueMicrotask(() => {
    activeSavePending = false;
    if (savePending) return;
    chrome.storage.session.set({
      active: {
        activeTab: state.activeTab,
        activeWindowId: state.activeWindowId
      }
    });
  });
}

var exclude = null;

function sanitizeExcludeList(list) {
  if (!Array.isArray(list)) return [];
  const sanitized = [];
  for (const item of list) {
    const normalized = normalizeMatchPattern(item, validatePort);
    if (normalized !== null && !sanitized.includes(normalized)) {
      sanitized.push(normalized);
    }
  }
  return sanitized;
}

async function getExclude() {
  if (exclude !== null) return exclude;
  const result = await chrome.storage.sync.get('exclude');
  if (exclude === null) {
    exclude = sanitizeExcludeList(result.exclude);
  }
  return exclude;
}

// https://github.com/NDevTK/AutoPause/issues/31
const unsupportedWindowScripts = ['https://*.netflix.com/*'];
const unsupportedScripts = [];

function updateBadge() {
  chrome.action.setBadgeText({text: state.manualPaused ? 'OFF' : ''});
}

async function restore() {
  const [result, result2] = await Promise.all([
    chrome.storage.session.get(['state', 'active']),
    chrome.storage.sync.get('options')
  ]);
  if (typeof result.state === 'object' && result.state !== null) {
    // Support Set();
    for (const value of setItems) {
      result.state[value] = new Set(result.state[value]);
    }
    result.state.pipOpeners = Array.isArray(result.state.pipOpeners)
      ? new Map(result.state.pipOpeners)
      : new Map();
    result.state.mediaSeq = Array.isArray(result.state.mediaSeq)
      ? new Map(result.state.mediaSeq)
      : new Map();
    if (typeof result.state.playSeq !== 'number') {
      result.state.playSeq = 0;
    }
    state = Object.assign(state, result.state);
    state.heldByMic = Boolean(state.heldByMic);
    state.heldByOther = Boolean(state.heldByOther);
  }
  if (typeof result.active === 'object' && result.active !== null) {
    if (
      typeof result.active.activeTab === 'number' ||
      result.active.activeTab === null
    ) {
      state.activeTab = result.active.activeTab;
    }
    if (
      typeof result.active.activeWindowId === 'number' ||
      result.active.activeWindowId === null
    ) {
      state.activeWindowId = result.active.activeWindowId;
    }
  }
  if (typeof result2.options === 'object' && result2.options !== null) {
    options = Object.assign({}, result2.options);
  }
  if (state.manualPaused) updateBadge();
  resolveInitialization();
}

restore();

function isPausedPending(id) {
  return state.pendingMedia.has(id) && !state.pendingAuthorized.has(id);
}

function hasResumableMedia(id) {
  return state.media.has(id) || isPausedPending(id);
}

function getStoredPreferred() {
  if (state.lastToggled !== null) {
    return {tabId: state.lastToggled, force: true};
  }
  if (state.lastLocked !== null) {
    return {tabId: state.lastLocked, force: false};
  }
  return {tabId: null, force: false};
}

function maybeResumeAfterHold() {
  if (state.locked || state.manualPaused || state.micTabs.size > 0) {
    return false;
  }
  const blockedByOther =
    state.otherTabs.size > 0 && !hasProperty(options, 'ignoreother');
  if (blockedByOther) return false;
  if (
    state.mediaPlaying === null &&
    (state.heldByMic ||
      state.heldByOther ||
      state.lastToggled !== null ||
      state.lastLocked !== null)
  ) {
    const {tabId, force} = getStoredPreferred();
    resumeFromHold(tabId, force);
    return true;
  }
  return false;
}

function sameOptions(a, b) {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!hasProperty(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

function applyOptionsUpdate(nextOptions) {
  if (sameOptions(options, nextOptions)) return;
  const prevOptions = options;
  options = Object.assign({}, nextOptions);
  const micChanged =
    hasProperty(prevOptions, 'pauseonmic') !==
    hasProperty(options, 'pauseonmic');
  const webAudioChanged =
    hasProperty(prevOptions, 'webaudio') !== hasProperty(options, 'webaudio');
  if (
    hasProperty(prevOptions, 'muteonpause') &&
    !hasProperty(options, 'muteonpause')
  ) {
    for (const id of [...state.mutedMedia]) {
      if (state.media.has(id) || state.pendingMedia.has(id)) {
        state.mutedMedia.delete(id);
        state.mutedTabs.delete(id);
        setTabMuted(id, false);
      }
    }
    save();
  }
  if (
    !hasProperty(prevOptions, 'ignoreother') &&
    hasProperty(options, 'ignoreother')
  ) {
    if (state.otherTabs.has(state.mediaPlaying)) {
      onPause(state.mediaPlaying);
    } else if (maybeResumeAfterHold()) {
      save();
    }
  }
  if (
    !hasProperty(prevOptions, 'resumelimit') &&
    hasProperty(options, 'resumelimit')
  ) {
    updateLegacyMedia();
    save();
  } else if (
    hasProperty(prevOptions, 'resumelimit') &&
    !hasProperty(options, 'resumelimit') &&
    state.legacyMedia.size > 0
  ) {
    state.legacyMedia.clear();
    save();
  }
  if (
    hasProperty(prevOptions, 'checkidle') &&
    !hasProperty(options, 'checkidle') &&
    state.locked
  ) {
    resumeFromLock();
  }
  if (
    micChanged &&
    !hasProperty(options, 'pauseonmic') &&
    state.micTabs.size > 0
  ) {
    for (const id of [...state.micTabs]) onMicStop(id);
  }
  if (micChanged || webAudioChanged) {
    if (
      (!hasProperty(prevOptions, 'pauseonmic') &&
        hasProperty(options, 'pauseonmic')) ||
      (!hasProperty(prevOptions, 'webaudio') &&
        hasProperty(options, 'webaudio'))
    ) {
      updateExtensionScripts({injectOptional: true});
    } else {
      updateContentScripts();
    }
  }
}

// Security: chrome.storage.sync is not safe from website content scripts.
chrome.storage.onChanged.addListener(async (result, areaName) => {
  // Security: onChanged fires for every storage area; settings only live in sync.
  if (areaName !== 'sync') return;
  await initializationCompletePromise;
  if (
    typeof result.options === 'object' &&
    result.options !== null &&
    ((typeof result.options.newValue === 'object' &&
      result.options.newValue !== null) ||
      result.options.newValue === undefined)
  ) {
    applyOptionsUpdate(result.options.newValue ?? {});
  }
  if (
    typeof result.exclude === 'object' &&
    result.exclude !== null &&
    (Array.isArray(result.exclude.newValue) ||
      result.exclude.newValue === undefined)
  ) {
    const nextExclude = sanitizeExcludeList(result.exclude.newValue);
    const prevExclude = exclude ?? sanitizeExcludeList(result.exclude.oldValue);
    exclude = nextExclude;
    if (
      prevExclude.length !== nextExclude.length ||
      prevExclude.some((v, i) => v !== nextExclude[i])
    ) {
      handleExcludeChange(prevExclude, nextExclude);
    }
  }
});

// On install display the options page so the user can give permissions.
chrome.runtime.onInstalled.addListener(async (details) => {
  // Security: Content scripts don't use storage so restrict all storage areas to trusted contexts.
  // Chrome persists the access level; this runs on install and update so existing users get it. (Not supported by Firefox.)
  for (const area of ['local', 'sync', 'managed', 'session']) {
    if (chrome.storage[area]?.setAccessLevel)
      chrome.storage[area].setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
  }
  const [, syncExclude] = await Promise.all([
    initializationCompletePromise,
    chrome.storage.sync.get('exclude')
  ]);
  if (Array.isArray(syncExclude.exclude)) {
    const sanitized = sanitizeExcludeList(syncExclude.exclude);
    exclude = sanitized;
    if (
      sanitized.length !== syncExclude.exclude.length ||
      sanitized.some((v, i) => v !== syncExclude.exclude[i])
    ) {
      await chrome.storage.sync.set({exclude: sanitized});
    }
  } else {
    exclude = [];
  }
  updateExtensionScripts({injectOptional: true});
  if (details.reason === 'install') {
    chrome.runtime.openOptionsPage();
  }
});

function onMute(tabId) {
  state.mutedTabs.add(tabId);
  state.media.delete(tabId);
  state.pendingMedia.delete(tabId);
  state.pendingAuthorized.delete(tabId);
  // Pause hidden muted tabs.
  if (!state.otherTabs.has(tabId) && !hasProperty(options, 'nopermission')) {
    send(tabId, 'hidden');
  }
  onPause(tabId);
  save();
}

function releaseTab(tabId) {
  const hadMutedMedia = state.mutedMedia.delete(tabId);
  if (hasProperty(options, 'muteonpause') && hadMutedMedia) {
    setTabMuted(tabId, false);
  }
  if (
    state.media.has(tabId) ||
    state.pendingMedia.has(tabId) ||
    state.mutedTabs.has(tabId)
  ) {
    send(tabId, 'allowplayback');
  }
}

async function reattachTab(tab, newDocuments = true) {
  const tabId = tab.id;
  if (
    !tabId ||
    state.ignoredTabs.has(tabId) ||
    (state.autoPauseWindow !== null && state.autoPauseWindow !== tab.windowId)
  )
    return;
  const pipId = getPiPTabId(tabId);
  const [pipTab, lastFocused] = await Promise.all([
    pipId !== null ? chrome.tabs.get(pipId).catch(() => null) : null,
    tab.active && state.autoPauseWindow === null && state.activeTab === null
      ? chrome.windows.getLastFocused().catch(() => null)
      : null
  ]);
  if (
    state.ignoredTabs.has(tabId) ||
    (state.autoPauseWindow !== null && state.autoPauseWindow !== tab.windowId)
  )
    return;
  if (
    tab.active &&
    (state.autoPauseWindow === tab.windowId ||
      (state.activeTab === null && lastFocused?.id === tab.windowId))
  ) {
    state.activeTab = tabId;
    state.activeWindowId = tab.windowId;
  }
  if (pipTab?.audible) state.audiblePiP.add(tabId);
  if (Array.isArray(newDocuments)) {
    await Promise.all(
      newDocuments.map(({tabId: docTabId, documentId}) =>
        chrome.tabs
          .sendMessage(docTabId, {type: 'new'}, {documentId})
          .catch(() => {})
      )
    );
  } else if (newDocuments) {
    await send(tabId, 'new');
  }
  if ((tab.audible || pipTab?.audible) && !state.media.has(tabId)) {
    await applyAudibleChange(
      tab,
      true,
      Boolean(!tab.audible && pipTab?.audible)
    );
  }
}

async function disableTab(tab) {
  if (!tab.id || state.pipOpeners.has(tab.id)) return;
  const hadMutedMedia = state.mutedMedia.delete(tab.id);
  const unmutedSelf = hasProperty(options, 'muteonpause') && hadMutedMedia;
  if (unmutedSelf) {
    setTabMuted(tab.id, false);
  }
  if (!tab.discarded) send(tab.id, 'disable');
  const hadMic = state.micTabs.delete(tab.id);
  clearTabMediaState(tab.id);
  const inTrackedWindow =
    state.autoPauseWindow === null || state.autoPauseWindow === tab.windowId;
  const isMuted = Boolean(tab.mutedInfo?.muted && !unmutedSelf);
  const pipId = getPiPTabId(tab.id);
  const pipTab =
    pipId !== null ? await chrome.tabs.get(pipId).catch(() => null) : null;
  const audible = Boolean(
    !isMuted && (tab.audible || pipTab?.audible || state.audiblePiP.has(tab.id))
  );
  if (inTrackedWindow && !state.ignoredTabs.has(tab.id) && audible) {
    state.otherTabs.add(tab.id);
    if (hasProperty(options, 'ignoreother')) {
      if (!onPause(tab.id) && hadMic) maybeResumeAfterHold();
    } else if (state.mediaPlaying === tab.id) {
      state.mediaPlaying = null;
      state.heldByOther = true;
    }
  } else {
    const removedOther = state.otherTabs.delete(tab.id);
    if (!onPause(tab.id) && (hadMic || removedOther)) {
      maybeResumeAfterHold();
    }
  }
}

function setBackgroundAudioTab(
  tabId,
  enabled = !state.backgroundaudio.has(tabId)
) {
  if (!enabled) {
    state.backgroundaudio.delete(tabId);
  } else if (!state.ignoredTabs.has(tabId)) {
    // Currently only has one tab
    state.backgroundaudio.clear();
    state.backgroundaudio.add(tabId);
  }
}

function setIgnoredTab(tabId, enabled = !state.ignoredTabs.has(tabId)) {
  if (!enabled) {
    if (!state.ignoredTabs.delete(tabId)) return;
    chrome.tabs
      .get(tabId)
      .catch(() => null)
      .then(async (tab) => {
        if (
          !tab ||
          state.ignoredTabs.has(tabId) ||
          (state.autoPauseWindow !== null &&
            state.autoPauseWindow !== tab.windowId)
        )
          return;
        const pipId = getPiPTabId(tabId);
        const [pipTab, lastFocused] = await Promise.all([
          pipId !== null ? chrome.tabs.get(pipId).catch(() => null) : null,
          tab.active || pipId !== null
            ? chrome.windows.getLastFocused().catch(() => null)
            : null
        ]);
        if (
          state.ignoredTabs.has(tabId) ||
          (state.autoPauseWindow !== null &&
            state.autoPauseWindow !== tab.windowId)
        )
          return;
        const isActiveInTrackedWindow =
          (tab.active &&
            (state.autoPauseWindow === tab.windowId ||
              lastFocused?.id === tab.windowId)) ||
          Boolean(pipTab && lastFocused?.id === pipTab.windowId);
        if (isActiveInTrackedWindow) {
          state.activeTab = tabId;
          state.activeWindowId = tab.windowId;
        }
        await reattachTab(tab);
        if (
          isActiveInTrackedWindow &&
          !state.ignoredTabs.has(tabId) &&
          !hasProperty(options, 'ignoretabchange') &&
          hasProperty(options, 'pauseoninactive')
        ) {
          pauseOther(tabId, true, true);
        }
        save();
      });
  } else {
    releaseTab(tabId);
    state.ignoredTabs.add(tabId);
    const hadMic = state.micTabs.delete(tabId);
    state.audiblePiP.delete(tabId);
    if (state.activeTab === tabId) {
      state.activeTab = null;
      state.activeWindowId = null;
    }
    remove(tabId);
    if (hadMic) maybeResumeAfterHold();
  }
}

let windowLimitSeq = 0;

async function setAutoPauseWindowId(
  windowId,
  enabled = state.autoPauseWindow !== windowId
) {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const prevWindowId = state.autoPauseWindow;
  if (enabled) {
    if (prevWindowId === windowId) return;
    state.autoPauseWindow = windowId;
  } else if (prevWindowId === windowId) {
    state.autoPauseWindow = null;
  } else {
    return;
  }
  save();
  const seq = ++windowLimitSeq;
  const tabs = await chrome.tabs.query({discarded: false});
  if (seq !== windowLimitSeq) return;
  const toReattach = [];
  let windowActiveTabId = null;
  let removedAnyMic = false;
  for (const tab of tabs) {
    if (!isTrackableTab(tab)) continue;
    if (state.autoPauseWindow !== null) {
      if (tab.windowId !== state.autoPauseWindow) {
        releaseTab(tab.id);
        if (state.micTabs.delete(tab.id)) removedAnyMic = true;
        state.audiblePiP.delete(tab.id);
        if (state.activeTab === tab.id) {
          state.activeTab = null;
          state.activeWindowId = null;
        }
        remove(tab.id);
      } else {
        if (tab.active && !state.ignoredTabs.has(tab.id)) {
          windowActiveTabId = tab.id;
        }
        if (prevWindowId !== null && tab.windowId !== prevWindowId) {
          toReattach.push(tab);
        }
      }
    } else if (tab.windowId !== prevWindowId) {
      toReattach.push(tab);
    }
  }
  if (state.autoPauseWindow !== null) {
    if (state.activeTab === null && windowActiveTabId !== null) {
      state.activeTab = windowActiveTabId;
      state.activeWindowId = state.autoPauseWindow;
    }
  } else {
    const [activeTab] = await chrome.tabs
      .query({active: true, lastFocusedWindow: true})
      .catch(() => []);
    if (seq !== windowLimitSeq) return;
    if (activeTab && typeof activeTab.id === 'number' && activeTab.id >= 0) {
      const resolvedId = state.pipOpeners.get(activeTab.id) ?? activeTab.id;
      if (!state.ignoredTabs.has(resolvedId)) {
        state.activeTab = resolvedId;
        state.activeWindowId = state.pipOpeners.has(activeTab.id)
          ? null
          : activeTab.windowId;
      }
    }
  }
  if (toReattach.length > 0) {
    await Promise.all(
      toReattach.map((tab) =>
        seq === windowLimitSeq ? reattachTab(tab) : null
      )
    );
    if (seq !== windowLimitSeq) return;
  }
  if (removedAnyMic) maybeResumeAfterHold();
  save();
}

function resumeFromHold(preferredTab = null, forcePreferred = false) {
  if (state.locked || state.manualPaused) return;
  if (state.micTabs.size > 0) {
    state.heldByMic = true;
    return;
  }
  const blockedByOther =
    state.otherTabs.size > 0 && !hasProperty(options, 'ignoreother');
  if (blockedByOther) {
    state.heldByOther = true;
    if (
      state.activeTab !== null &&
      (hasResumableMedia(state.activeTab) ||
        state.mutedTabs.has(state.activeTab))
    ) {
      releaseTab(state.activeTab);
    }
    return;
  }

  state.heldByMic = false;
  state.heldByOther = false;
  state.lastToggled = null;
  state.lastLocked = null;

  const hasPreferred =
    preferredTab !== null &&
    hasResumableMedia(preferredTab) &&
    !state.ignoredTabs.has(preferredTab);
  if (
    (!hasPreferred || !forcePreferred) &&
    hasProperty(options, 'disableresume')
  ) {
    if (
      state.activeTab !== null &&
      (hasResumableMedia(state.activeTab) ||
        state.mutedTabs.has(state.activeTab))
    ) {
      play(state.activeTab);
    }
    return;
  }
  const result = hasPreferred ? preferredTab : getResumeTab();
  if (
    hasProperty(options, 'multipletabs') &&
    state.backgroundaudio.size === 0 &&
    (state.media.size > 0 || result !== null)
  ) {
    state.mediaPlaying =
      result !== null && state.media.has(result) ? result : null;
    if (result !== null) {
      for (const tabId of state.media) {
        if (!state.legacyMedia.has(tabId) || tabId === result) {
          play(tabId, forcePreferred);
        }
      }
      if (state.pendingMedia.has(result)) {
        state.pendingAuthorized.add(result);
        play(result, forcePreferred);
      }
    }
  } else if (result !== null) {
    // Ignore pause event due to this hotkey
    if (state.media.has(result)) {
      state.mediaPlaying = result;
    } else if (state.pendingMedia.has(result)) {
      state.pendingAuthorized.add(result);
    }
    play(result, forcePreferred);
  } else if (state.activeTab !== null && state.mutedTabs.has(state.activeTab)) {
    play(state.activeTab);
  }
}

function setManualPaused(enabled = !state.manualPaused) {
  if (enabled === state.manualPaused) return;
  if (enabled) {
    state.manualPaused = true;
    if (
      state.mediaPlaying !== null &&
      !state.micTabs.has(state.mediaPlaying) &&
      !state.otherTabs.has(state.mediaPlaying)
    ) {
      state.lastToggled = state.mediaPlaying;
    }
    state.mediaPlaying = null;
    updateBadge();
    pauseAll();
  } else {
    state.manualPaused = false;
    updateBadge();
    const {tabId, force} = getStoredPreferred();
    resumeFromHold(tabId, force);
  }
}

function onExtensionMessage(message) {
  const enabled =
    typeof message.enabled === 'boolean' ? message.enabled : undefined;
  switch (message.type) {
    case 'ignoretab':
      if (typeof message.tabId === 'number')
        setIgnoredTab(message.tabId, enabled);
      break;
    case 'backgroundaudio':
      if (typeof message.tabId === 'number')
        setBackgroundAudioTab(message.tabId, enabled);
      break;
    case 'autopausewindow':
      if (typeof message.windowId === 'number')
        setAutoPauseWindowId(message.windowId, enabled);
      break;
    case 'manualpause':
      setManualPaused(enabled);
      break;
  }
  save();
}

function getPiPTabId(openerId) {
  for (const [pipId, id] of state.pipOpeners) {
    if (id === openerId) return pipId;
  }
  return null;
}

function setTabMuted(id, muted) {
  chrome.tabs.update(id, {muted}).catch(() => {});
  const pipId = getPiPTabId(id);
  if (pipId !== null) chrome.tabs.update(pipId, {muted}).catch(() => {});
}

function isValidPiPToken(token) {
  return typeof token === 'string' && /^[0-9a-f]{32}$/.test(token);
}

function allowPong(checkPermissions, permittedOrigins = null) {
  if (pongCloseTimer !== null) {
    clearTimeout(pongCloseTimer);
    pongCloseTimer = null;
  }
  seenPongDocs.clear();
  if (checkPermissions) {
    pongCheckPermissions = true;
    pongPermittedOrigins = permittedOrigins;
  } else if (pongCheckPermissions) {
    pongPermittedOrigins = null;
  }
  messageAllowList.add('pong');
}

function scheduleClosePong() {
  if (pongCloseTimer !== null) clearTimeout(pongCloseTimer);
  pongCloseTimer = setTimeout(() => {
    pongCloseTimer = null;
    seenPongDocs.clear();
    messageAllowList.delete('pong');
    pongCheckPermissions = false;
    pongPermittedOrigins = null;
  }, 500);
}

async function pairDocumentPiP(pipId, openerId) {
  if (pipId === openerId) return;
  for (const [oldPipId, id] of state.pipOpeners) {
    if (oldPipId === pipId || id === openerId) {
      state.pipOpeners.delete(oldPipId);
    }
  }
  state.pipOpeners.set(pipId, openerId);
  let openerTab, pipTab, pipWin;
  try {
    [openerTab, pipTab] = await Promise.all([
      chrome.tabs.get(openerId),
      chrome.tabs.get(pipId)
    ]);
    pipWin = await chrome.windows.get(pipTab.windowId);
  } catch {
    state.pipOpeners.delete(pipId);
    save();
    return;
  }
  if (pipWin.type !== 'popup') {
    state.pipOpeners.delete(pipId);
    save();
    return;
  }
  state.otherTabs.delete(pipId);
  const allowed =
    !state.ignoredTabs.has(openerId) &&
    (state.autoPauseWindow === null ||
      state.autoPauseWindow === openerTab.windowId);
  if (allowed && openerTab.mutedInfo?.muted) {
    chrome.tabs.update(pipId, {muted: true}).catch(() => {});
  }
  const pipSeq = state.mediaSeq.get(pipId);
  state.mediaSeq.delete(pipId);
  const hadPipPending = state.pendingMedia.delete(pipId);
  const hadPipAuth = state.pendingAuthorized.delete(pipId);
  if (state.media.delete(pipId) && allowed) {
    state.media.add(openerId);
    if (pipSeq !== undefined) {
      const prevSeq = state.mediaSeq.get(openerId) ?? 0;
      state.mediaSeq.set(openerId, Math.max(prevSeq, pipSeq));
    }
    if (state.mediaPlaying === pipId) state.mediaPlaying = openerId;
  } else if (hadPipPending && allowed && !state.media.has(openerId)) {
    state.pendingMedia.add(openerId);
    if (hadPipAuth) state.pendingAuthorized.add(openerId);
  }
  if (state.activeTab === pipId || pipWin.focused) {
    await tabChange(openerTab);
  }
  if (pipTab.audible && allowed) {
    await applyAudibleChange(openerTab, true, true);
  }
  save();
}

async function recordPiPToken(token, role, tabId) {
  if (pendingPiPTokens.size >= 64 && !pendingPiPTokens.has(token)) {
    const oldest = pendingPiPTokens.keys().next().value;
    clearTimeout(pendingPiPTokens.get(oldest)?.timer);
    pendingPiPTokens.delete(oldest);
  }
  const entry = pendingPiPTokens.get(token) || {};
  if (role === 'opener' && entry.openerId === undefined) entry.openerId = tabId;
  else if (role === 'pip' && entry.pipId === undefined) entry.pipId = tabId;
  if (entry.openerId !== undefined && entry.pipId !== undefined) {
    clearTimeout(entry.timer);
    pendingPiPTokens.delete(token);
    await pairDocumentPiP(entry.pipId, entry.openerId);
  } else {
    if (!entry.timer) {
      entry.timer = setTimeout(() => pendingPiPTokens.delete(token), 5000);
    }
    pendingPiPTokens.set(token, entry);
  }
}

chrome.runtime.onMessage.addListener(async (message, sender) => {
  await initializationCompletePromise;
  if (sender.origin === location.origin) {
    onExtensionMessage(message);
    return;
  }
  // Security: Messages are from untrusted website content scripts.
  if (!hasProperty(sender, 'tab')) return;
  if (message.type === 'documentPiPOpener') {
    if (sender.frameId === 0 && isValidPiPToken(message.body)) {
      await recordPiPToken(message.body, 'opener', sender.tab.id);
    }
    return;
  }
  if (message.type === 'documentPiPWindow') {
    if (
      sender.frameId === 0 &&
      (!sender.tab.url || sender.tab.url === 'about:blank') &&
      isValidPiPToken(message.body)
    ) {
      await recordPiPToken(message.body, 'pip', sender.tab.id);
    }
    return;
  }
  const isPong = message.type === 'pong';
  const checkPermissions = pongCheckPermissions;
  const permittedOrigins = pongPermittedOrigins;
  if (isPong) {
    if (
      !messageAllowList.has('pong') ||
      typeof sender.documentId !== 'string' ||
      seenPongDocs.has(sender.documentId)
    ) {
      return;
    }
    seenPongDocs.add(sender.documentId);
  }
  let senderTab = sender.tab;
  const mappedOpenerId = state.pipOpeners.get(senderTab.id);
  if (mappedOpenerId !== undefined) {
    try {
      senderTab = await chrome.tabs.get(mappedOpenerId);
    } catch {
      state.pipOpeners.delete(sender.tab.id);
      save();
      return;
    }
  }
  if (isPong) {
    // Security: Only accept pong replies while a ping sweep is active;
    // access checks use browser-verified sender metadata, never message.body.
    await verifySenderDocumentAccess(
      sender,
      senderTab,
      checkPermissions,
      permittedOrigins
    );
    return;
  }
  if (
    state.autoPauseWindow !== null &&
    state.autoPauseWindow !== senderTab.windowId
  )
    return;
  if (state.ignoredTabs.has(senderTab.id)) return;
  const removedOther = state.otherTabs.delete(senderTab.id);
  if (pendingAudible.has(senderTab.id)) {
    clearTimeout(pendingAudible.get(senderTab.id));
    pendingAudible.delete(senderTab.id);
  }
  switch (message.type) {
    case 'hidden':
      if (!state.mutedTabs.has(senderTab.id)) break;
      if (await visiblePopup(senderTab.id)) break;
      if (state.mutedTabs.has(senderTab.id)) {
        // Pause hidden muted tabs without mutating tab mute state or discarding.
        send(senderTab.id, 'pause');
      }
      break;
    case 'play':
      if (senderTab.mutedInfo.muted || sender.tab.mutedInfo.muted) {
        state.pendingMedia.delete(senderTab.id);
        state.pendingAuthorized.delete(senderTab.id);
        state.mutedMedia.add(senderTab.id);
        onMute(senderTab.id);
      } else {
        // Ignore short media (e.g. notification sounds) when option is enabled.
        if (
          hasProperty(options, 'ignoreshort') &&
          isFinite(message.duration) &&
          message.duration > 0 &&
          message.duration < shortMediaDuration
        )
          break;
        state.mutedMedia.delete(senderTab.id);
        if (sender.tab.audible && sender.tab.id !== senderTab.id) {
          state.audiblePiP.add(senderTab.id);
        }
        const isAudibleNow = Boolean(
          senderTab.audible || state.audiblePiP.has(senderTab.id)
        );
        if (isAudibleNow) {
          state.pendingMedia.delete(senderTab.id);
          state.pendingAuthorized.delete(senderTab.id);
          state.media.add(senderTab.id);
        } else if (!state.media.has(senderTab.id)) {
          state.pendingMedia.add(senderTab.id);
        }
        save();
        onPlay(senderTab, message.body, message.userActivation);
      }
      break;
    case 'playMuted':
      if (await isPlaying(senderTab.id)) break;
      state.mutedMedia.delete(senderTab.id);
      onMute(senderTab.id);
      break;
    case 'pause':
      if (
        !state.media.has(senderTab.id) &&
        !state.pendingMedia.has(senderTab.id) &&
        !state.mutedTabs.has(senderTab.id) &&
        !state.mutedMedia.has(senderTab.id) &&
        !pendingWebAudio.has(senderTab.id) &&
        !removedOther
      )
        break;
      if (await isPlaying(senderTab.id)) break;
      remove(senderTab.id);
      break;
    case 'micStart':
      if (hasProperty(options, 'pauseonmic')) onMicStart(senderTab);
      break;
    case 'micStop':
      if (!state.micTabs.has(senderTab.id)) break;
      if ((await send(senderTab.id, 'hasMic')) === 'true') break;
      await onMicStop(senderTab.id, senderTab);
      break;
    case 'webaudio':
      if (
        hasProperty(options, 'webaudio') &&
        !state.media.has(senderTab.id) &&
        (senderTab.audible ||
          sender.tab.audible ||
          state.audiblePiP.has(senderTab.id))
      ) {
        const id = senderTab.id;
        if (pendingWebAudio.has(id)) clearTimeout(pendingWebAudio.get(id));
        const delay = hasProperty(options, 'ignoreshort')
          ? shortMediaDebounce
          : 2100;
        pendingWebAudio.set(
          id,
          setTimeout(async () => {
            pendingWebAudio.delete(id);
            if (!hasProperty(options, 'webaudio') || state.media.has(id))
              return;
            const tab = await chrome.tabs.get(id).catch(() => null);
            if (tab && (tab.audible || state.audiblePiP.has(id))) {
              send(
                id,
                'audible',
                hasProperty(options, 'ignoreshort') ? 'ignoreshort' : true
              );
            }
          }, delay)
        );
      }
      break;
  }
  if (removedOther) {
    if (!onPause(senderTab.id)) maybeResumeAfterHold();
    save();
  }
});

chrome.tabs.onReplaced.addListener(async (newId, oldId) => {
  await initializationCompletePromise;
  let changed = false;
  if (state.activeTab === oldId) {
    state.activeTab = newId;
    changed = true;
  }
  if (state.ignoredTabs.has(oldId)) {
    state.ignoredTabs.add(newId);
    state.ignoredTabs.delete(oldId);
    changed = true;
  }
  const transferBg = state.backgroundaudio.has(oldId);
  for (const [pipId, openerId] of state.pipOpeners) {
    if (pipId === oldId || openerId === oldId) {
      state.pipOpeners.delete(pipId);
      changed = true;
    }
  }
  if (state.audiblePiP.delete(oldId)) changed = true;
  const hadMic = state.micTabs.delete(oldId);
  if (hadMic) changed = true;
  if (remove(oldId)) changed = true;
  if (hadMic && maybeResumeAfterHold()) changed = true;
  if (transferBg) {
    state.backgroundaudio.add(newId);
    changed = true;
  }
  if (changed) save();
});

function onMicStart(tab) {
  if (state.autoPauseWindow !== null && state.autoPauseWindow !== tab.windowId)
    return;
  if (state.ignoredTabs.has(tab.id)) return;
  state.micTabs.add(tab.id);
  if (state.locked || state.manualPaused) {
    save();
    return;
  }
  if (
    (state.mediaPlaying !== null && state.mediaPlaying !== tab.id) ||
    state.media.size > 0 ||
    state.pendingMedia.size > 0
  ) {
    state.heldByMic = true;
  }
  const selfAudibleMedia =
    !tab.mutedInfo?.muted &&
    (tab.audible || state.audiblePiP.has(tab.id)) &&
    (state.media.has(tab.id) ||
      (state.otherTabs.has(tab.id) && !hasProperty(options, 'ignoreother')));
  state.mediaPlaying = selfAudibleMedia ? tab.id : null;
  if (tab.id === state.activeTab) state.lastPlaying = null;
  pauseOther(tab.id, false);
  save();
}

async function onMicStop(id, tabHint = null) {
  if (!state.micTabs.has(id)) return;
  state.micTabs.delete(id);
  if (state.micTabs.size > 0) {
    if (state.mediaPlaying === id) {
      state.mediaPlaying = null;
      state.heldByMic = true;
    }
    save();
    return;
  }
  const tab = tabHint ?? (await chrome.tabs.get(id).catch(() => null));
  if (state.micTabs.size > 0) {
    save();
    return;
  }
  const isActivelyAudible = Boolean(
    tab &&
    !tab.mutedInfo?.muted &&
    (tab.audible || state.audiblePiP.has(id)) &&
    (state.media.has(id) ||
      (state.otherTabs.has(id) && !hasProperty(options, 'ignoreother')))
  );
  if (isActivelyAudible) {
    state.heldByMic = false;
    state.mediaPlaying = id;
    save();
    return;
  }
  if (state.mediaPlaying === id) {
    state.lastPlaying = id;
    autoResume(id);
    state.heldByMic = false;
  } else {
    maybeResumeAfterHold();
  }
  save();
}

function updateLegacyMedia() {
  if (!hasProperty(options, 'resumelimit')) return;
  const mediaList = [...state.media];
  const cutoffIndex = mediaList.length - resumelimit;
  for (let i = 0; i < mediaList.length; i++) {
    const id = mediaList[i];
    const seq = state.mediaSeq.get(id);
    if (
      (seq !== undefined && state.playSeq - seq >= resumelimit) ||
      i < cutoffIndex
    ) {
      state.legacyMedia.add(id);
    }
  }
}

function onPlay(tab, id = '', userActivation = false) {
  // Security: userActivation is from untrusted website content scripts; however, the isolated world should prevent attacks.
  if (state.autoPauseWindow !== null && state.autoPauseWindow !== tab.windowId)
    return;

  if (hasProperty(options, 'ignoreother') && state.otherTabs.has(tab.id))
    return;

  if (
    hasProperty(options, 'multipletabs') &&
    tab.id !== state.activeTab &&
    !state.locked &&
    !state.manualPaused &&
    (state.micTabs.size === 0 || state.micTabs.has(tab.id))
  ) {
    if (!tab.audible && !state.audiblePiP.has(tab.id)) {
      state.pendingAuthorized.add(tab.id);
      save();
    } else if (state.mediaPlaying === null && state.media.has(tab.id)) {
      state.mediaPlaying = tab.id;
      save();
    }
    return;
  }
  // Don't allow a different tab to hijack active media.
  if (denyPlay(tab, userActivation)) {
    state.pendingAuthorized.delete(tab.id);
    return pause(tab.id);
  }

  if (hasProperty(options, 'muteonpause')) {
    state.mutedMedia.delete(tab.id);
    setTabMuted(tab.id, false);
  }

  if (hasProperty(options, 'permediapause') && id.length === 36)
    send(tab.id, 'pauseOther', id);

  state.mutedTabs.delete(tab.id);

  // Wait for browser-confirmed audio output before claiming mediaPlaying, incrementing playSeq, or pausing other tabs.
  if (!tab.audible && !state.audiblePiP.has(tab.id)) {
    state.pendingAuthorized.add(tab.id);
    save();
    return;
  }

  state.pendingAuthorized.delete(tab.id);
  if (state.pendingMedia.delete(tab.id)) {
    state.media.add(tab.id);
  }

  const prevPlaying = state.mediaPlaying;
  state.mediaPlaying = tab.id;
  if (prevPlaying !== tab.id) {
    state.playSeq++;
  }
  state.heldByMic = false;
  state.heldByOther = false;
  state.lastToggled = null;
  state.lastLocked = null;

  if (tab.id == state.activeTab) state.lastPlaying = null;
  if (state.media.has(tab.id)) {
    state.legacyMedia.delete(tab.id);
    // Make tab top priority.
    state.media.delete(tab.id);
    state.media.add(tab.id);
    state.mediaSeq.set(tab.id, state.playSeq);
  }
  updateLegacyMedia();
  // Pause all other media.
  pauseOther(tab.id);
  save();
}

function onPause(id) {
  if (state.micTabs.has(id)) return false;
  // Ignore event from other tabs.
  if (id === state.mediaPlaying) {
    state.lastPlaying = id;
    autoResume(id);
    save();
    return true;
  }
  return false;
}

let tabChangeSeq = 0;
let tabChangeApplied = 0;

async function tabChange(tab, winType = null) {
  const mappedOpenerId = state.pipOpeners.get(tab.id);
  const targetId = mappedOpenerId ?? tab.id;
  if (state.ignoredTabs.has(targetId)) {
    if (
      focusTimer !== null &&
      (state.autoPauseWindow === null || state.autoPauseWindow === tab.windowId)
    ) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    return;
  }

  if (
    mappedOpenerId === undefined &&
    state.autoPauseWindow !== null &&
    state.autoPauseWindow !== tab.windowId
  )
    return;

  const sameMultiTabWindow =
    state.activeWindowId === tab.windowId &&
    state.activeTab !== null &&
    state.activeTab !== tab.id;
  const seq = ++tabChangeSeq;
  if (mappedOpenerId !== undefined) {
    const pipId = tab.id;
    try {
      tab = await chrome.tabs.get(mappedOpenerId);
    } catch {
      state.pipOpeners.delete(pipId);
      save();
      return;
    }
    if (
      state.ignoredTabs.has(tab.id) ||
      (state.autoPauseWindow !== null && state.autoPauseWindow !== tab.windowId)
    )
      return;
  } else if (
    // Fallback before pairing completes for a newly created documentPictureInPicture window.
    winType !== 'normal' &&
    !sameMultiTabWindow &&
    tab.index === 0 &&
    (!tab.url || tab.url === 'about:blank') &&
    !state.media.has(tab.id) &&
    !state.pendingMedia.has(tab.id) &&
    (winType === 'popup' ||
      (await chrome.windows.get(tab.windowId).catch(() => null))?.type ===
        'popup') &&
    (await sendRaw(tab.id, 'documentPiP')) === 'true'
  ) {
    return;
  }
  // A newer tab change was applied while waiting.
  if (seq < tabChangeApplied) return;
  tabChangeApplied = seq;

  if (focusTimer !== null) {
    clearTimeout(focusTimer);
    focusTimer = null;
  }

  if (state.activeTab !== tab.id || state.activeWindowId !== tab.windowId) {
    state.activeTab = tab.id;
    state.activeWindowId = tab.windowId;
    saveActive();
  }

  if (hasProperty(options, 'ignoretabchange')) return;

  if (hasProperty(options, 'pauseoninactive')) {
    // Pause all except the active, last playing and backgroundaudio tabs.
    pauseOther(tab.id, true, true);
  }

  if (
    state.locked ||
    state.manualPaused ||
    (state.micTabs.size > 0 && !state.micTabs.has(tab.id))
  ) {
    return;
  }

  if (
    state.media.has(tab.id) ||
    isPausedPending(tab.id) ||
    state.mutedTabs.has(tab.id)
  ) {
    if (isPausedPending(tab.id)) {
      state.pendingAuthorized.add(tab.id);
      save();
    }
    play(tab.id);
  } else if (state.otherTabs.has(tab.id)) {
    onPlay(tab);
  }
}

function getResumeTab(exclude) {
  // Prefer the active tab
  if (
    state.activeTab !== null &&
    hasResumableMedia(state.activeTab) &&
    state.activeTab !== exclude
  ) {
    return state.activeTab;
  }

  const useBgOnly =
    state.backgroundaudio.size > 0 ||
    hasProperty(options, 'pauseoninactive') ||
    hasProperty(options, 'noauto');

  if (useBgOnly) {
    const resumableBg = Array.from(state.backgroundaudio).filter(
      (id) =>
        id !== exclude && hasResumableMedia(id) && !state.legacyMedia.has(id)
    );
    return resumableBg.length > 0 ? resumableBg.pop() : null;
  }

  const resumableMedia = Array.from(state.media).filter(
    (id) => id !== exclude && !state.legacyMedia.has(id)
  );

  if (resumableMedia.length > 0) {
    return resumableMedia.pop();
  }
  return null;
}

// User may have multiple windows open.
let focusEventSeq = 0;
chrome.windows.onFocusChanged.addListener(async (id) => {
  await initializationCompletePromise;
  const focusSeq = ++focusEventSeq;
  if (focusTimer !== null) {
    clearTimeout(focusTimer);
    focusTimer = null;
  }
  if (id === chrome.windows.WINDOW_ID_NONE) return;
  if (state.pipOpeners.size > 0) {
    const seq = tabChangeSeq;
    const [tab] = await chrome.tabs
      .query({active: true, windowId: id})
      .catch(() => []);
    if (focusSeq !== focusEventSeq) return;
    if (tab && seq === tabChangeSeq && state.pipOpeners.has(tab.id)) {
      await tabChange(tab);
      return;
    }
  }
  // Delay handling window focus so cross-window tab switches (where window focus
  // fires before the target tab activates) don't briefly resume the old active media tab.
  focusTimer = setTimeout(async () => {
    focusTimer = null;
    const seq = tabChangeSeq;
    let win, tab;
    try {
      [win, [tab]] = await Promise.all([
        chrome.windows.get(id),
        chrome.tabs.query({active: true, windowId: id})
      ]);
    } catch {
      return;
    }
    if (!win.focused || !tab || seq !== tabChangeSeq) return;
    await tabChange(tab, win.type);
  }, 200);
});

// Don't track unrelated windows.
chrome.tabs.onDetached.addListener(async (id, info) => {
  await initializationCompletePromise;
  if (
    state.autoPauseWindow === null ||
    (info && info.oldWindowId !== state.autoPauseWindow)
  )
    return;
  releaseTab(id);
  state.audiblePiP.delete(id);
  if (state.activeTab === id) {
    state.activeTab = null;
    state.activeWindowId = null;
  }
  const hadMic = state.micTabs.delete(id);
  remove(id);
  if (hadMic) maybeResumeAfterHold();
  save();
});

chrome.tabs.onAttached.addListener(async (id, info) => {
  await initializationCompletePromise;
  if (
    state.autoPauseWindow === null ||
    info.newWindowId !== state.autoPauseWindow
  )
    return;
  const tab = await chrome.tabs.get(id).catch(() => null);
  if (tab) {
    await reattachTab(tab);
    save();
  }
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  await initializationCompletePromise;
  if (state.autoPauseWindow === windowId) {
    await setAutoPauseWindowId(windowId, false);
  }
});

// Handle keyboard shortcuts.
async function runCommand(command, tab) {
  await initializationCompletePromise;
  let commandTab = typeof tab?.id === 'number' && tab.id >= 0 ? tab : null;
  if (commandTab !== null) {
    const openerId = state.pipOpeners.get(commandTab.id);
    if (openerId !== undefined) {
      commandTab = await chrome.tabs.get(openerId).catch(() => null);
    }
  }
  // Security: Websites might trick the user into running commands.
  switch (command) {
    case 'gotoaudible': {
      // Go to an audible tab that's not active in the focused window.
      const currentWinId =
        commandTab?.windowId ??
        (await chrome.windows.getLastFocused().catch(() => null))?.id ??
        null;
      const rawAudible = await chrome.tabs
        .query({audible: true, muted: false})
        .catch(() => []);
      const candidates = [];
      const seenIds = new Set();
      for (const t of rawAudible) {
        if (typeof t.id !== 'number' || t.mutedInfo?.muted) continue;
        const resolvedId = state.pipOpeners.get(t.id);
        const candidate =
          resolvedId !== undefined
            ? await chrome.tabs.get(resolvedId).catch(() => null)
            : t;
        if (!candidate || typeof candidate.id !== 'number') continue;
        if (
          state.autoPauseWindow !== null &&
          candidate.windowId !== state.autoPauseWindow
        )
          continue;
        if (seenIds.has(candidate.id)) continue;
        if (candidate.active && candidate.windowId === currentWinId) continue;
        seenIds.add(candidate.id);
        candidates.push(candidate);
      }
      candidates.sort(
        (a, b) =>
          Number(b.windowId === currentWinId) -
          Number(a.windowId === currentWinId)
      );
      let targetTab = candidates[0] ?? null;
      if (!targetTab && (state.media.size > 0 || state.pendingMedia.size > 0)) {
        const resumeId = getResumeTab();
        if (resumeId !== null) {
          targetTab = await chrome.tabs.get(resumeId).catch(() => null);
        }
      }
      if (targetTab && typeof targetTab.id === 'number') {
        await chrome.tabs
          .update(targetTab.id, {active: true})
          .catch(() => null);
        if (
          typeof targetTab.windowId === 'number' &&
          targetTab.windowId !== currentWinId
        ) {
          await chrome.windows
            .update(targetTab.windowId, {focused: true})
            .catch(() => null);
        }
      }
      break;
    }
    case 'disableresume':
      toggleOption('disableresume');
      break;
    case 'toggleFastPlayback':
      Broadcast('toggleFastPlayback');
      break;
    case 'Rewind':
      Broadcast('Rewind');
      break;
    case 'Forward':
      Broadcast('Forward');
      break;
    case 'togglePlayback':
      setManualPaused();
      save();
      break;
    case 'next':
      Broadcast('next');
      break;
    case 'previous':
      Broadcast('previous');
      break;
    case 'pauseoninactive':
      toggleOption('pauseoninactive');
      break;
    case 'backgroundaudio': {
      if (commandTab !== null) {
        if (
          state.autoPauseWindow !== null &&
          state.autoPauseWindow !== commandTab.windowId
        )
          break;
        setBackgroundAudioTab(commandTab.id);
        save();
      } else if (state.activeTab !== null) {
        setBackgroundAudioTab(state.activeTab);
        save();
      }
      break;
    }
    case 'ignoretab': {
      if (commandTab !== null) {
        if (
          state.autoPauseWindow !== null &&
          state.autoPauseWindow !== commandTab.windowId
        )
          break;
        setIgnoredTab(commandTab.id);
        save();
      } else if (state.activeTab !== null) {
        setIgnoredTab(state.activeTab);
        save();
      }
      break;
    }
    case 'previoustab':
      if (state.locked || state.manualPaused || state.micTabs.size > 0) break;
      state.lastPlaying = null;
      switchMedia(true);
      save();
      break;
    case 'autopausewindow':
      if (commandTab !== null && typeof commandTab.windowId === 'number') {
        await setAutoPauseWindowId(commandTab.windowId);
      } else {
        const w = await chrome.windows.getCurrent().catch(() => null);
        if (w && typeof w.id === 'number') {
          await setAutoPauseWindowId(w.id);
        }
      }
      break;
  }
}

chrome.commands.onCommand.addListener(runCommand);

async function pause(id) {
  if (state.pendingAuthorized.delete(id)) save();
  // Security: Leaks to websites that a different tab is audible or that a shortcut was used. Boring DoS.
  if (hasProperty(options, 'nopermission')) {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (
      tab &&
      !tab.active &&
      !tab.discarded &&
      (state.media.has(id) ||
        state.otherTabs.has(id) ||
        tab.audible ||
        state.audiblePiP.has(id))
    ) {
      await chrome.tabs.discard(id).catch(() => {});
    }
    return;
  }
  if (state.otherTabs.has(id)) return;
  lastResumed.delete(id);
  if (
    hasProperty(options, 'muteonpause') &&
    state.media.has(id) &&
    !(state.mutedMedia.has(id) && state.mutedTabs.has(id))
  ) {
    setTabMuted(id, true);
  }
  await send(id, 'pause');
}

function play(id, force) {
  // Security: If muteonpause is enabled, ensure a tab is not unmuted when not wanted.
  if (
    hasProperty(options, 'muteonpause') &&
    (state.media.has(id) || state.pendingMedia.has(id) || force)
  ) {
    state.mutedMedia.delete(id);
    setTabMuted(id, false);
  }
  if (hasProperty(options, 'disableresume') && !force) {
    send(id, 'allowplayback');
  } else {
    lastResumed.set(id, Date.now());
    send(id, 'play');
  }
}

function switchMedia(force = false) {
  const result = getResumeTab(state.mediaPlaying);
  if (result !== null) {
    if (state.media.has(result)) {
      state.mediaPlaying = result;
    } else {
      state.mediaPlaying = null;
      if (state.pendingMedia.has(result)) {
        state.pendingAuthorized.add(result);
      }
    }
    play(result, force);
  } else {
    state.mediaPlaying = null;
  }
}

function autoResume(id) {
  if (state.locked || state.manualPaused) {
    if (id === state.mediaPlaying) state.mediaPlaying = null;
    return;
  }
  if (state.micTabs.size > 0) {
    if (id === state.mediaPlaying) {
      state.mediaPlaying = null;
      state.heldByMic = true;
    }
    return;
  }
  const hasPausedActivePending =
    state.activeTab !== null &&
    state.activeTab !== id &&
    isPausedPending(state.activeTab);
  const blockedByOther =
    state.otherTabs.size > 0 && !hasProperty(options, 'ignoreother');
  if (blockedByOther) {
    if (id === state.mediaPlaying) state.mediaPlaying = null;
    if (
      state.media.size > 0 ||
      hasPausedActivePending ||
      [...state.backgroundaudio].some((bgId) => isPausedPending(bgId))
    ) {
      state.heldByOther = true;
    }
    if (
      state.activeTab !== null &&
      state.activeTab !== id &&
      (hasResumableMedia(state.activeTab) ||
        state.mutedTabs.has(state.activeTab))
    ) {
      releaseTab(state.activeTab);
    }
    return;
  }
  if (hasProperty(options, 'disableresume')) {
    if (id === state.mediaPlaying) state.mediaPlaying = null;
    if (
      state.activeTab !== null &&
      state.activeTab !== id &&
      (hasResumableMedia(state.activeTab) ||
        state.mutedTabs.has(state.activeTab))
    ) {
      play(state.activeTab);
    }
    return;
  }
  const next = getResumeTab(id);
  if (next === null) {
    if (id === state.mediaPlaying) state.mediaPlaying = null;
    if (
      state.activeTab !== null &&
      state.activeTab !== id &&
      state.mutedTabs.has(state.activeTab)
    ) {
      play(state.activeTab);
    }
    return;
  }
  if (
    hasProperty(options, 'multipletabs') &&
    state.backgroundaudio.size === 0
  ) {
    state.mediaPlaying = state.media.has(next) ? next : null;
    // Resume all non-legacy tabs when multipletabs is enabled.
    for (const tabId of state.media) {
      if (tabId !== id && !state.legacyMedia.has(tabId)) {
        play(tabId);
      }
    }
    if (state.pendingMedia.has(next)) {
      state.pendingAuthorized.add(next);
      play(next);
    }
    return;
  }
  // Make sure event is from the mediaPlaying tab.
  if (id === state.mediaPlaying) {
    switchMedia();
  }
}

// On tab change
chrome.tabs.onActivated.addListener(async (info) => {
  await initializationCompletePromise;
  const tab = await chrome.tabs.get(info.tabId).catch(() => null);
  if (!tab) return;
  await tabChange(tab);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await initializationCompletePromise;
  let syncChanged = false;
  if (state.activeTab === tabId) {
    state.activeTab = null;
    state.activeWindowId = null;
    syncChanged = true;
  }
  const openerId = state.pipOpeners.get(tabId);
  if (openerId !== undefined) {
    state.pipOpeners.delete(tabId);
    state.audiblePiP.delete(openerId);
    syncChanged = true;
  } else {
    const pipId = getPiPTabId(tabId);
    if (pipId !== null) {
      state.pipOpeners.delete(pipId);
      syncChanged = true;
    }
  }
  if (syncChanged) save();
  setTimeout(async () => {
    let changed = false;
    if (openerId !== undefined) {
      if (
        (state.media.has(openerId) || state.pendingMedia.has(openerId)) &&
        !(await isPlaying(openerId))
      ) {
        if (remove(openerId)) changed = true;
      } else if (state.otherTabs.has(openerId)) {
        const openerTab = await chrome.tabs.get(openerId).catch(() => null);
        if (!openerTab) {
          if (remove(openerId)) changed = true;
        } else if (!openerTab.audible) {
          state.otherTabs.delete(openerId);
          if (!onPause(openerId)) maybeResumeAfterHold();
          changed = true;
        }
      }
      if (
        state.micTabs.has(openerId) &&
        (await send(openerId, 'hasMic')) !== 'true'
      ) {
        await onMicStop(openerId);
      }
    }
    if (state.ignoredTabs.delete(tabId)) changed = true;
    if (state.audiblePiP.delete(tabId)) changed = true;
    const hadMic = state.micTabs.delete(tabId);
    if (hadMic) changed = true;
    if (remove(tabId)) changed = true;
    if (hadMic && maybeResumeAfterHold()) changed = true;
    if (changed) save();
  }, 200);
});

function clearTabMediaState(tabId) {
  let changed = false;
  if (state.media.delete(tabId)) changed = true;
  if (state.pendingMedia.delete(tabId)) changed = true;
  if (state.pendingAuthorized.delete(tabId)) changed = true;
  if (state.mediaSeq.delete(tabId)) changed = true;
  if (state.mutedMedia.delete(tabId)) changed = true;
  if (state.backgroundaudio.delete(tabId)) changed = true;
  if (state.mutedTabs.delete(tabId)) changed = true;
  if (state.legacyMedia.delete(tabId)) changed = true;
  lastResumed.delete(tabId);
  if (state.lastToggled === tabId) {
    state.lastToggled = null;
    changed = true;
  }
  if (state.lastLocked === tabId) {
    state.lastLocked = null;
    changed = true;
  }
  if (pendingWebAudio.has(tabId)) {
    clearTimeout(pendingWebAudio.get(tabId));
    pendingWebAudio.delete(tabId);
  }
  return changed;
}

function remove(tabId) {
  let changed = clearTabMediaState(tabId);
  const removedOther = state.otherTabs.delete(tabId);
  if (removedOther) changed = true;
  if (pendingAudible.has(tabId)) {
    clearTimeout(pendingAudible.get(tabId));
    pendingAudible.delete(tabId);
  }
  if (onPause(tabId)) changed = true;
  else if (removedOther && maybeResumeAfterHold()) changed = true;
  if (changed) save();
  return changed;
}

function toOriginPattern(parsed) {
  if (parsed.protocol === 'file:') return 'file:///*';
  const host = parsed.hostname.replace(/\.+$/, '');
  if (!host) return null;
  const portPart =
    location.protocol !== 'moz-extension:' && parsed.port
      ? `:${parsed.port}`
      : '';
  return `${parsed.protocol}//${host}${portPart}/*`;
}

async function maybeAddHostAccessRequest(tab) {
  if (typeof chrome.permissions?.addHostAccessRequest !== 'function') return;
  if (tab.url) {
    if (!/^https?:\/\//.test(tab.url)) return;
    let parsed;
    try {
      parsed = new URL(tab.url);
    } catch {
      return;
    }
    const currentExclude = await getExclude();
    if (matchesAnyPattern(parsed, currentExclude)) return;
    const originPattern = toOriginPattern(parsed);
    if (!originPattern) return;
    const hasPerm = await chrome.permissions
      .contains({origins: [originPattern]})
      .catch(() => true);
    if (hasPerm) return;
  }
  chrome.permissions.addHostAccessRequest({tabId: tab.id}).catch(() => {});
}

async function applyAudibleChange(tab, audible, isPiP = false) {
  const tabId = tab.id;
  let stateChanged = false;
  if (isPiP) {
    if (audible) {
      if (!state.audiblePiP.has(tabId)) {
        state.audiblePiP.add(tabId);
        stateChanged = true;
      }
    } else if (state.audiblePiP.delete(tabId)) {
      stateChanged = true;
    }
  }
  if (audible) {
    lastResumed.delete(tabId);
    const wasAuthorized = state.pendingAuthorized.delete(tabId);
    if (wasAuthorized) stateChanged = true;
    if (state.pendingMedia.delete(tabId)) {
      state.media.add(tabId);
      stateChanged = true;
    }
    if ((state.locked || state.manualPaused) && state.media.has(tabId)) {
      if (stateChanged) save();
      pause(tabId);
      return;
    }
    // If no play message was received from the content script, assume there's no permission.
    if (!state.media.has(tabId)) {
      // Allow the media to check its shadow DOM and WebAudio.
      const webAudioBody = hasProperty(options, 'webaudio')
        ? hasProperty(options, 'ignoreshort')
          ? 'ignoreshort'
          : true
        : false;
      send(tabId, 'audible', webAudioBody);
      if (tab.mutedInfo?.muted && !state.audiblePiP.has(tabId)) {
        if (stateChanged) save();
        return;
      }
      if (!isPiP && hasProperty(options, 'ask')) {
        maybeAddHostAccessRequest(tab);
      }
      // Debounce otherTabs when ignoreshort is enabled to filter notification sounds.
      if (hasProperty(options, 'ignoreshort') && !state.otherTabs.has(tabId)) {
        if (pendingAudible.has(tabId)) clearTimeout(pendingAudible.get(tabId));
        pendingAudible.set(
          tabId,
          setTimeout(async () => {
            pendingAudible.delete(tabId);
            if (state.media.has(tabId) || state.ignoredTabs.has(tabId)) {
              return;
            }
            const latestTab = await chrome.tabs.get(tabId).catch(() => null);
            if (
              !latestTab ||
              (state.autoPauseWindow !== null &&
                state.autoPauseWindow !== latestTab.windowId)
            ) {
              return;
            }
            const pipId = getPiPTabId(tabId);
            const pipTab =
              pipId !== null
                ? await chrome.tabs.get(pipId).catch(() => null)
                : null;
            const stillAudible = Boolean(
              !latestTab.mutedInfo?.muted &&
              (latestTab.audible ||
                pipTab?.audible ||
                state.audiblePiP.has(tabId))
            );
            if (!stillAudible) return;
            state.otherTabs.add(tabId);
            save();
            onPlay(latestTab);
          }, shortMediaDebounce)
        );
        if (stateChanged) save();
        return;
      }
      if (!state.otherTabs.has(tabId)) {
        state.otherTabs.add(tabId);
        stateChanged = true;
      }
    } else if (isPiP) {
      // Check documentPictureInPicture shadow DOM even when the opener already had media.
      send(tabId, 'audible', false);
    }
    if (stateChanged) save();
    onPlay(tab, '', wasAuthorized);
  } else {
    // Moving media into documentPictureInPicture can make the opener tab inaudible while its PiP tab is audible (and vice versa).
    if (isPiP ? tab.audible : state.audiblePiP.has(tabId)) {
      if (stateChanged) save();
      return;
    }
    if (state.pendingAuthorized.delete(tabId)) stateChanged = true;
    const resumedAt = lastResumed.get(tabId);
    if (resumedAt !== undefined) {
      lastResumed.delete(tabId);
      if (
        Date.now() - resumedAt < 250 &&
        state.media.has(tabId) &&
        (await isPlaying(tabId))
      ) {
        if (stateChanged) save();
        return;
      }
      if (
        state.audiblePiP.has(tabId) ||
        (await chrome.tabs.get(tabId).catch(() => null))?.audible
      ) {
        if (stateChanged) save();
        return;
      }
    }
    // Cancel pending debounce if tab stopped being audible.
    if (pendingAudible.has(tabId)) {
      clearTimeout(pendingAudible.get(tabId));
      pendingAudible.delete(tabId);
    }
    if (pendingWebAudio.has(tabId)) {
      clearTimeout(pendingWebAudio.get(tabId));
      pendingWebAudio.delete(tabId);
    }
    const removedOther = state.otherTabs.delete(tabId);
    if (removedOther) stateChanged = true;
    if (state.media.has(tabId) || state.pendingMedia.has(tabId))
      send(tabId, 'inaudible');
    if (onPause(tabId)) stateChanged = true;
    else if (removedOther && maybeResumeAfterHold()) stateChanged = true;
    if (stateChanged) save();
  }
}

// Detect changes to audible status of tabs
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (
    !hasProperty(changeInfo, 'audible') &&
    !hasProperty(changeInfo, 'mutedInfo') &&
    !changeInfo.discarded
  )
    return;
  await initializationCompletePromise;
  // documentPictureInPicture windows have their own windowId and can be their own audible tab;
  // their media is tracked under the opener tab.
  const openerId = state.pipOpeners.get(tabId);
  const isPiP = openerId !== undefined;
  if (isPiP) {
    try {
      tab = await chrome.tabs.get(openerId);
    } catch {
      state.pipOpeners.delete(tabId);
      save();
      return;
    }
    tabId = openerId;
  } else if (
    hasProperty(changeInfo, 'audible') &&
    tab.index === 0 &&
    (!tab.url || tab.url === 'about:blank') &&
    !state.media.has(tabId) &&
    !state.pendingMedia.has(tabId) &&
    tab.windowId !== state.activeWindowId &&
    (await chrome.windows.get(tab.windowId).catch(() => null))?.type ===
      'popup' &&
    (await sendRaw(tabId, 'documentPiP')) === 'true'
  ) {
    return;
  }
  if (state.autoPauseWindow !== null && state.autoPauseWindow !== tab.windowId)
    return;
  if (state.ignoredTabs.has(tabId)) return;
  if (!isPiP && changeInfo.discarded) {
    let discardedChanged = false;
    if (state.audiblePiP.delete(tabId)) discardedChanged = true;
    const hadMic = state.micTabs.delete(tabId);
    if (hadMic) discardedChanged = true;
    if (remove(tabId)) discardedChanged = true;
    if (hadMic && maybeResumeAfterHold()) discardedChanged = true;
    if (discardedChanged) save();
    return;
  }
  if (hasProperty(changeInfo, 'mutedInfo')) {
    const selfMuted =
      hasProperty(options, 'muteonpause') &&
      changeInfo.mutedInfo.reason === 'extension' &&
      changeInfo.mutedInfo.extensionId === chrome.runtime.id;
    if (changeInfo.mutedInfo.muted && state.media.has(tabId)) {
      state.mutedMedia.add(tabId);
      if (selfMuted) {
        state.mutedTabs.add(tabId);
        save();
      } else {
        onMute(tabId);
      }
    } else if (changeInfo.mutedInfo.muted && state.pendingMedia.has(tabId)) {
      if (!selfMuted) {
        onMute(tabId);
      }
    }
    // If the tab gets unmuted, resume it.
    else if (!changeInfo.mutedInfo.muted && state.mutedMedia.has(tabId)) {
      state.mutedMedia.delete(tabId);
      state.mutedTabs.delete(tabId);
      const isAudibleNow = Boolean(tab.audible || state.audiblePiP.has(tabId));
      if (isAudibleNow) {
        state.pendingMedia.delete(tabId);
        state.pendingAuthorized.delete(tabId);
        state.media.add(tabId);
      } else if (!state.media.has(tabId)) {
        state.pendingMedia.add(tabId);
      }
      if (
        state.locked ||
        state.manualPaused ||
        (state.micTabs.size > 0 && !state.micTabs.has(tabId))
      ) {
        if (isAudibleNow) pause(tabId);
      } else {
        if (!isAudibleNow) {
          state.pendingAuthorized.add(tabId);
        }
        play(tabId, true);
        if (isAudibleNow) {
          onPlay(tab, '', true);
        }
      }
      save();
    } else if (changeInfo.mutedInfo.muted && state.otherTabs.has(tabId)) {
      state.otherTabs.delete(tabId);
      if (!onPause(tabId)) maybeResumeAfterHold();
      save();
    } else if (
      !changeInfo.mutedInfo.muted &&
      !hasProperty(changeInfo, 'audible') &&
      !state.media.has(tabId) &&
      (tab.audible || state.audiblePiP.has(tabId))
    ) {
      await applyAudibleChange(
        tab,
        true,
        Boolean(!tab.audible && state.audiblePiP.has(tabId))
      );
    }
  }
  if (hasProperty(changeInfo, 'audible')) {
    await applyAudibleChange(tab, changeInfo.audible, isPiP);
  }
});

function denyPlay(tab, userActivation = false) {
  // Security: Logic used to determine if videos are not allowed to play.
  if (state.locked || state.manualPaused) return true;
  if (userActivation) return false;
  if (state.micTabs.has(tab.id)) return false;
  if (state.micTabs.size > 0) return true;
  if (tab.id === state.activeTab) return false;
  if (tab.id === state.lastPlaying) return false;
  if (tab.id === state.mediaPlaying) return false;
  if (state.pendingAuthorized.has(tab.id)) return false;
  if (hasProperty(options, 'allowactive') && tab.active) return false;
  return true;
}

async function denyPause(id, exclude, skipLast, allowbg, auto) {
  // Security: Logic used to determine if the extension is not allowed to pause automatically.
  if (state.locked || state.manualPaused) return false;
  if (id === exclude) return true;
  if (auto && state.micTabs.has(id)) return true;
  if (allowbg && state.backgroundaudio.has(id)) return true;
  if (skipLast && id === state.lastPlaying) return true;
  if (hasProperty(options, 'allowactive') && auto) {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (tab?.active) return true;
  }
  return false;
}

async function pauseAll() {
  // Pause all media on a user's request.
  await pauseOther(false, false, false, false);
}

async function pauseOther(
  exclude = false,
  skipLast = true,
  allowbg = false,
  auto = true
) {
  const trackedIds = new Set([...state.media, ...state.pendingMedia]);
  const tasks = [...trackedIds].map(async (id) => {
    // Only for tabs that have had media.
    if (await denyPause(id, exclude, skipLast, allowbg, auto)) return;
    if (auto && id === state.mediaPlaying) return;
    await pause(id);
  });
  // Expand scope of pause to otherTabs if discarding is enabled.
  if (
    hasProperty(options, 'nopermission') &&
    !hasProperty(options, 'ignoreother')
  ) {
    for (const id of state.otherTabs) {
      tasks.push(
        (async () => {
          if (await denyPause(id, exclude, skipLast, allowbg, auto)) return;
          if (auto && id === state.mediaPlaying) return;
          await pause(id);
        })()
      );
    }
  }
  await Promise.all(tasks);
}

async function Broadcast(message) {
  const targets = new Set([
    ...state.media,
    ...state.pendingMedia,
    ...(state.activeTab !== null && state.mutedTabs.has(state.activeTab)
      ? [state.activeTab]
      : [])
  ]);
  targets.forEach((id) => {
    send(id, message);
  });
}

async function sendRaw(id, message, body = '') {
  try {
    return await chrome.tabs.sendMessage(id, {type: message, body: body});
  } catch {}
}

async function send(id, message, body = '') {
  const pipId = getPiPTabId(id);
  if (pipId !== null && message !== 'documentPiP') {
    const [res, pipRes] = await Promise.all([
      sendRaw(id, message, body),
      sendRaw(pipId, message, body)
    ]);
    return res === 'true' || pipRes === 'true' ? 'true' : res;
  }
  return await sendRaw(id, message, body);
}

async function tabTest(id, test) {
  if (state.otherTabs.has(id)) return true;
  const response = await send(id, test);
  return response === 'true';
}

async function visiblePopup(id) {
  return await tabTest(id, 'visiblePopup');
}

async function isPlaying(id) {
  return await tabTest(id, 'isplaying');
}

function hasProperty(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

// Saves options to storage
function toggleOption(o) {
  const next = Object.assign({}, options);
  if (hasProperty(next, o)) {
    delete next[o];
  } else {
    next[o] = true;
  }
  applyOptionsUpdate(next);
  return new Promise((resolve) => {
    chrome.storage.sync.set(
      {
        options: next
      },
      function (result) {
        resolve(result);
      }
    );
  });
}

let scriptSyncQueue = Promise.resolve();

function queueScriptSync(fn) {
  const run = scriptSyncQueue.then(fn);
  scriptSyncQueue = run.catch((err) => console.error(err));
  return run;
}

function buildContentScriptSpecs(origins, excludeList) {
  const contentExclude = excludeList.concat(unsupportedScripts);
  const mainExclude = contentExclude.concat(unsupportedWindowScripts);
  const scripts = [
    {
      id: 'ContentScript',
      js: ['ContentScript.js'],
      matches: origins,
      excludeMatches: contentExclude,
      allFrames: true,
      matchOriginAsFallback: true,
      runAt: 'document_start'
    },
    {
      id: 'WindowScript',
      js: ['WindowScript.js'],
      matches: origins,
      excludeMatches: mainExclude,
      allFrames: true,
      matchOriginAsFallback: true,
      runAt: 'document_start',
      world: 'MAIN'
    }
  ];
  if (hasProperty(options, 'pauseonmic')) {
    scripts.push({
      id: 'MicrophoneScript',
      js: ['MicrophoneScript.js'],
      matches: origins,
      excludeMatches: mainExclude,
      allFrames: true,
      matchOriginAsFallback: true,
      runAt: 'document_start',
      world: 'MAIN'
    });
  }
  if (hasProperty(options, 'webaudio')) {
    scripts.push({
      id: 'WebAudioScript',
      js: ['WebAudioScript.js'],
      matches: origins,
      excludeMatches: mainExclude,
      allFrames: true,
      matchOriginAsFallback: true,
      runAt: 'document_start',
      world: 'MAIN'
    });
  }
  return scripts;
}

async function applyContentScriptSpecs(existingIds, scripts) {
  const desiredIds = new Set(scripts.map((s) => s.id));
  const toUpdate = scripts.filter((s) => existingIds.has(s.id));
  const toRegister = scripts.filter((s) => !existingIds.has(s.id));
  const toRemove = [...existingIds].filter((id) => !desiredIds.has(id));
  if (toUpdate.length > 0) {
    await chrome.scripting.updateContentScripts(toUpdate);
  }
  if (toRegister.length > 0) {
    await chrome.scripting.registerContentScripts(toRegister);
  }
  if (toRemove.length > 0) {
    await chrome.scripting.unregisterContentScripts({ids: toRemove});
  }
}

async function syncContentScripts() {
  await initializationCompletePromise;
  const [p, currentExclude] = await Promise.all([
    chrome.permissions.getAll(),
    getExclude()
  ]);
  if (p.origins.length < 1) {
    await chrome.scripting.unregisterContentScripts();
    return [];
  }
  const registered = await chrome.scripting.getRegisteredContentScripts();
  const existingIds = new Set(registered.map((s) => s.id));
  try {
    await applyContentScriptSpecs(
      existingIds,
      buildContentScriptSpecs(p.origins, currentExclude)
    );
  } catch (err) {
    if (currentExclude.length === 0) throw err;
    const validExclude = [];
    for (const pat of currentExclude) {
      try {
        await chrome.permissions.contains({origins: [pat]});
        validExclude.push(pat);
      } catch {}
    }
    if (validExclude.length === currentExclude.length) throw err;
    const freshRegistered =
      await chrome.scripting.getRegisteredContentScripts();
    await applyContentScriptSpecs(
      new Set(freshRegistered.map((s) => s.id)),
      buildContentScriptSpecs(p.origins, validExclude)
    );
    exclude = validExclude;
  }
  return p.origins;
}

function updateContentScripts() {
  return queueScriptSync(syncContentScripts);
}

function getOptionalScriptFiles() {
  const files = [];
  if (hasProperty(options, 'pauseonmic')) {
    files.push('MicrophoneScript.js');
  }
  if (hasProperty(options, 'webaudio')) files.push('WebAudioScript.js');
  return files;
}

function probeDocumentState() {
  return [
    location.protocol === 'http:' ||
    location.protocol === 'https:' ||
    location.protocol === 'file:' ||
    location.protocol === 'ftp:'
      ? location.href
      : location.origin,
    window.autoPauseContentState ?? 0
  ];
}

function parseMatchableUrl(rawUrl, fallbackUrl = null) {
  if (typeof rawUrl === 'string' && rawUrl !== '' && rawUrl !== 'null') {
    try {
      const parsed = new URL(rawUrl);
      if (
        parsed.protocol === 'http:' ||
        parsed.protocol === 'https:' ||
        parsed.protocol === 'file:' ||
        parsed.protocol === 'ftp:'
      ) {
        return parsed;
      }
      if (parsed.protocol === 'blob:') {
        return parseMatchableUrl(parsed.origin, fallbackUrl);
      }
    } catch {}
  }
  return fallbackUrl;
}

async function probeTabDocuments(tabId) {
  const results = await chrome.scripting
    .executeScript({
      target: {
        tabId,
        allFrames: true
      },
      func: probeDocumentState,
      injectImmediately: true
    })
    .catch(() => []);
  return Array.isArray(results) ? results : [];
}

async function executeInDocuments(tabId, documentIds, details) {
  if (documentIds.length === 0) return [];
  try {
    const res = await chrome.scripting.executeScript({
      ...details,
      target: {
        tabId,
        documentIds
      }
    });
    return Array.isArray(res) ? res : [];
  } catch {
    if (documentIds.length === 1) return [];
    const settled = await Promise.all(
      documentIds.map((documentId) =>
        chrome.scripting
          .executeScript({
            ...details,
            target: {
              tabId,
              documentIds: [documentId]
            }
          })
          .catch(() => [])
      )
    );
    return settled.flat();
  }
}

async function syncSingleTabDocuments(
  targetTabId,
  origins,
  targetOrigins,
  currentExclude,
  excludedPatterns,
  optionalFiles,
  injectOptional,
  tabFileFallbackUrl
) {
  const probed = await probeTabDocuments(targetTabId);
  const hasAllUrls = origins.includes('<all_urls>');
  const newContentDocIds = [];
  const fullMainDocIds = [];
  const reenableDocIds = [];
  const optionalOnlyDocIds = [];

  // Security: entry.documentId is browser-generated and already passed host-permission
  // checks for targetTabId; probeDocumentState runs in the isolated world where location
  // is unforgeable, preventing activeTab grants from injecting into unpermitted frames.
  for (const entry of probed) {
    const documentId = entry?.documentId;
    if (typeof documentId !== 'string' || !Array.isArray(entry.result)) {
      continue;
    }
    const [rawUrl, contentState] = entry.result;
    if (
      typeof rawUrl !== 'string' ||
      (contentState !== 0 &&
        contentState !== 1 &&
        contentState !== 2 &&
        contentState !== 3)
    ) {
      continue;
    }
    if (contentState === 3) continue;
    const docUrl = parseMatchableUrl(rawUrl, tabFileFallbackUrl);
    const isPermitted =
      docUrl !== null
        ? isUrlPermitted(docUrl, origins, excludedPatterns)
        : hasAllUrls && currentExclude.length === 0;
    if (!isPermitted) continue;
    if (
      targetOrigins !== null &&
      docUrl !== null &&
      !matchesAnyPattern(docUrl, targetOrigins)
    ) {
      continue;
    }
    const allowMainWorld =
      docUrl === null || !matchesAnyPattern(docUrl, unsupportedWindowScripts);
    if (contentState === 0) {
      newContentDocIds.push(documentId);
      if (allowMainWorld) fullMainDocIds.push(documentId);
    } else if (contentState === 2) {
      if (allowMainWorld) fullMainDocIds.push(documentId);
      reenableDocIds.push(documentId);
    } else if (
      contentState === 1 &&
      injectOptional &&
      allowMainWorld &&
      optionalFiles.length > 0
    ) {
      optionalOnlyDocIds.push(documentId);
    }
  }

  const [injectedContent, , injectedOptional] = await Promise.all([
    executeInDocuments(targetTabId, newContentDocIds, {
      files: ['ContentScript.js'],
      injectImmediately: true
    }),
    executeInDocuments(targetTabId, fullMainDocIds, {
      files: ['WindowScript.js', ...optionalFiles],
      world: 'MAIN',
      injectImmediately: true
    }),
    executeInDocuments(targetTabId, optionalOnlyDocIds, {
      files: optionalFiles,
      world: 'MAIN',
      injectImmediately: true
    })
  ]);

  const enableResponses =
    reenableDocIds.length > 0
      ? await Promise.all(
          reenableDocIds.map((documentId) =>
            chrome.tabs
              .sendMessage(targetTabId, {type: 'enable'}, {documentId})
              .catch(() => null)
          )
        )
      : [];

  const newDocuments = injectedContent
    .filter((r) => r?.result === true && typeof r.documentId === 'string')
    .map((r) => ({tabId: targetTabId, documentId: r.documentId}));
  const syncedOptionalDocs = injectedOptional
    .filter((r) => typeof r?.documentId === 'string')
    .map((r) => ({
      tabId: targetTabId,
      documentId: r.documentId
    }));
  const reenabledAny = enableResponses.includes('true');

  return {newDocuments, reenabledAny, syncedOptionalDocs};
}

async function cleanupDisabledSubframeState(tab, isTopFrame = false) {
  const tabId = tab.id;
  let changed = false;
  if (state.micTabs.has(tabId) && (await send(tabId, 'hasMic')) !== 'true') {
    await onMicStop(tabId, tab);
    changed = true;
  }
  if (
    (state.media.has(tabId) ||
      state.pendingMedia.has(tabId) ||
      state.mutedTabs.has(tabId) ||
      state.mutedMedia.has(tabId) ||
      pendingWebAudio.has(tabId) ||
      (isTopFrame && state.backgroundaudio.has(tabId))) &&
    (await send(tabId, 'isplaying')) !== 'true'
  ) {
    // Security: Never let a disabled child subframe unmute a muteonpause-muted tab.
    const hadMutedMedia = state.mutedMedia.delete(tabId);
    const unmutedSelf =
      isTopFrame && hasProperty(options, 'muteonpause') && hadMutedMedia;
    if (unmutedSelf) {
      setTabMuted(tabId, false);
    }
    clearTabMediaState(tabId);
    const inTrackedWindow =
      state.autoPauseWindow === null || state.autoPauseWindow === tab.windowId;
    const isMuted = Boolean(tab.mutedInfo?.muted && !unmutedSelf);
    const pipId = getPiPTabId(tabId);
    const pipTab =
      pipId !== null ? await chrome.tabs.get(pipId).catch(() => null) : null;
    const audible = Boolean(
      !isMuted &&
      (tab.audible || pipTab?.audible || state.audiblePiP.has(tabId))
    );
    if (inTrackedWindow && !state.ignoredTabs.has(tabId) && audible) {
      state.otherTabs.add(tabId);
      if (hasProperty(options, 'ignoreother')) {
        onPause(tabId);
      } else if (state.mediaPlaying === tabId) {
        state.mediaPlaying = null;
        state.heldByOther = true;
      }
    } else {
      const removedOther = state.otherTabs.delete(tabId);
      if (!onPause(tabId) && removedOther) {
        maybeResumeAfterHold();
      }
    }
    changed = true;
  }
  return changed;
}

async function verifySenderDocumentAccess(
  sender,
  senderTab,
  checkPermissions,
  permittedOrigins = null
) {
  const tabFileFallbackUrl =
    (sender.tab.url?.startsWith('file:')
      ? parseMatchableUrl(sender.tab.url)
      : null) ??
    (senderTab.url?.startsWith('file:')
      ? parseMatchableUrl(senderTab.url)
      : null);
  const senderUrl =
    parseMatchableUrl(sender.url) ??
    parseMatchableUrl(sender.origin, tabFileFallbackUrl);
  let permitted = true;
  if (checkPermissions) {
    if (Array.isArray(permittedOrigins)) {
      permitted =
        senderUrl !== null
          ? matchesAnyPattern(senderUrl, permittedOrigins)
          : permittedOrigins.includes('<all_urls>');
    } else {
      const originPattern =
        senderUrl !== null ? toOriginPattern(senderUrl) : '<all_urls>';
      permitted =
        originPattern !== null &&
        (await chrome.permissions
          .contains({origins: [originPattern]})
          .catch(() => false));
    }
  }
  let excluded = false;
  if (permitted) {
    const currentExclude = await getExclude();
    const excludedPatterns = currentExclude.concat(unsupportedScripts);
    excluded =
      senderUrl !== null
        ? matchesAnyPattern(senderUrl, excludedPatterns)
        : currentExclude.length > 0;
  }
  if (!permitted || excluded) {
    await chrome.tabs
      .sendMessage(
        sender.tab.id,
        {type: 'disable'},
        {documentId: sender.documentId}
      )
      .catch(() => {});
    const isTopFrame = sender.frameId === 0 && sender.tab.id === senderTab.id;
    if (await cleanupDisabledSubframeState(senderTab, isTopFrame)) {
      save();
    }
  }
}

function isTrackableTab(tab) {
  if (!tab.id || state.pipOpeners.has(tab.id)) return false;
  if (!tab.url) return true;
  return (
    /^(?:https?|file|ftp|blob|data):/i.test(tab.url) ||
    /^about:(?:blank|srcdoc)(?:[?#]|$)/i.test(tab.url)
  );
}

async function syncExtensionScripts({
  injectOptional = false,
  targetOrigins = null
} = {}) {
  await initializationCompletePromise;
  const origins = await syncContentScripts();
  if (origins.length === 0) return;
  const scopedOrigins =
    !injectOptional &&
    Array.isArray(targetOrigins) &&
    targetOrigins.length > 0 &&
    !targetOrigins.includes('<all_urls>')
      ? targetOrigins
      : null;
  const currentExclude = await getExclude();
  const excludedPatterns = currentExclude.concat(unsupportedScripts);
  const tabs = await chrome.tabs.query({discarded: false});
  let stateChanged = false;
  if (state.activeTab === null) {
    const lastFocused =
      state.autoPauseWindow === null
        ? await chrome.windows.getLastFocused().catch(() => null)
        : null;
    const targetWindowId = state.autoPauseWindow ?? lastFocused?.id;
    const active = tabs.find(
      (t) =>
        t.active &&
        t.id &&
        t.windowId === targetWindowId &&
        !state.pipOpeners.has(t.id) &&
        !state.ignoredTabs.has(t.id)
    );
    if (active) {
      state.activeTab = active.id;
      state.activeWindowId = active.windowId;
      stateChanged = true;
    }
  }
  const optionalFiles = getOptionalScriptFiles();
  await Promise.all(
    tabs.map(async (tab) => {
      if (!isTrackableTab(tab)) return;
      const tabParsedUrl = parseMatchableUrl(tab.url);
      const tabFileFallbackUrl =
        tabParsedUrl?.protocol === 'file:' ? tabParsedUrl : null;
      const pipId = getPiPTabId(tab.id);
      const results = await Promise.all([
        syncSingleTabDocuments(
          tab.id,
          origins,
          scopedOrigins,
          currentExclude,
          excludedPatterns,
          optionalFiles,
          injectOptional,
          tabFileFallbackUrl
        ),
        pipId !== null
          ? syncSingleTabDocuments(
              pipId,
              origins,
              scopedOrigins,
              currentExclude,
              excludedPatterns,
              optionalFiles,
              injectOptional,
              tabFileFallbackUrl
            )
          : null
      ]);
      const newDocuments = [];
      const syncedOptionalDocs = [];
      let reenabledAny = false;
      for (const res of results) {
        if (!res) continue;
        newDocuments.push(...res.newDocuments);
        syncedOptionalDocs.push(...res.syncedOptionalDocs);
        if (res.reenabledAny) reenabledAny = true;
      }
      const reattached = newDocuments.length > 0 || reenabledAny;
      if (newDocuments.length > 0) {
        stateChanged = true;
        await reattachTab(tab, newDocuments);
      } else if (reenabledAny) {
        stateChanged = true;
        await reattachTab(tab, false);
      }
      if (syncedOptionalDocs.length > 0) {
        const syncTasks = [];
        if (hasProperty(options, 'pauseonmic') && !state.micTabs.has(tab.id)) {
          for (const {tabId: docTabId, documentId} of syncedOptionalDocs) {
            syncTasks.push(
              chrome.tabs
                .sendMessage(docTabId, {type: 'syncMic'}, {documentId})
                .catch(() => {})
            );
          }
        }
        if (
          !reattached &&
          hasProperty(options, 'webaudio') &&
          (tab.audible || state.audiblePiP.has(tab.id)) &&
          !state.media.has(tab.id)
        ) {
          const webAudioBody = hasProperty(options, 'ignoreshort')
            ? 'ignoreshort'
            : true;
          for (const {tabId: docTabId, documentId} of syncedOptionalDocs) {
            syncTasks.push(
              chrome.tabs
                .sendMessage(
                  docTabId,
                  {type: 'audible', body: webAudioBody},
                  {documentId}
                )
                .catch(() => {})
            );
          }
        }
        await Promise.all(syncTasks);
      }
    })
  );
  if (stateChanged) save();
}

function updateExtensionScripts(syncOptions) {
  return queueScriptSync(() => syncExtensionScripts(syncOptions));
}

function handleExcludeChange(prevExclude, nextExclude) {
  return queueScriptSync(async () => {
    await initializationCompletePromise;
    const addedExclusions = nextExclude.filter((p) => !prevExclude.includes(p));
    const removedExclusions = prevExclude.filter(
      (p) => !nextExclude.includes(p)
    );
    if (removedExclusions.length > 0) {
      await syncExtensionScripts({targetOrigins: removedExclusions});
    }
    if (addedExclusions.length === 0) return;
    const origins =
      removedExclusions.length > 0
        ? (await chrome.permissions.getAll()).origins
        : await syncContentScripts();
    if (origins.length === 0) return;
    const tabs = await chrome.tabs.query({discarded: false});
    allowPong(false);
    await Promise.all(
      tabs.map((tab) => (isTrackableTab(tab) ? send(tab.id, 'ping') : null))
    );
    scheduleClosePong();
  });
}

function handlePermissionsAdded(permissions) {
  pongPermittedOrigins = null;
  return updateExtensionScripts({
    targetOrigins: Array.isArray(permissions?.origins)
      ? permissions.origins
      : null
  });
}

function handlePermissionsRemoved() {
  return queueScriptSync(async () => {
    await initializationCompletePromise;
    const [origins, tabs] = await Promise.all([
      syncContentScripts(),
      chrome.tabs.query({discarded: false})
    ]);
    if (origins.length === 0) {
      await Promise.all(
        tabs.map((tab) => (isTrackableTab(tab) ? disableTab(tab) : null))
      );
      save();
      return;
    }
    allowPong(true, origins);
    await Promise.all(
      tabs.map((tab) => (isTrackableTab(tab) ? send(tab.id, 'ping') : null))
    );
    scheduleClosePong();
  });
}

function resumeFromLock() {
  if (!state.locked) return;
  state.locked = false;
  const {tabId, force} = getStoredPreferred();
  resumeFromHold(tabId, force);
  save();
}

async function checkIdle(userState) {
  await initializationCompletePromise;
  if (!hasProperty(options, 'checkidle')) return;
  if (userState === 'locked') {
    if (state.locked) return;
    // Security: While locked, no media should be playing and state.locked should stay true.
    state.locked = true;
    if (
      state.mediaPlaying !== null &&
      !state.micTabs.has(state.mediaPlaying) &&
      !state.otherTabs.has(state.mediaPlaying)
    ) {
      state.lastLocked = state.mediaPlaying;
      state.lastPlaying = state.mediaPlaying;
    }
    state.mediaPlaying = null;
    save();
    // Pause everything
    await pauseAll();
  } else if (state.locked) {
    resumeFromLock();
  }
}

if (chrome.idle) {
  chrome.idle.onStateChanged.addListener(checkIdle);
}

chrome.permissions.onAdded.addListener(handlePermissionsAdded);
chrome.permissions.onRemoved.addListener(handlePermissionsRemoved);
