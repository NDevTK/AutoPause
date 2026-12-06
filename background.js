/* global chrome */
import {
  isUrlPermitted,
  isValidPatternPort,
  matchesAnyPattern,
  normalizeMatchPattern
} from './match-pattern.js';
import {
  authorizePendingTab,
  clearLegacyMedia,
  clearTabMedia,
  clearTabMuteFlags,
  createState,
  deauthorizePendingTab,
  getBroadcastTargets,
  getResumeTab,
  getStoredPreferred,
  hasAnyAudibleMedia,
  hasAnyTrackedMedia,
  hasMutedMedia,
  hasResumableMedia,
  hydrateSessionState,
  isAudibleMedia,
  isPausedByUs,
  isPausedPending,
  isPendingAuthorized,
  isPendingMedia,
  isSelfMuted,
  isTabMuted,
  markAudibleMedia,
  markPendingMedia,
  markSelfMuted,
  markTabMuted,
  markTabPausedByUs,
  markTabUnpaused,
  promoteAudibleTab,
  serializeEngineState,
  serializeUiState,
  transferPiPMedia,
  updateLegacyMedia
} from './playback-state.js';

const validatePort =
  location.protocol === 'moz-extension:' ? () => false : isValidPatternPort;

var state = createState();

const resumelimit = 5;
const shortMediaDuration = 3; // seconds
const shortMediaDebounce = 5000; // ms, for tabs without content script access
const pendingAudible = new Map();
const pendingWebAudio = new Map();
const pendingPiPTokens = new Map();
const tabEventSeq = new Map();
const micEventSeq = new Map();
const messageAllowList = new Set();
const seenPongDocs = new Set();
let pongCheckPermissions = false;
let pongPermittedOrigins = null;
let pongCloseTimer = null;
const lastResumed = new Map();
let focusTimer = null;

var options = {};

function getTabEventSeq(id) {
  return tabEventSeq.get(id) ?? 0;
}

function bumpTabEventSeq(id) {
  const next = (tabEventSeq.get(id) ?? 0) + 1;
  tabEventSeq.set(id, next);
  return next;
}

function getMicEventSeq(id) {
  return micEventSeq.get(id) ?? 0;
}

function bumpMicEventSeq(id) {
  const next = (micEventSeq.get(id) ?? 0) + 1;
  micEventSeq.set(id, next);
  return next;
}

let resolveInitialization;
const initializationCompletePromise = new Promise((resolve) => {
  resolveInitialization = resolve;
});

let engineSavePending = false;
let activeSavePending = false;
let sessionFlushScheduled = false;
let lastSavedUiJson = null;

function scheduleSessionFlush() {
  if (sessionFlushScheduled) return;
  sessionFlushScheduled = true;
  queueMicrotask(() => {
    sessionFlushScheduled = false;
    const writeEngine = engineSavePending;
    const writeActive = activeSavePending || writeEngine;
    engineSavePending = false;
    activeSavePending = false;
    if (!writeEngine && !writeActive) return;
    const payload = {};
    if (writeEngine) {
      payload.engine = serializeEngineState(state);
      const uiSnapshot = serializeUiState(state);
      const nextUiJson = JSON.stringify(uiSnapshot);
      if (nextUiJson !== lastSavedUiJson) {
        lastSavedUiJson = nextUiJson;
        payload.ui = uiSnapshot;
      }
    }
    if (writeActive) {
      payload.active = {
        activeTab: state.activeTab,
        activeWindowId: state.activeWindowId
      };
    }
    chrome.storage.session.set(payload);
  });
}

function save() {
  engineSavePending = true;
  scheduleSessionFlush();
}

function saveActive() {
  activeSavePending = true;
  scheduleSessionFlush();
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
    chrome.storage.session.get(['engine', 'ui', 'active']),
    chrome.storage.sync.get('options')
  ]);
  hydrateSessionState(state, result);
  lastSavedUiJson = JSON.stringify(serializeUiState(state));
  if (typeof result2.options === 'object' && result2.options !== null) {
    options = Object.assign({}, result2.options);
  }
  if (state.manualPaused) updateBadge();
  resolveInitialization();
}

restore();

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
    const {tabId, force} = getStoredPreferred(state);
    resumePlayback({
      preferredTab: tabId,
      forcePreferred: force,
      fromHold: true
    });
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
    let changed = false;
    for (const [id, entry] of state.tabs) {
      if (entry.selfMuted) {
        clearTabMuteFlags(state, id);
        setTabMuted(id, false);
        changed = true;
      }
    }
    if (changed) save();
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
    syncLegacyMedia();
    save();
  } else if (
    hasProperty(prevOptions, 'resumelimit') &&
    !hasProperty(options, 'resumelimit') &&
    clearLegacyMedia(state)
  ) {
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

function onMute(tabId, resumeOnUnmute = false) {
  markTabMuted(state, tabId, resumeOnUnmute);
  // Pause hidden muted tabs.
  if (!state.otherTabs.has(tabId) && !hasProperty(options, 'nopermission')) {
    send(tabId, 'hidden');
  }
  onPause(tabId);
  save();
}

function releaseTab(tabId) {
  bumpTabEventSeq(tabId);
  const wasTracked =
    isAudibleMedia(state, tabId) ||
    isPendingMedia(state, tabId) ||
    isTabMuted(state, tabId);
  markTabUnpaused(state, tabId);
  const {hadSelfMuted} = clearTabMuteFlags(state, tabId);
  if (hasProperty(options, 'muteonpause') && hadSelfMuted) {
    setTabMuted(tabId, false);
  }
  if (wasTracked) {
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
  if ((tab.audible || pipTab?.audible) && !isAudibleMedia(state, tabId)) {
    await applyAudibleChange(
      tab,
      true,
      Boolean(!tab.audible && pipTab?.audible)
    );
  }
}

async function disableTab(tab) {
  if (!tab.id || state.pipOpeners.has(tab.id)) return;
  const {hadSelfMuted} = clearTabMuteFlags(state, tab.id);
  const unmutedSelf = hasProperty(options, 'muteonpause') && hadSelfMuted;
  if (unmutedSelf) {
    setTabMuted(tab.id, false);
  }
  if (!tab.discarded) send(tab.id, 'disable');
  const hadMic = state.micTabs.delete(tab.id);
  if (hadMic) bumpMicEventSeq(tab.id);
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
    if (hadMic) bumpMicEventSeq(tabId);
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
        if (state.micTabs.delete(tab.id)) {
          bumpMicEventSeq(tab.id);
          removedAnyMic = true;
        }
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
    const {tabId, force} = getStoredPreferred(state);
    resumePlayback({
      preferredTab: tabId,
      forcePreferred: force,
      fromHold: true
    });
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
  transferPiPMedia(state, pipId, openerId, allowed);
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
    case 'hidden': {
      if (!isTabMuted(state, senderTab.id)) break;
      const seqSnap = getTabEventSeq(senderTab.id);
      if (await visiblePopup(senderTab.id)) break;
      if (getTabEventSeq(senderTab.id) !== seqSnap) break;
      if (isTabMuted(state, senderTab.id)) {
        // Pause hidden muted tabs without mutating tab mute state or discarding.
        send(senderTab.id, 'pause');
      }
      break;
    }
    case 'play':
      bumpTabEventSeq(senderTab.id);
      if (senderTab.mutedInfo.muted || sender.tab.mutedInfo.muted) {
        onMute(senderTab.id, true);
      } else {
        // Ignore short media (e.g. notification sounds) when option is enabled.
        if (
          hasProperty(options, 'ignoreshort') &&
          isFinite(message.duration) &&
          message.duration > 0 &&
          message.duration < shortMediaDuration
        )
          break;
        clearTabMuteFlags(state, senderTab.id);
        if (sender.tab.audible && sender.tab.id !== senderTab.id) {
          state.audiblePiP.add(senderTab.id);
        }
        const isAudibleNow = Boolean(
          senderTab.audible || state.audiblePiP.has(senderTab.id)
        );
        if (isAudibleNow) {
          markAudibleMedia(state, senderTab.id);
        } else {
          markPendingMedia(state, senderTab.id, false);
        }
        markTabUnpaused(state, senderTab.id);
        save();
        onPlay(senderTab, message.body, message.userActivation);
      }
      break;
    case 'playMuted': {
      const seqSnap = getTabEventSeq(senderTab.id);
      if (await isPlaying(senderTab.id)) break;
      if (getTabEventSeq(senderTab.id) !== seqSnap) break;
      onMute(senderTab.id, false);
      break;
    }
    case 'pause': {
      if (
        !state.tabs.has(senderTab.id) &&
        !pendingWebAudio.has(senderTab.id) &&
        !removedOther
      )
        break;
      const seqSnap = getTabEventSeq(senderTab.id);
      if (await isPlaying(senderTab.id)) break;
      if (getTabEventSeq(senderTab.id) !== seqSnap) break;
      remove(senderTab.id);
      break;
    }
    case 'micStart':
      if (hasProperty(options, 'pauseonmic')) onMicStart(senderTab);
      break;
    case 'micStop': {
      if (!state.micTabs.has(senderTab.id)) break;
      const micSeqSnap = getMicEventSeq(senderTab.id);
      if ((await send(senderTab.id, 'hasMic')) === 'true') break;
      if (getMicEventSeq(senderTab.id) !== micSeqSnap) break;
      await onMicStop(senderTab.id, senderTab);
      break;
    }
    case 'webaudio':
      if (
        hasProperty(options, 'webaudio') &&
        !isAudibleMedia(state, senderTab.id) &&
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
            if (!hasProperty(options, 'webaudio') || isAudibleMedia(state, id))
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
  tabEventSeq.delete(oldId);
  micEventSeq.delete(oldId);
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
  bumpMicEventSeq(tab.id);
  state.micTabs.add(tab.id);
  if (state.locked || state.manualPaused) {
    save();
    return;
  }
  if (
    (state.mediaPlaying !== null && state.mediaPlaying !== tab.id) ||
    hasAnyTrackedMedia(state)
  ) {
    state.heldByMic = true;
  }
  const selfAudibleMedia =
    !tab.mutedInfo?.muted &&
    (tab.audible || state.audiblePiP.has(tab.id)) &&
    (isAudibleMedia(state, tab.id) ||
      (state.otherTabs.has(tab.id) && !hasProperty(options, 'ignoreother')));
  state.mediaPlaying = selfAudibleMedia ? tab.id : null;
  if (tab.id === state.activeTab) state.lastPlaying = null;
  pauseOther(tab.id, false);
  save();
}

async function onMicStop(id, tabHint = null) {
  if (!state.micTabs.has(id)) return;
  bumpMicEventSeq(id);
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
    (isAudibleMedia(state, id) ||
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
    resumePlayback({excludeTab: id});
    state.heldByMic = false;
  } else {
    maybeResumeAfterHold();
  }
  save();
}

function syncLegacyMedia() {
  if (!hasProperty(options, 'resumelimit')) return;
  updateLegacyMedia(state, resumelimit);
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
    markTabUnpaused(state, tab.id);
    if (!tab.audible && !state.audiblePiP.has(tab.id)) {
      if (authorizePendingTab(state, tab.id)) save();
    } else if (state.mediaPlaying === null && isAudibleMedia(state, tab.id)) {
      state.mediaPlaying = tab.id;
      save();
    }
    return;
  }
  // Don't allow a different tab to hijack active media.
  if (denyPlay(tab, userActivation)) {
    deauthorizePendingTab(state, tab.id);
    return pause(tab.id);
  }

  markTabUnpaused(state, tab.id);

  if (hasProperty(options, 'muteonpause')) {
    clearTabMuteFlags(state, tab.id);
    setTabMuted(tab.id, false);
  }

  if (hasProperty(options, 'permediapause') && id.length === 36)
    send(tab.id, 'pauseOther', id);

  // Wait for browser-confirmed audio output before claiming mediaPlaying, incrementing playSeq, or pausing other tabs.
  if (!tab.audible && !state.audiblePiP.has(tab.id)) {
    authorizePendingTab(state, tab.id);
    save();
    return;
  }

  const wasTracked =
    isAudibleMedia(state, tab.id) || isPendingMedia(state, tab.id);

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
  if (wasTracked) {
    promoteAudibleTab(state, tab.id, state.playSeq);
  }
  syncLegacyMedia();
  // Pause all other media.
  pauseOther(tab.id);
  save();
}

function onPause(id) {
  if (state.micTabs.has(id)) return false;
  // Ignore event from other tabs.
  if (id === state.mediaPlaying) {
    state.lastPlaying = id;
    resumePlayback({excludeTab: id});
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
    !isAudibleMedia(state, tab.id) &&
    !isPendingMedia(state, tab.id) &&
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

  if (hasResumableMedia(state, tab.id) || isTabMuted(state, tab.id)) {
    if (isPausedPending(state, tab.id)) {
      authorizePendingTab(state, tab.id);
      save();
    }
    play(tab.id);
  } else if (state.otherTabs.has(tab.id)) {
    onPlay(tab);
  }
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
  if (hadMic) bumpMicEventSeq(id);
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
      if (!targetTab && hasAnyTrackedMedia(state)) {
        const resumeId = getResumeTab(state, options);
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
  if (deauthorizePendingTab(state, id)) save();
  // Security: Leaks to websites that a different tab is audible or that a shortcut was used. Boring DoS.
  if (hasProperty(options, 'nopermission')) {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (
      tab &&
      !tab.active &&
      !tab.discarded &&
      (isAudibleMedia(state, id) ||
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
  const needsSelfMute =
    hasProperty(options, 'muteonpause') &&
    isAudibleMedia(state, id) &&
    !isSelfMuted(state, id);
  if (isPausedByUs(state, id) && !needsSelfMute) return;
  if (needsSelfMute) {
    if (markSelfMuted(state, id)) save();
    setTabMuted(id, true);
  }
  if (isPausedByUs(state, id)) return;
  markTabPausedByUs(state, id);
  save();
  await send(id, 'pause');
}

function play(id, force) {
  bumpTabEventSeq(id);
  markTabUnpaused(state, id);
  // Security: If muteonpause is enabled, ensure a tab is not unmuted when not wanted.
  if (
    hasProperty(options, 'muteonpause') &&
    (isAudibleMedia(state, id) || isPendingMedia(state, id) || force)
  ) {
    if (clearTabMuteFlags(state, id).hadMutedMedia) save();
    setTabMuted(id, false);
  }
  if (hasProperty(options, 'disableresume') && !force) {
    send(id, 'allowplayback');
  } else {
    lastResumed.set(id, Date.now());
    send(id, 'play');
  }
}

function activateResumeTarget(result, force = false) {
  if (isAudibleMedia(state, result)) {
    state.mediaPlaying = result;
  } else {
    state.mediaPlaying = null;
    if (isPendingMedia(state, result)) {
      authorizePendingTab(state, result);
    }
  }
  play(result, force);
}

function switchMedia(force = false) {
  const result = getResumeTab(state, options, state.mediaPlaying);
  if (result !== null) {
    activateResumeTarget(result, force);
  } else {
    state.mediaPlaying = null;
  }
}

function resumePlayback({
  excludeTab = null,
  preferredTab = null,
  forcePreferred = false,
  fromHold = false
} = {}) {
  if (excludeTab !== null && excludeTab === state.mediaPlaying) {
    state.mediaPlaying = null;
  }
  if (state.locked || state.manualPaused) return;
  if (state.micTabs.size > 0) {
    state.heldByMic = true;
    return;
  }
  const blockedByOther =
    state.otherTabs.size > 0 && !hasProperty(options, 'ignoreother');
  if (blockedByOther) {
    if (
      fromHold ||
      hasAnyAudibleMedia(state) ||
      (state.activeTab !== null &&
        state.activeTab !== excludeTab &&
        isPausedPending(state, state.activeTab)) ||
      [...state.backgroundaudio].some((bgId) => isPausedPending(state, bgId))
    ) {
      state.heldByOther = true;
    }
    if (
      state.activeTab !== null &&
      state.activeTab !== excludeTab &&
      (hasResumableMedia(state, state.activeTab) ||
        isTabMuted(state, state.activeTab))
    ) {
      releaseTab(state.activeTab);
    }
    return;
  }

  if (fromHold) {
    state.heldByMic = false;
    state.heldByOther = false;
    state.lastToggled = null;
    state.lastLocked = null;
  }

  const hasPreferred =
    preferredTab !== null &&
    hasResumableMedia(state, preferredTab) &&
    !state.ignoredTabs.has(preferredTab);

  if (
    (!hasPreferred || !forcePreferred) &&
    hasProperty(options, 'disableresume')
  ) {
    if (
      state.activeTab !== null &&
      state.activeTab !== excludeTab &&
      (hasResumableMedia(state, state.activeTab) ||
        isTabMuted(state, state.activeTab))
    ) {
      play(state.activeTab);
    }
    return;
  }

  const result = hasPreferred
    ? preferredTab
    : getResumeTab(state, options, excludeTab);
  if (result === null) {
    if (
      state.activeTab !== null &&
      state.activeTab !== excludeTab &&
      isTabMuted(state, state.activeTab)
    ) {
      play(state.activeTab);
    }
    return;
  }

  if (
    hasProperty(options, 'multipletabs') &&
    state.backgroundaudio.size === 0
  ) {
    state.mediaPlaying = isAudibleMedia(state, result) ? result : null;
    // Resume all non-legacy tabs when multipletabs is enabled.
    for (const [tabId, entry] of state.tabs) {
      if (
        entry.phase === 'audible' &&
        tabId !== excludeTab &&
        (!entry.legacy || (fromHold && tabId === result))
      ) {
        play(tabId, forcePreferred);
      }
    }
    if (isPendingMedia(state, result)) {
      authorizePendingTab(state, result);
      play(result, forcePreferred);
    }
    return;
  }

  activateResumeTarget(result, forcePreferred);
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
      const mediaSeqSnap = getTabEventSeq(openerId);
      if (
        (isAudibleMedia(state, openerId) || isPendingMedia(state, openerId)) &&
        !(await isPlaying(openerId)) &&
        getTabEventSeq(openerId) === mediaSeqSnap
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
      const micSeqSnap = getMicEventSeq(openerId);
      if (
        state.micTabs.has(openerId) &&
        (await send(openerId, 'hasMic')) !== 'true' &&
        getMicEventSeq(openerId) === micSeqSnap
      ) {
        await onMicStop(openerId);
      }
    }
    if (state.ignoredTabs.delete(tabId)) changed = true;
    if (state.audiblePiP.delete(tabId)) changed = true;
    const hadMic = state.micTabs.delete(tabId);
    if (hadMic) changed = true;
    if (remove(tabId)) changed = true;
    tabEventSeq.delete(tabId);
    micEventSeq.delete(tabId);
    if (hadMic && maybeResumeAfterHold()) changed = true;
    if (changed) save();
  }, 200);
});

function clearTabMediaState(tabId) {
  bumpTabEventSeq(tabId);
  const changed = clearTabMedia(state, tabId);
  lastResumed.delete(tabId);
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
    bumpTabEventSeq(tabId);
    markTabUnpaused(state, tabId);
    lastResumed.delete(tabId);
    const wasAuthorized = deauthorizePendingTab(state, tabId);
    if (wasAuthorized) stateChanged = true;
    if (isPendingMedia(state, tabId)) {
      markAudibleMedia(state, tabId);
      stateChanged = true;
    }
    if ((state.locked || state.manualPaused) && isAudibleMedia(state, tabId)) {
      if (stateChanged) save();
      pause(tabId);
      return;
    }
    // If no play message was received from the content script, assume there's no permission.
    if (!isAudibleMedia(state, tabId)) {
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
            if (isAudibleMedia(state, tabId) || state.ignoredTabs.has(tabId)) {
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
    if (deauthorizePendingTab(state, tabId)) stateChanged = true;
    const resumedAt = lastResumed.get(tabId);
    if (resumedAt !== undefined) {
      lastResumed.delete(tabId);
      const seqSnap = getTabEventSeq(tabId);
      if (
        Date.now() - resumedAt < 250 &&
        isAudibleMedia(state, tabId) &&
        (await isPlaying(tabId))
      ) {
        if (stateChanged) save();
        return;
      }
      if (
        getTabEventSeq(tabId) !== seqSnap ||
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
    if (isAudibleMedia(state, tabId) || isPendingMedia(state, tabId))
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
    !isAudibleMedia(state, tabId) &&
    !isPendingMedia(state, tabId) &&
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
    if (hadMic) {
      bumpMicEventSeq(tabId);
      discardedChanged = true;
    }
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
    if (changeInfo.mutedInfo.muted && isAudibleMedia(state, tabId)) {
      if (selfMuted) {
        if (markSelfMuted(state, tabId)) save();
      } else {
        onMute(tabId, true);
      }
    } else if (changeInfo.mutedInfo.muted && isPendingMedia(state, tabId)) {
      if (!selfMuted) {
        onMute(tabId, false);
      }
    }
    // If the tab gets unmuted, resume it.
    else if (!changeInfo.mutedInfo.muted && hasMutedMedia(state, tabId)) {
      clearTabMuteFlags(state, tabId);
      const isAudibleNow = Boolean(tab.audible || state.audiblePiP.has(tabId));
      if (isAudibleNow) {
        markAudibleMedia(state, tabId);
      } else if (!isAudibleMedia(state, tabId)) {
        markPendingMedia(state, tabId, false);
      }
      if (
        state.locked ||
        state.manualPaused ||
        (state.micTabs.size > 0 && !state.micTabs.has(tabId))
      ) {
        if (isAudibleNow) {
          markTabUnpaused(state, tabId);
          pause(tabId);
        }
      } else {
        if (!isAudibleNow) {
          authorizePendingTab(state, tabId);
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
      !isAudibleMedia(state, tabId) &&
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
  if (isPendingAuthorized(state, tab.id)) return false;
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
  const noPerm = hasProperty(options, 'nopermission');
  const muteOnPause = hasProperty(options, 'muteonpause');
  const initialPlaying = state.mediaPlaying;
  const tasks = [];
  for (const [id, entry] of state.tabs) {
    if (entry.phase !== 'audible' && entry.phase !== 'pending') continue;
    if (auto && id === exclude) continue;
    if (
      !noPerm &&
      entry.pausedByUs &&
      !entry.authorized &&
      !(muteOnPause && entry.phase === 'audible' && !entry.selfMuted)
    ) {
      continue;
    }
    tasks.push(
      (async () => {
        if (await denyPause(id, exclude, skipLast, allowbg, auto)) return;
        if (
          auto &&
          state.mediaPlaying !== initialPlaying &&
          id === state.mediaPlaying
        ) {
          return;
        }
        await pause(id);
      })()
    );
  }
  // Expand scope of pause to otherTabs if discarding is enabled.
  if (noPerm && !hasProperty(options, 'ignoreother')) {
    for (const id of state.otherTabs) {
      if (auto && id === exclude) continue;
      tasks.push(
        (async () => {
          if (await denyPause(id, exclude, skipLast, allowbg, auto)) return;
          if (
            auto &&
            state.mediaPlaying !== initialPlaying &&
            id === state.mediaPlaying
          ) {
            return;
          }
          await pause(id);
        })()
      );
    }
  }
  await Promise.all(tasks);
}

async function Broadcast(message) {
  for (const id of getBroadcastTargets(state)) {
    send(id, message);
  }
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
  const micSeqSnap = getMicEventSeq(tabId);
  if (
    state.micTabs.has(tabId) &&
    (await send(tabId, 'hasMic')) !== 'true' &&
    getMicEventSeq(tabId) === micSeqSnap
  ) {
    await onMicStop(tabId, tab);
    changed = true;
  }
  const mediaSeqSnap = getTabEventSeq(tabId);
  if (
    (state.tabs.has(tabId) ||
      pendingWebAudio.has(tabId) ||
      (isTopFrame && state.backgroundaudio.has(tabId))) &&
    (await send(tabId, 'isplaying')) !== 'true' &&
    getTabEventSeq(tabId) === mediaSeqSnap
  ) {
    // Security: Never let a disabled child subframe unmute a muteonpause-muted tab.
    const {hadSelfMuted} = clearTabMuteFlags(state, tabId);
    const unmutedSelf =
      isTopFrame && hasProperty(options, 'muteonpause') && hadSelfMuted;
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
          !isAudibleMedia(state, tab.id)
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
  const {tabId, force} = getStoredPreferred(state);
  resumePlayback({
    preferredTab: tabId,
    forcePreferred: force,
    fromHold: true
  });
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
