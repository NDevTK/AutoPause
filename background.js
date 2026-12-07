/* global chrome */
var state = {};

const resumelimit = 5;
const shortMediaDuration = 3; // seconds
const shortMediaDebounce = 5000; // ms, for tabs without content script access
const pendingAudible = new Map();
const pendingWebAudio = new Map();
const pendingPiPTokens = new Map();
const pendingMicTabs = new Set();
const lastResumed = new Map();
let focusTimer = null;
const setItems = [
  'media',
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

state.media = new Set(); // List of tabs with media.
state.backgroundaudio = new Set();
state.mediaPlaying = null; // Tab ID of active media.
state.activeTab = null;
state.lastPlaying = null;
state.lastToggled = null;
state.otherTabs = new Set(); // Tab IDs of media with no permission to access.
state.mutedTabs = new Set(); // Tab IDs of all muted media.
state.ignoredTabs = new Set();
state.mutedMedia = new Set(); // Tab IDs of resumable muted media.
state.legacyMedia = new Set(); // Tab IDs of old media.
state.audiblePiP = new Set(); // Opener tab IDs whose documentPictureInPicture tab is audible.
state.pipOpeners = new Map(); // Document PiP tab ID -> opener tab ID.
state.micTabs = new Set(); // Tab IDs with an active microphone stream.
state.manualPaused = false;
state.autoPauseWindow = null;
state.locked = false;

let resolveInitialization;
const initializationCompletePromise = new Promise((resolve) => {
  resolveInitialization = resolve;
});

async function save() {
  let temp = Object.assign({}, state);
  for (let value of setItems) {
    temp[value] = [...temp[value]];
  }
  temp.pipOpeners = [...state.pipOpeners];
  let result = await chrome.storage.session.set({state: temp});
}

var exclude = [];

// https://github.com/NDevTK/AutoPause/issues/31
const unsupportedWindowScripts = ['https://*.netflix.com/*'];
const unsupportedScripts = [];

function updateBadge() {
  chrome.action.setBadgeText({text: state.manualPaused ? 'OFF' : ''});
}

async function restore() {
  const [result, result2] = await Promise.all([
    chrome.storage.session.get('state'),
    chrome.storage.sync.get(['options', 'exclude'])
  ]);
  if (typeof result.state === 'object' && result.state !== null) {
    // Support Set();
    for (let value of setItems) {
      result.state[value] = new Set(result.state[value]);
    }
    result.state.pipOpeners = Array.isArray(result.state.pipOpeners)
      ? new Map(result.state.pipOpeners)
      : new Map();
    state = Object.assign(state, result.state);
  }
  if (typeof result2.options === 'object' && result2.options !== null)
    options = result2.options;
  if (Array.isArray(result2.exclude)) exclude = result2.exclude;
  resolveInitialization();
}

restore();

// Security: chrome.storage.sync is not safe from website content scripts.
chrome.storage.onChanged.addListener(async (result, areaName) => {
  // Security: onChanged fires for every storage area; settings only live in sync.
  if (areaName !== 'sync') return;
  await initializationCompletePromise;
  if (
    typeof result.options === 'object' &&
    result.options !== null &&
    typeof result.options.newValue === 'object' &&
    result.options.newValue !== null
  ) {
    const prevOptions =
      typeof result.options.oldValue === 'object' &&
      result.options.oldValue !== null
        ? result.options.oldValue
        : {};
    options = result.options.newValue;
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
        if (state.media.has(id)) {
          state.mutedMedia.delete(id);
          state.mutedTabs.delete(id);
          setTabMuted(id, false);
        }
      }
      save();
    }
    if (
      !hasProperty(prevOptions, 'ignoreother') &&
      hasProperty(options, 'ignoreother') &&
      state.otherTabs.has(state.mediaPlaying)
    ) {
      onPause(state.mediaPlaying);
    }
    if (micChanged && !hasProperty(options, 'pauseonmic')) {
      pendingMicTabs.clear();
      if (state.micTabs.size > 0) {
        for (const id of [...state.micTabs]) onMicStop(id);
      }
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
  if (
    typeof result.exclude === 'object' &&
    result.exclude !== null &&
    Array.isArray(result.exclude.newValue)
  ) {
    const prevExclude = exclude;
    exclude = result.exclude.newValue;
    handleExcludeChange(prevExclude);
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
  await initializationCompletePromise;
  updateExtensionScripts({injectOptional: true});
  if (details.reason === 'install') {
    chrome.runtime.openOptionsPage();
  }
});

function onMute(tabId) {
  state.mutedTabs.add(tabId);
  state.media.delete(tabId);
  // Pause hidden muted tabs.
  pause(tabId, true);
  onPause(tabId);
  save();
}

function releaseTab(tabId) {
  const hadMutedMedia = state.mutedMedia.delete(tabId);
  if (hasProperty(options, 'muteonpause') && hadMutedMedia) {
    setTabMuted(tabId, false);
  }
  if (state.media.has(tabId) || state.mutedTabs.has(tabId)) {
    send(tabId, 'allowplayback');
  }
}

async function reattachTab(tab, newFrames = true) {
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
  }
  if (pipTab?.audible) state.audiblePiP.add(tabId);
  if (Array.isArray(newFrames)) {
    await Promise.all(
      newFrames.map((frameId) =>
        chrome.tabs.sendMessage(tabId, {type: 'new'}, {frameId}).catch(() => {})
      )
    );
  } else if (newFrames) {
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
  send(tab.id, 'disable');
  state.micTabs.delete(tab.id);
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
      onPause(tab.id);
    }
  } else {
    state.otherTabs.delete(tab.id);
    onPause(tab.id);
  }
}

function handleExcludeChange(prevExclude) {
  return queueScriptSync(async () => {
    await initializationCompletePromise;
    if (prevExclude.some((p) => !exclude.includes(p))) {
      await syncExtensionScripts();
    } else {
      await syncContentScripts();
    }
    const excludedTabs = await queryMatchingTabs(exclude);
    await Promise.all(excludedTabs.map((tab) => disableTab(tab)));
    save();
  });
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
    state.micTabs.delete(tabId);
    state.audiblePiP.delete(tabId);
    if (state.activeTab === tabId) state.activeTab = null;
    remove(tabId);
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
  const tabs = await chrome.tabs.query({});
  if (seq !== windowLimitSeq) return;
  const toReattach = [];
  let windowActiveTabId = null;
  for (const tab of tabs) {
    if (!tab.id || state.pipOpeners.has(tab.id)) continue;
    if (state.autoPauseWindow !== null) {
      if (tab.windowId !== state.autoPauseWindow) {
        releaseTab(tab.id);
        state.micTabs.delete(tab.id);
        state.audiblePiP.delete(tab.id);
        if (state.activeTab === tab.id) state.activeTab = null;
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
    if (state.activeTab === null) state.activeTab = windowActiveTabId;
  } else {
    const [activeTab] = await chrome.tabs
      .query({active: true, lastFocusedWindow: true})
      .catch(() => []);
    if (seq !== windowLimitSeq) return;
    if (activeTab && typeof activeTab.id === 'number' && activeTab.id >= 0) {
      const resolvedId = state.pipOpeners.get(activeTab.id) ?? activeTab.id;
      if (!state.ignoredTabs.has(resolvedId)) {
        state.activeTab = resolvedId;
      }
    }
  }
  for (const tab of toReattach) {
    await reattachTab(tab);
    if (seq !== windowLimitSeq) return;
  }
  save();
}

function setManualPaused(enabled = !state.manualPaused) {
  if (enabled === state.manualPaused) return;
  if (enabled) {
    state.manualPaused = true;
    state.lastToggled = state.mediaPlaying;
    state.mediaPlaying = null;
    updateBadge();
    pauseAll();
  } else {
    state.manualPaused = false;
    updateBadge();
    if (state.locked) {
      state.lastToggled = null;
      return;
    }
    if (state.micTabs.size > 0) {
      state.mediaPlaying = [...state.micTabs][state.micTabs.size - 1];
      state.lastToggled = null;
      return;
    }
    const fromToggled =
      state.lastToggled !== null &&
      state.media.has(state.lastToggled) &&
      !state.ignoredTabs.has(state.lastToggled);
    const result = fromToggled ? state.lastToggled : getResumeTab();
    state.lastToggled = null;
    if (!fromToggled && hasProperty(options, 'disableresume')) return;
    if (
      hasProperty(options, 'multipletabs') &&
      state.backgroundaudio.size === 0 &&
      state.media.size > 0
    ) {
      state.mediaPlaying = result;
      for (const tabId of state.media) play(tabId, true);
    } else if (result !== null) {
      // Ignore pause event due to this hotkey
      state.mediaPlaying = result;
      play(result, true);
    }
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
  state.otherTabs.delete(pipId);
  if (pendingAudible.has(pipId)) {
    clearTimeout(pendingAudible.get(pipId));
    pendingAudible.delete(pipId);
  }
  if (pendingWebAudio.has(pipId)) {
    clearTimeout(pendingWebAudio.get(pipId));
    pendingWebAudio.delete(pipId);
  }
  const allowed =
    !state.ignoredTabs.has(openerId) &&
    (state.autoPauseWindow === null ||
      state.autoPauseWindow === openerTab.windowId);
  if (allowed) {
    const unsupportedTabs = await queryMatchingTabs(
      unsupportedWindowScripts
    ).catch(() => []);
    if (!unsupportedTabs.some((t) => t.id === openerId)) {
      await chrome.scripting
        .executeScript({
          target: {tabId: pipId, allFrames: true},
          files: ['WindowScript.js', ...getOptionalScriptFiles()],
          world: 'MAIN',
          injectImmediately: true
        })
        .catch(() => {});
    }
  }
  if (allowed && openerTab.mutedInfo?.muted) {
    chrome.tabs.update(pipId, {muted: true}).catch(() => {});
  }
  if (state.media.delete(pipId) && allowed) {
    state.media.add(openerId);
    if (state.mediaPlaying === pipId) state.mediaPlaying = openerId;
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
  if (
    state.autoPauseWindow !== null &&
    state.autoPauseWindow !== senderTab.windowId
  )
    return;
  if (state.ignoredTabs.has(senderTab.id)) return;
  if (message.type === 'hidden') {
    if (!state.mutedTabs.has(senderTab.id)) return;
    if (await visiblePopup(senderTab.id)) return;
    if (state.mutedTabs.has(senderTab.id)) {
      // Pause hidden muted tabs.
      pause(senderTab.id);
    }
    save();
    return;
  }
  const hadOtherTab = state.otherTabs.delete(senderTab.id);
  switch (message.type) {
    case 'play':
      if (pendingAudible.has(senderTab.id)) {
        clearTimeout(pendingAudible.get(senderTab.id));
        pendingAudible.delete(senderTab.id);
      }
      if (senderTab.mutedInfo.muted || sender.tab.mutedInfo.muted) {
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
        state.media.add(senderTab.id);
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
        !hadOtherTab &&
        !state.media.has(senderTab.id) &&
        !state.mutedTabs.has(senderTab.id) &&
        !state.mutedMedia.has(senderTab.id) &&
        !state.backgroundaudio.has(senderTab.id) &&
        !state.legacyMedia.has(senderTab.id) &&
        !pendingAudible.has(senderTab.id) &&
        !pendingWebAudio.has(senderTab.id) &&
        state.mediaPlaying !== senderTab.id
      ) {
        return;
      }
      if (await isPlaying(senderTab.id)) break;
      remove(senderTab.id);
      break;
    case 'micStart':
      if (hasProperty(options, 'pauseonmic'))
        onMicStart(senderTab, message.userActivation);
      break;
    case 'micStop':
      pendingMicTabs.delete(senderTab.id);
      if (!state.micTabs.has(senderTab.id)) {
        if (hadOtherTab) save();
        return;
      }
      if ((await send(senderTab.id, 'hasMic')) === 'true') break;
      onMicStop(senderTab.id);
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
        pendingWebAudio.set(
          id,
          setTimeout(
            async () => {
              pendingWebAudio.delete(id);
              if (!hasProperty(options, 'webaudio') || state.media.has(id))
                return;
              const tab = await chrome.tabs.get(id).catch(() => null);
              if (tab && (tab.audible || state.audiblePiP.has(id)))
                send(id, 'audible', true);
            },
            hasProperty(options, 'ignoreshort') ? shortMediaDebounce : 2100
          )
        );
      }
      break;
  }
  save();
});

chrome.tabs.onReplaced.addListener(async (newId, oldId) => {
  await initializationCompletePromise;
  if (state.activeTab === oldId) state.activeTab = newId;
  if (state.ignoredTabs.has(oldId)) {
    state.ignoredTabs.add(newId);
    state.ignoredTabs.delete(oldId);
  }
  for (const [pipId, openerId] of state.pipOpeners) {
    if (pipId === oldId || openerId === oldId) {
      state.pipOpeners.delete(pipId);
    }
  }
  state.audiblePiP.delete(oldId);
  state.micTabs.delete(oldId);
  remove(oldId);
  save();
});

function onMicStart(tab, userActivation = false) {
  if (state.autoPauseWindow !== null && state.autoPauseWindow !== tab.windowId)
    return;
  if (state.ignoredTabs.has(tab.id)) return;
  if (!isTabPlayAllowed(tab, userActivation)) {
    pendingMicTabs.add(tab.id);
    return;
  }
  pendingMicTabs.delete(tab.id);
  state.micTabs.add(tab.id);
  if (state.locked || state.manualPaused) {
    save();
    return;
  }
  state.mediaPlaying = tab.id;
  if (tab.id === state.activeTab) state.lastPlaying = null;
  pauseOther(tab.id, false);
  save();
}

function onMicStop(id) {
  pendingMicTabs.delete(id);
  if (!state.micTabs.has(id)) return;
  state.micTabs.delete(id);
  if (
    !state.media.has(id) &&
    !state.otherTabs.has(id) &&
    !state.audiblePiP.has(id)
  ) {
    onPause(id);
  }
  save();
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
    !state.manualPaused
  )
    return;
  // Don't allow a different tab to hijack active media.
  if (denyPlay(tab, userActivation)) {
    return pause(tab.id);
  }
  state.mediaPlaying = tab.id;
  if (state.lastToggled === tab.id) state.lastToggled = null;

  if (hasProperty(options, 'muteonpause')) {
    state.mutedMedia.delete(tab.id);
    setTabMuted(tab.id, false);
  }

  if (hasProperty(options, 'permediapause') && id.length === 36)
    send(tab.id, 'pauseOther', id);

  if (tab.id == state.activeTab) state.lastPlaying = null;
  if (state.media.has(tab.id)) {
    state.legacyMedia.delete(tab.id);
    state.mutedTabs.delete(tab.id);
    // Make tab top priority.
    state.media.delete(tab.id);
    state.media.add(tab.id);
    if (hasProperty(options, 'resumelimit') && state.media.size > resumelimit) {
      state.legacyMedia.add(
        [...state.media][state.media.size - 1 - resumelimit]
      );
    }
  }
  // Pause all other media.
  if (tab.audible || state.audiblePiP.has(tab.id)) pauseOther(tab.id);
  save();
}

function onPause(id) {
  if (state.micTabs.has(id)) return;
  // Ignore event from other tabs.
  if (id === state.mediaPlaying) {
    state.lastPlaying = id;
    autoResume(id);
  }
  save();
}

let tabChangeSeq = 0;
let tabChangeApplied = 0;

async function tabChange(tab) {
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
    (!tab.url || tab.url === 'about:blank') &&
    !state.media.has(tab.id) &&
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

  state.activeTab = tab.id;
  save();

  if (hasProperty(options, 'ignoretabchange')) return;

  if (
    pendingMicTabs.delete(tab.id) &&
    hasProperty(options, 'pauseonmic') &&
    (await send(tab.id, 'hasMic')) === 'true'
  ) {
    onMicStart(tab, true);
  }

  if (hasProperty(options, 'pauseoninactive')) {
    // Pause all except the active, last playing and backgroundaudio tabs.
    pauseOther(tab.id, true, true);
  }

  if (
    state.locked ||
    state.manualPaused ||
    (state.micTabs.size > 0 && !state.micTabs.has(tab.id))
  ) {
    save();
    return;
  }

  if (state.media.has(tab.id) || state.mutedTabs.has(tab.id)) {
    play(tab.id);
  } else if (state.otherTabs.has(tab.id)) {
    onPlay(tab);
  }
  save();
}

function getResumeTab(exclude) {
  const tabs =
    state.backgroundaudio.size > 0 ||
    hasProperty(options, 'pauseoninactive') ||
    hasProperty(options, 'noauto')
      ? state.backgroundaudio
      : state.media;

  // Prefer the active tab
  if (state.media.has(state.activeTab) && state.activeTab !== exclude) {
    return state.activeTab;
  }

  const resumableMedia = Array.from(tabs).filter(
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
      save();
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
    await tabChange(tab);
  }, 200);
});

// Don't track unrelated windows.
chrome.tabs.onDetached.addListener(async (id) => {
  await initializationCompletePromise;
  if (state.autoPauseWindow === null) return;
  releaseTab(id);
  state.audiblePiP.delete(id);
  state.micTabs.delete(id);
  remove(id);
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
      // Go to an audible tab that's not active.
      const focusTab = (targetTab) => {
        const resolvedId = state.pipOpeners.get(targetTab.id) ?? targetTab.id;
        chrome.tabs
          .update(resolvedId, {active: true})
          .then((updated) => {
            const winId = updated?.windowId ?? targetTab.windowId;
            if (typeof winId === 'number') {
              chrome.windows.update(winId, {focused: true}).catch(() => {});
            }
          })
          .catch(() => {});
      };
      const query =
        state.autoPauseWindow !== null
          ? {audible: true, windowId: state.autoPauseWindow}
          : {audible: true};
      const currentWinId = commandTab?.windowId;
      chrome.tabs.query(query, (tabs) => {
        const candidates = (tabs || []).filter((t) => {
          if (typeof t.id !== 'number') return false;
          const resolvedId = state.pipOpeners.get(t.id) ?? t.id;
          return commandTab ? resolvedId !== commandTab.id : !t.active;
        });
        if (candidates.length > 0) {
          if (typeof currentWinId === 'number') {
            candidates.sort(
              (a, b) =>
                Number(b.windowId === currentWinId) -
                Number(a.windowId === currentWinId)
            );
          }
          focusTab(candidates[0]);
        } else if (state.media.size > 0) {
          const result = getResumeTab();
          if (result !== null) {
            focusTab({id: result});
          }
        }
      });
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
      } else if (state.activeTab !== null) {
        setBackgroundAudioTab(state.activeTab);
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
      } else if (state.activeTab !== null) {
        setIgnoredTab(state.activeTab);
      }
      break;
    }
    case 'previoustab':
      if (state.locked || state.manualPaused) break;
      state.lastPlaying = null;
      switchMedia(true);
      break;
    case 'autopausewindow':
      if (commandTab !== null && typeof commandTab.windowId === 'number') {
        await setAutoPauseWindowId(commandTab.windowId);
      } else {
        chrome.windows.getCurrent((w) => {
          setAutoPauseWindowId(w.id);
          save();
        });
      }
      break;
  }
  save();
}

chrome.commands.onCommand.addListener(runCommand);

function pause(id, checkHidden) {
  // Security: Leaks to websites that a different tab is audible or that a shortcut was used. Boring DoS.
  if (hasProperty(options, 'nopermission')) {
    chrome.tabs
      .get(id)
      .catch(() => null)
      .then((tab) => {
        if (tab && !tab.active && !tab.discarded) chrome.tabs.discard(id);
      });
    return;
  }
  if (state.otherTabs.has(id)) return;
  if (checkHidden) {
    send(id, 'hidden');
  } else {
    lastResumed.delete(id);
    if (hasProperty(options, 'muteonpause')) setTabMuted(id, true);
    send(id, 'pause');
  }
}

function play(id, force) {
  // Security: If muteonpause is enabled, ensure a tab is not unmuted when not wanted.
  if (hasProperty(options, 'muteonpause') && (state.media.has(id) || force)) {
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
  state.mediaPlaying = result;
  if (result !== null) {
    play(result, force);
  }
}

function autoResume(id) {
  if (state.locked || state.manualPaused) {
    if (id === state.mediaPlaying) state.mediaPlaying = null;
    return;
  }
  if (state.micTabs.size > 0) {
    if (id === state.mediaPlaying) {
      state.mediaPlaying = [...state.micTabs][state.micTabs.size - 1];
    }
    return;
  }
  if (
    hasProperty(options, 'disableresume') ||
    state.media.size === 0 ||
    (state.otherTabs.size > 0 && !hasProperty(options, 'ignoreother'))
  ) {
    if (id === state.mediaPlaying) state.mediaPlaying = null;
    return;
  }
  if (
    hasProperty(options, 'multipletabs') &&
    state.backgroundaudio.size === 0
  ) {
    state.mediaPlaying = getResumeTab(id);
    // Resume all tabs when multipletabs is enabled.
    for (const tabId of state.media) {
      play(tabId);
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
  save();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await initializationCompletePromise;
  if (state.activeTab === tabId) state.activeTab = null;
  const openerId = state.pipOpeners.get(tabId);
  if (openerId !== undefined) {
    state.pipOpeners.delete(tabId);
    state.audiblePiP.delete(openerId);
    save();
  } else {
    const pipId = getPiPTabId(tabId);
    if (pipId !== null) state.pipOpeners.delete(pipId);
  }
  setTimeout(async () => {
    if (openerId !== undefined) {
      if (state.media.has(openerId) && !(await isPlaying(openerId))) {
        remove(openerId);
      } else if (state.otherTabs.has(openerId)) {
        const openerTab = await chrome.tabs.get(openerId).catch(() => null);
        if (!openerTab) {
          remove(openerId);
        } else if (!openerTab.audible) {
          state.otherTabs.delete(openerId);
          onPause(openerId);
        }
      }
      if (
        state.micTabs.has(openerId) &&
        (await send(openerId, 'hasMic')) !== 'true'
      ) {
        onMicStop(openerId);
      }
    }
    state.ignoredTabs.delete(tabId);
    state.audiblePiP.delete(tabId);
    state.micTabs.delete(tabId);
    remove(tabId);
    save();
  }, 200);
});

function clearTabMediaState(tabId) {
  state.media.delete(tabId);
  state.mutedMedia.delete(tabId);
  state.backgroundaudio.delete(tabId);
  state.mutedTabs.delete(tabId);
  state.legacyMedia.delete(tabId);
  pendingMicTabs.delete(tabId);
  lastResumed.delete(tabId);
  if (state.lastToggled === tabId) state.lastToggled = null;
  if (pendingWebAudio.has(tabId)) {
    clearTimeout(pendingWebAudio.get(tabId));
    pendingWebAudio.delete(tabId);
  }
}

function remove(tabId) {
  clearTabMediaState(tabId);
  state.otherTabs.delete(tabId);
  if (pendingAudible.has(tabId)) {
    clearTimeout(pendingAudible.get(tabId));
    pendingAudible.delete(tabId);
  }
  onPause(tabId);
}

async function maybeAddHostAccessRequest(tab) {
  if (typeof chrome.permissions?.addHostAccessRequest !== 'function') return;
  if (tab.url) {
    if (!/^https?:\/\//.test(tab.url)) return;
    let originPattern;
    try {
      const parsed = new URL(tab.url);
      const host = parsed.hostname.replace(/\.+$/, '');
      if (!host) return;
      originPattern = `${parsed.protocol}//${host}${parsed.port ? `:${parsed.port}` : ''}/*`;
    } catch {
      return;
    }
    const hasPerm = await chrome.permissions
      .contains({origins: [originPattern]})
      .catch(() => true);
    if (hasPerm) return;
  }
  chrome.permissions.addHostAccessRequest({tabId: tab.id}).catch(() => {});
}

async function applyAudibleChange(tab, audible, isPiP = false) {
  const tabId = tab.id;
  if (isPiP) {
    if (audible) state.audiblePiP.add(tabId);
    else state.audiblePiP.delete(tabId);
  }
  if (audible) {
    lastResumed.delete(tabId);
    if ((state.locked || state.manualPaused) && state.media.has(tabId)) {
      pause(tabId);
      return;
    }
    // If no play message was received from the content script, assume there's no permission.
    if (!state.media.has(tabId)) {
      // Allow the media to check its shadow DOM and WebAudio.
      send(
        tabId,
        'audible',
        hasProperty(options, 'webaudio') && !hasProperty(options, 'ignoreshort')
      );
      if (tab.mutedInfo?.muted && !state.audiblePiP.has(tabId)) return;
      state.otherTabs.add(tabId);
      if (!isPiP && hasProperty(options, 'ask')) {
        maybeAddHostAccessRequest(tab);
      }
    } else if (isPiP) {
      // Check documentPictureInPicture shadow DOM even when the opener already had media.
      send(tabId, 'audible', false);
    }
    // Debounce otherTabs when ignoreshort is enabled to filter notification sounds.
    if (hasProperty(options, 'ignoreshort') && state.otherTabs.has(tabId)) {
      if (pendingAudible.has(tabId)) clearTimeout(pendingAudible.get(tabId));
      pendingAudible.set(
        tabId,
        setTimeout(async () => {
          pendingAudible.delete(tabId);
          if (state.otherTabs.has(tabId)) {
            const latestTab = await chrome.tabs.get(tabId).catch(() => null);
            if (latestTab) {
              if (hasProperty(options, 'webaudio'))
                send(tabId, 'audible', true);
              onPlay(latestTab);
            }
          }
        }, shortMediaDebounce)
      );
    } else {
      onPlay(tab);
    }
  } else {
    // Moving media into documentPictureInPicture can make the opener tab inaudible while its PiP tab is audible (and vice versa).
    if (isPiP ? tab.audible : state.audiblePiP.has(tabId)) return;
    const resumedAt = lastResumed.get(tabId);
    if (resumedAt !== undefined) {
      lastResumed.delete(tabId);
      if (
        Date.now() - resumedAt < 250 &&
        state.media.has(tabId) &&
        (await isPlaying(tabId))
      ) {
        return;
      }
      if (
        state.audiblePiP.has(tabId) ||
        (await chrome.tabs.get(tabId).catch(() => null))?.audible
      ) {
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
    state.otherTabs.delete(tabId);
    if (state.media.has(tabId)) send(tabId, 'inaudible');
    onPause(tabId);
  }
}

// Detect changes to audible status of tabs
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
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
    (!tab.url || tab.url === 'about:blank') &&
    !state.media.has(tabId) &&
    (await sendRaw(tabId, 'documentPiP')) === 'true'
  ) {
    return;
  }
  if (state.autoPauseWindow !== null && state.autoPauseWindow !== tab.windowId)
    return;
  if (state.ignoredTabs.has(tabId)) return;
  if (!isPiP && changeInfo.discarded) {
    state.audiblePiP.delete(tabId);
    state.micTabs.delete(tabId);
    return remove(tabId);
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
      } else {
        onMute(tabId);
      }
    }
    // If the tab gets unmuted, resume it.
    else if (!changeInfo.mutedInfo.muted && state.mutedMedia.has(tabId)) {
      if (!state.locked && !state.manualPaused) {
        state.mutedMedia.delete(tabId);
        state.mediaPlaying = tabId;
        play(tabId, true);
      }
    } else if (changeInfo.mutedInfo.muted && state.otherTabs.has(tabId)) {
      state.otherTabs.delete(tabId);
      onPause(tabId);
    }
  }
  if (hasProperty(changeInfo, 'audible')) {
    await applyAudibleChange(tab, changeInfo.audible, isPiP);
  }
  save();
});

function isTabPlayAllowed(tab, userActivation = false) {
  if (userActivation) return true;
  if (state.micTabs.has(tab.id)) return true;
  if (tab.id === state.activeTab) return true;
  if (tab.id === state.lastPlaying) return true;
  if (tab.id === state.mediaPlaying) return true;
  if (hasProperty(options, 'allowactive') && tab.active) return true;
  return false;
}

function denyPlay(tab, userActivation = false) {
  // Security: Logic used to determine if videos are not allowed to play.
  if (state.locked || state.manualPaused) return true;
  return !isTabPlayAllowed(tab, userActivation);
}

async function denyPause(id, exclude, skipLast, allowbg, auto) {
  // Security: Logic used to determine if the extension is not allowed to pause automatically.
  if (state.locked || state.manualPaused) return false;
  if (id === exclude) return true;
  if (auto && state.micTabs.has(id)) return true;
  if (allowbg && state.backgroundaudio.has(id)) return true;
  if (skipLast && id === state.lastPlaying) return true;
  if (hasProperty(options, 'allowactive') && auto) {
    const prevPlaying = state.mediaPlaying;
    const prevActive = state.activeTab;
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (state.locked || state.manualPaused) return false;
    if (
      tab?.active ||
      state.ignoredTabs.has(id) ||
      (state.mediaPlaying !== prevPlaying && id === state.mediaPlaying) ||
      (hasProperty(options, 'pauseoninactive') &&
        state.activeTab !== prevActive &&
        id === state.activeTab)
    )
      return true;
    if (auto && state.micTabs.has(id)) return true;
    if (allowbg && state.backgroundaudio.has(id)) return true;
    if (skipLast && id === state.lastPlaying) return true;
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
  const tasks = [...state.media].map(async (id) => {
    // Only for tabs that have had media.
    if (await denyPause(id, exclude, skipLast, allowbg, auto)) return;
    pause(id);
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
          pause(id);
        })()
      );
    }
  }
  await Promise.all(tasks);
}

async function Broadcast(message) {
  state.media.forEach((id) => {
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
  options = next;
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

async function queryMatchingTabs(patterns) {
  if (patterns.length === 0) return [];
  return await chrome.tabs.query({url: patterns});
}

let scriptSyncQueue = Promise.resolve();

function queueScriptSync(fn) {
  const run = scriptSyncQueue.then(fn);
  scriptSyncQueue = run.catch((err) => console.error(err));
  return run;
}

async function syncContentScripts() {
  await initializationCompletePromise;
  const p = await chrome.permissions.getAll();
  if (p.origins.length < 1) {
    await chrome.scripting.unregisterContentScripts();
    return [];
  }
  const registered = await chrome.scripting.getRegisteredContentScripts();
  const existingIds = new Set(registered.map((s) => s.id));
  const mainExclude = exclude
    .concat(unsupportedScripts)
    .concat(unsupportedWindowScripts);
  const scripts = [
    {
      id: 'ContentScript',
      js: ['ContentScript.js'],
      matches: p.origins,
      excludeMatches: exclude.concat(unsupportedScripts),
      allFrames: true,
      matchOriginAsFallback: true,
      runAt: 'document_start'
    },
    {
      id: 'WindowScript',
      js: ['WindowScript.js'],
      matches: p.origins,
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
      matches: p.origins,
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
      matches: p.origins,
      excludeMatches: mainExclude,
      allFrames: true,
      matchOriginAsFallback: true,
      runAt: 'document_start',
      world: 'MAIN'
    });
  }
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

async function injectOptionalScripts(tab) {
  const files = getOptionalScriptFiles();
  if (files.length === 0) return;
  const ids = [tab.id];
  const pipId = getPiPTabId(tab.id);
  if (pipId !== null) ids.push(pipId);
  await Promise.all(
    ids.map((tabId) =>
      chrome.scripting
        .executeScript({
          target: {
            tabId,
            allFrames: true
          },
          files,
          world: 'MAIN',
          injectImmediately: true
        })
        .catch(() => {})
    )
  );
}

async function injectTabScripts(tab, unsupportedWindowIds) {
  const results = await chrome.scripting
    .executeScript({
      target: {
        tabId: tab.id,
        allFrames: true
      },
      files: ['ContentScript.js'],
      injectImmediately: true
    })
    .catch(() => []);
  const newFrameIds = Array.isArray(results)
    ? results
        .filter((r) => r?.result === true && typeof r.frameId === 'number')
        .map((r) => r.frameId)
    : [];
  if (!unsupportedWindowIds.has(tab.id)) {
    await chrome.scripting
      .executeScript({
        target: {
          tabId: tab.id,
          allFrames: true
        },
        files: ['WindowScript.js', ...getOptionalScriptFiles()],
        world: 'MAIN',
        injectImmediately: true
      })
      .catch(() => {});
  }
  return newFrameIds;
}

async function syncExtensionScripts({
  injectOptional = false,
  injectSubframes = false
} = {}) {
  await initializationCompletePromise;
  const origins = await syncContentScripts();
  if (origins.length === 0) return;
  const [tabs, excludedTabs, unsupportedWindowTabs, allTabs] =
    await Promise.all([
      queryMatchingTabs(origins),
      queryMatchingTabs(exclude.concat(unsupportedScripts)),
      queryMatchingTabs(unsupportedWindowScripts),
      chrome.tabs.query({}).catch(() => [])
    ]);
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
    if (active) state.activeTab = active.id;
  }
  const matchedIds = new Set(tabs.map((t) => t.id));
  const excludedIds = new Set(excludedTabs.map((t) => t.id));
  const unsupportedWindowIds = new Set(unsupportedWindowTabs.map((t) => t.id));
  // Ensure open Document Picture-in-Picture (about:blank) tabs have ContentScript ready to pair before openers run.
  await Promise.all(
    allTabs.map(async (blankTab) => {
      if (
        !blankTab.id ||
        matchedIds.has(blankTab.id) ||
        (blankTab.url && blankTab.url !== 'about:blank')
      )
        return;
      try {
        await chrome.tabs.sendMessage(
          blankTab.id,
          {type: 'hi ya!'},
          {frameId: 0}
        );
        await sendRaw(blankTab.id, 'enable');
      } catch {
        await chrome.scripting
          .executeScript({
            target: {tabId: blankTab.id, allFrames: true},
            files: ['ContentScript.js'],
            injectImmediately: true
          })
          .catch(() => []);
      }
    })
  );
  const canInjectAllFrames =
    injectSubframes && exclude.length === 0 && unsupportedScripts.length === 0;
  await Promise.all(
    tabs.map(async (tab) => {
      if (
        !tab.id ||
        state.pipOpeners.has(tab.id) ||
        excludedIds.has(tab.id) ||
        tab.url?.startsWith(location.origin)
      )
        return;
      try {
        await chrome.tabs.sendMessage(tab.id, {type: 'hi ya!'}, {frameId: 0});
        let newFrameIds = [];
        if (canInjectAllFrames) {
          newFrameIds = await injectTabScripts(tab, unsupportedWindowIds);
        }
        const reenabled = await send(tab.id, 'enable');
        if (reenabled === 'true') {
          if (!unsupportedWindowIds.has(tab.id) && newFrameIds.length === 0) {
            await injectOptionalScripts(tab);
          }
          await reattachTab(tab, newFrameIds.length > 0 ? newFrameIds : false);
          return;
        }
        if (newFrameIds.length > 0) {
          await reattachTab(tab, newFrameIds);
          return;
        }
        if (!injectOptional) return;
        if (!unsupportedWindowIds.has(tab.id)) {
          await injectOptionalScripts(tab);
        }
        if (hasProperty(options, 'pauseonmic') && !state.micTabs.has(tab.id)) {
          send(tab.id, 'syncMic');
        }
        if (
          hasProperty(options, 'webaudio') &&
          (tab.audible || state.audiblePiP.has(tab.id)) &&
          !state.media.has(tab.id)
        ) {
          send(tab.id, 'audible', true);
        }
      } catch {
        const newFrameIds = await injectTabScripts(tab, unsupportedWindowIds);
        await reattachTab(tab, newFrameIds);
      }
    })
  );
  save();
}

function updateExtensionScripts(syncOptions) {
  return queueScriptSync(() => syncExtensionScripts(syncOptions));
}

function handlePermissionsAdded(added) {
  return updateExtensionScripts({
    injectSubframes: Boolean(added?.origins?.length)
  });
}

function handlePermissionsRemoved() {
  return queueScriptSync(async () => {
    await initializationCompletePromise;
    const origins = await syncContentScripts();
    const [tabs, allowedTabs] = await Promise.all([
      chrome.tabs.query({}),
      queryMatchingTabs(origins)
    ]);
    const allowedIds = new Set(allowedTabs.map((tab) => tab.id));
    await Promise.all(
      tabs
        .filter(
          (tab) =>
            !allowedIds.has(tab.id) && !tab.url?.startsWith(location.origin)
        )
        .map((tab) => disableTab(tab))
    );
    save();
  });
}

async function checkIdle(userState) {
  await initializationCompletePromise;
  if (!hasProperty(options, 'checkidle')) return;
  if (userState === 'locked') {
    // Security: While locked, no media should be playing and state.locked should stay true.
    state.locked = true;
    state.mediaPlaying = null;
    // Pause everything
    await pauseAll();
  } else if (state.locked) {
    state.locked = false;
    if (!state.manualPaused) {
      state.mediaPlaying = null;
      if (
        hasProperty(options, 'disableresume') &&
        state.micTabs.size === 0 &&
        state.activeTab !== null &&
        state.media.has(state.activeTab)
      ) {
        play(state.activeTab);
      } else {
        autoResume(null);
      }
    }
  }
  save();
}

if (chrome.idle) {
  chrome.idle.onStateChanged.addListener(checkIdle);
}

chrome.permissions.onAdded.addListener(handlePermissionsAdded);
chrome.permissions.onRemoved.addListener(handlePermissionsRemoved);
