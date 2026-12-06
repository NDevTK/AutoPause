/* global chrome */
import {
  formatMatchPattern,
  matchesUrlPattern,
  normalizeMatchPattern,
  suggestOriginPattern
} from './match-pattern.js';
import {getSitePermission, isValidPatternPort} from './options-browser.js';
var permissions = [];
var options = {};

// ID for each checkbox
const supported = [
  'disableresume',
  'pauseoninactive',
  'multipletabs',
  'ignoretabchange',
  'muteonpause',
  'ignoreother',
  'ignoreshort',
  'nopermission',
  'permediapause',
  'checkidle',
  'resumelimit',
  'allowactive',
  'pauseonmic',
  'webaudio',
  'ask',
  'noauto'
];

const playbackIds = [
  'disableresume',
  'noauto',
  'resumelimit',
  'pauseoninactive',
  'ignoretabchange',
  'allowactive',
  'muteonpause',
  'multipletabs',
  'permediapause'
];

const detectionIds = [
  'ignoreother',
  'ignoreshort',
  'nopermission',
  'pauseonmic',
  'webaudio'
];

const chromeDetectionIds = ['checkidle', 'ask'];

var userinput = document.getElementById('userinput');
var exclude = document.getElementById('exclude');
var addAllowedBtn = document.getElementById('addallowed');
var addExcludeBtn = document.getElementById('addexclude');
var allowedChips = document.getElementById('allowedchips');
var excludeChips = document.getElementById('excludechips');
var allowedInputRow = document.getElementById('allowedinputrow');
var allUrlsHint = document.getElementById('allurlshint');
var allowedPresets = document.getElementById('allowedpresets');
var excludePresets = document.getElementById('excludepresets');
var allowAllBtn = document.getElementById('allowall');
var permissionsSection = document.getElementById('permissionssection');
var permissionError = document.getElementById('permissionerror');
var permissionErrorText = document.getElementById('permissionerrortext');
var permissionSuggest = document.getElementById('permissionsuggest');
var liveAudioBar = document.getElementById('liveaudiobar');
var micStatusEl = document.getElementById('micstatus');
var audioStatusEl = document.getElementById('audiostatus');
var goToAudibleBtn = document.getElementById('gotoaudible');
var pendingSuggestionAction = null;
var pendingAllowedFocusIndex = null;
var excludeList = [];
var audibleTabs = [];
var currentSitePattern = null;
var currentSiteHost = null;
var currentSiteUrl = null;
var currentSiteIsFile = false;
var currentSiteHasPerm = false;
var sitePermCheckSeq = 0;
var currentTab = null;
var permissionsTouchedByUser = false;
var syncHydrated = false;
var sessionHydrated = false;
var currentTabHydrated = false;
var permissionsHydrated = false;

const collapsibleSections = [
  ...document.querySelectorAll('details.collapsible')
];

const isPopupView = Boolean(
  chrome.extension?.getViews?.({type: 'popup'})?.includes(window)
);
if (isPopupView) {
  document.documentElement.classList.add('popup');
  for (const details of collapsibleSections) {
    details.open = false;
    details.addEventListener('toggle', () => {
      if (
        !details.open ||
        !document.documentElement.classList.contains('ready')
      ) {
        return;
      }
      for (const other of collapsibleSections) {
        if (other !== details && other.open) {
          other.open = false;
        }
      }
      requestAnimationFrame(() => {
        const reducedMotion = Boolean(
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        );
        details.scrollIntoView({
          behavior: reducedMotion ? 'auto' : 'smooth',
          block: 'nearest'
        });
      });
    });
  }
}

if (permissionsSection) {
  permissionsSection.querySelector('summary')?.addEventListener('click', () => {
    permissionsTouchedByUser = true;
  });
  permissionsSection.addEventListener('focusin', (event) => {
    if (event.target !== permissionsSection.querySelector('summary')) {
      permissionsTouchedByUser = true;
    }
  });
}

var sessionState = {
  ignoredTabs: [],
  backgroundaudio: [],
  micTabs: [],
  pipOpeners: [],
  autoPauseWindow: null,
  manualPaused: false
};
var audibleRefreshSeq = 0;
var pendingOptionWrites = 0;
var pendingExcludeWrites = 0;

const common = new Map([
  ['youtube', 'https://www.youtube.com/*'],
  ['ytmusic', 'https://music.youtube.com/*'],
  ['soundcloud', 'https://soundcloud.com/*'],
  ['spotify', 'https://open.spotify.com/*'],
  ['netflix', 'https://*.netflix.com/*'],
  ['twitch', 'https://www.twitch.tv/*'],
  ['vimeo', 'https://vimeo.com/*'],
  ['kick', 'https://kick.com/*'],
  ['pandora', 'https://*.pandora.com/*'],
  ['wrif', 'https://wrif.com/*'],
  ['ustvgo', 'https://ustvgo.tv/*'],
  ['picarto', 'https://picarto.tv/*'],
  ['meet', 'https://meet.google.com/*'],
  ['discord', 'https://discord.com/*'],
  ['zoom', 'https://*.zoom.us/*'],
  ['teams', 'https://teams.live.com/*'],
  ['messenger', 'https://www.messenger.com/*'],
  ['whatsapp', 'https://web.whatsapp.com/*'],
  ['twitter', 'https://x.com/*'],
  ['x', 'https://x.com/*'],
  ['reddit', 'https://*.reddit.com/*'],
  ['instagram', 'https://www.instagram.com/*'],
  ['tiktok', 'https://www.tiktok.com/*'],
  ['facebook', 'https://www.facebook.com/*']
]);

const commonDomains = new Map([
  ['youtube.com', 'https://www.youtube.com/*'],
  ['netflix.com', 'https://*.netflix.com/*'],
  ['twitch.tv', 'https://www.twitch.tv/*'],
  ['pandora.com', 'https://*.pandora.com/*'],
  ['zoom.us', 'https://*.zoom.us/*'],
  ['messenger.com', 'https://www.messenger.com/*'],
  ['reddit.com', 'https://*.reddit.com/*'],
  ['instagram.com', 'https://www.instagram.com/*'],
  ['tiktok.com', 'https://www.tiktok.com/*'],
  ['facebook.com', 'https://www.facebook.com/*']
]);

function syncAddButtonStates() {
  if (addAllowedBtn) addAllowedBtn.disabled = !userinput.value.trim();
  if (addExcludeBtn) addExcludeBtn.disabled = !exclude.value.trim();
}

function syncLiveAudioBar() {
  if (!liveAudioBar) return;
  const micHolding =
    hasProperty(options, 'pauseonmic') &&
    Array.isArray(sessionState.micTabs) &&
    sessionState.micTabs.length > 0;
  if (micStatusEl) micStatusEl.hidden = !micHolding;

  const hasAudible = audibleTabs.length > 0;
  if (audioStatusEl) {
    audioStatusEl.textContent =
      audibleTabs.length > 1
        ? `${audibleTabs.length} background tabs audible`
        : 'Audio playing in another tab';
    audioStatusEl.hidden = !hasAudible || micHolding;
  }
  if (goToAudibleBtn) {
    goToAudibleBtn.textContent =
      audibleTabs.length > 1
        ? `Go to audible tab (${audibleTabs.length})`
        : 'Go to audible tab';
    goToAudibleBtn.hidden = !hasAudible;
  }

  liveAudioBar.hidden = !(micHolding || hasAudible);
}

function refreshAudibleTabs() {
  if (!sessionHydrated || !currentTabHydrated) return;
  const seq = ++audibleRefreshSeq;
  const pipMap = new Map(
    Array.isArray(sessionState.pipOpeners) ? sessionState.pipOpeners : []
  );
  const windowLimit =
    typeof sessionState.autoPauseWindow === 'number'
      ? sessionState.autoPauseWindow
      : null;
  const query =
    windowLimit !== null && pipMap.size === 0
      ? {audible: true, muted: false, windowId: windowLimit}
      : {audible: true, muted: false};
  chrome.tabs.query(query, async (tabs) => {
    void chrome.runtime.lastError;
    if (seq !== audibleRefreshSeq) return;
    const raw = Array.isArray(tabs) ? tabs : [];
    const seenIds = new Set();
    const list = [];
    for (const t of raw) {
      if (typeof t.id !== 'number' || t.mutedInfo?.muted) continue;
      const openerId = pipMap.get(t.id);
      let candidate = t;
      if (openerId !== undefined) {
        candidate = await new Promise((resolve) => {
          chrome.tabs.get(openerId, (res) => {
            void chrome.runtime.lastError;
            resolve(res || null);
          });
        });
        if (seq !== audibleRefreshSeq) return;
        if (!candidate || typeof candidate.id !== 'number') continue;
      }
      if (windowLimit !== null && candidate.windowId !== windowLimit) {
        continue;
      }
      if (seenIds.has(candidate.id)) continue;
      if (currentTab ? candidate.id === currentTab.id : candidate.active) {
        continue;
      }
      seenIds.add(candidate.id);
      list.push(candidate);
    }
    if (currentTab) {
      list.sort(
        (a, b) =>
          Number(b.windowId === currentTab.windowId) -
          Number(a.windowId === currentTab.windowId)
      );
    }
    audibleTabs = list;
    syncLiveAudioBar();
  });
}

if (goToAudibleBtn) {
  goToAudibleBtn.addEventListener('click', () => {
    const target = audibleTabs[0];
    if (!target) return;
    chrome.tabs.update(target.id, {active: true}, () => {
      void chrome.runtime.lastError;
      const finish = () => {
        void chrome.runtime.lastError;
        if (isPopupView) window.close();
        else refreshAudibleTabs();
      };
      if (
        typeof target.windowId === 'number' &&
        (!currentTab || target.windowId !== currentTab.windowId) &&
        typeof chrome.windows?.update === 'function'
      ) {
        chrome.windows.update(target.windowId, {focused: true}, finish);
      } else {
        finish();
      }
    });
  });
}

chrome.tabs.onUpdated?.addListener((_tabId, changeInfo) => {
  if (
    hasProperty(changeInfo, 'audible') ||
    hasProperty(changeInfo, 'mutedInfo')
  ) {
    refreshAudibleTabs();
  }
});
chrome.tabs.onRemoved?.addListener((tabId) => {
  if (
    audibleTabs.some((t) => t.id === tabId) ||
    (Array.isArray(sessionState.pipOpeners) &&
      sessionState.pipOpeners.some(
        (pair) => pair?.[0] === tabId || pair?.[1] === tabId
      ))
  ) {
    refreshAudibleTabs();
  }
});

function checkInitialHydration() {
  if (!syncHydrated || !permissionsHydrated) return;
  if (isPopupView && permissionsSection && !permissionsTouchedByUser) {
    permissionsSection.open =
      permissions.length === 0 && !hasProperty(options, 'nopermission');
  }
  if (
    sessionHydrated &&
    !document.documentElement.classList.contains('ready')
  ) {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        document.documentElement.classList.add('ready');
      });
    });
  }
}

function renderPresetDatalist(datalistEl, activePatterns) {
  if (!datalistEl) return;
  datalistEl.textContent = '';
  const activeSet = new Set(activePatterns);
  const seenValues = new Set();
  for (const [alias, pattern] of common) {
    if (activeSet.has(pattern)) continue;
    const display = formatMatchPattern(pattern);
    if (!seenValues.has(display)) {
      seenValues.add(display);
      const opt = document.createElement('option');
      opt.value = display;
      opt.textContent = alias;
      datalistEl.appendChild(opt);
    }
    if (!display.toLowerCase().includes(alias) && !seenValues.has(alias)) {
      seenValues.add(alias);
      const aliasOpt = document.createElement('option');
      aliasOpt.value = alias;
      aliasOpt.textContent = display;
      datalistEl.appendChild(aliasOpt);
    }
  }
}

function syncPermissionsSummary() {
  const badge = document.getElementById('permissionsbadge');
  if (!badge) return;
  const exCount = excludeList.length;
  const exSuffix = exCount > 0 ? ` · ${exCount} excluded` : '';

  if (permissions.includes('<all_urls>')) {
    badge.className = 'badge';
    badge.textContent = `All sites${exSuffix}`;
  } else if (permissions.length > 0) {
    badge.className = 'badge';
    badge.textContent = `${permissions.length} allowed${exSuffix}`;
  } else if (hasProperty(options, 'nopermission')) {
    badge.className = 'status-pill status-muted';
    badge.textContent = 'No-permission mode';
  } else {
    badge.className = 'status-pill status-warn';
    badge.textContent = `None allowed${exSuffix}`;
  }
  badge.hidden = false;
}

function clearPermissionError() {
  if (userinput.validity.valid && exclude.validity.valid && permissionError) {
    permissionErrorText.textContent = '';
    permissionSuggest.textContent = '';
    permissionSuggest.hidden = true;
    permissionError.hidden = true;
    pendingSuggestionAction = null;
  }
}

function showPermissionError(message, suggestLabel = '', onSuggest = null) {
  if (!permissionError) return;
  permissionErrorText.textContent = message;
  if (suggestLabel && typeof onSuggest === 'function') {
    permissionSuggest.textContent = suggestLabel;
    permissionSuggest.hidden = false;
    pendingSuggestionAction = onSuggest;
  } else {
    permissionSuggest.textContent = '';
    permissionSuggest.hidden = true;
    pendingSuggestionAction = null;
  }
  permissionError.hidden = false;
}

if (permissionSuggest) {
  permissionSuggest.addEventListener('click', () => {
    const action = pendingSuggestionAction;
    if (typeof action === 'function') action();
  });
}

function createChipElement(pattern, index, onRemove) {
  const chip = document.createElement('span');
  chip.className = 'chip';
  chip.title = pattern;
  const label = document.createElement('span');
  label.className = 'chip-label';
  label.textContent = formatMatchPattern(pattern);
  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'chip-remove';
  removeBtn.textContent = '×';
  removeBtn.setAttribute('aria-label', `Remove ${label.textContent}`);
  removeBtn.addEventListener('click', (event) => {
    onRemove(pattern, index, event.detail === 0);
  });
  chip.appendChild(label);
  chip.appendChild(removeBtn);
  return chip;
}

function restoreChipFocus(container, fallbackInput, focusIndex) {
  if (focusIndex === null) return;
  const buttons = container.querySelectorAll('.chip-remove');
  if (buttons.length > 0) {
    buttons[Math.min(focusIndex, buttons.length - 1)].focus({
      preventScroll: true
    });
  } else if (fallbackInput && !fallbackInput.closest('[hidden]')) {
    fallbackInput.focus({preventScroll: true});
  }
}

function renderAllowedChips(focusIndex = null) {
  allowedChips.textContent = '';
  const hasAllUrls = permissions.includes('<all_urls>');
  if (permissions.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'chips-empty';
    empty.textContent = 'No sites allowed yet';
    allowedChips.appendChild(empty);
  } else {
    for (const [index, pattern] of permissions.entries()) {
      allowedChips.appendChild(
        createChipElement(pattern, index, (target, idx, viaKeyboard) => {
          permissionsTouchedByUser = true;
          pendingAllowedFocusIndex = viaKeyboard ? idx : null;
          chrome.permissions.remove({origins: [target]}, (removed) => {
            const err = chrome.runtime.lastError;
            if (err || !removed) {
              pendingAllowedFocusIndex = null;
              if (err) {
                showPermissionError(
                  err.message ||
                    `Could not remove permission: ${formatMatchPattern(target)}`
                );
              }
              getPermissions();
            }
          });
        })
      );
    }
  }
  if (allowAllBtn) allowAllBtn.hidden = hasAllUrls;
  if (allowedInputRow) allowedInputRow.hidden = hasAllUrls;
  if (allUrlsHint) allUrlsHint.hidden = !hasAllUrls;
  renderPresetDatalist(allowedPresets, permissions);
  syncPermissionsSummary();
  syncRequestAccessVisibility();
  syncTabContext();
  restoreChipFocus(allowedChips, userinput, focusIndex);
}

function persistExcludeList() {
  const snapshot = excludeList.slice();
  pendingExcludeWrites++;
  chrome.storage.sync.set({exclude: snapshot}, () => {
    const hadError = Boolean(chrome.runtime.lastError);
    pendingExcludeWrites--;
    if (hadError && pendingExcludeWrites === 0) {
      chrome.storage.sync.get('exclude', (res) => {
        void chrome.runtime.lastError;
        if (Array.isArray(res?.exclude) || (res && res.exclude === undefined)) {
          excludeList = sanitizeExcludeList(res?.exclude);
          renderExcludeChips();
          syncSiteExcludeCheckbox();
          syncTabContext();
        }
      });
    }
  });
}

function renderExcludeChips(focusIndex = null) {
  excludeChips.textContent = '';
  excludeChips.hidden = excludeList.length === 0;
  for (const [index, pattern] of excludeList.entries()) {
    excludeChips.appendChild(
      createChipElement(pattern, index, (target, idx, viaKeyboard) => {
        permissionsTouchedByUser = true;
        excludeList = excludeList.filter((p) => p !== target);
        renderExcludeChips(viaKeyboard ? idx : null);
        syncSiteExcludeCheckbox();
        syncTabContext();
        persistExcludeList();
      })
    );
  }
  renderPresetDatalist(excludePresets, excludeList);
  syncPermissionsSummary();
  syncRequestAccessVisibility();
  restoreChipFocus(excludeChips, exclude, focusIndex);
}

function parseSiteTokens(rawValue) {
  const rawTokens = rawValue
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  const valid = [];
  const invalid = [];
  const suggested = [];
  let allSuggestible = true;

  for (const token of rawTokens) {
    const lower = token.toLowerCase();
    const mapped = common.get(lower) ?? commonDomains.get(lower) ?? token;
    const normalized = normalizeSitePattern(mapped);
    if (normalized !== null) {
      if (!valid.includes(normalized)) valid.push(normalized);
    } else {
      if (!invalid.includes(token)) invalid.push(token);
      const originSuggestion = suggestOriginPattern(mapped, isValidPatternPort);
      if (originSuggestion !== null) {
        if (!suggested.includes(originSuggestion)) {
          suggested.push(originSuggestion);
        }
      } else {
        allSuggestible = false;
      }
    }
  }

  return {
    valid,
    invalid,
    suggested: allSuggestible ? suggested : []
  };
}

function requestAllowedOrigins(patterns, clearInput = false) {
  permissionsTouchedByUser = true;
  const add = patterns.filter((domain) => !permissions.includes(domain));
  if (add.length === 0) {
    if (clearInput) {
      userinput.value = '';
      userinput.setCustomValidity('');
      syncAddButtonStates();
      clearPermissionError();
    }
    return;
  }
  // Security: Maybe discourage the usage of <all_urls>
  chrome.permissions.request(
    {
      origins: add
    },
    (granted) => {
      const err = chrome.runtime.lastError;
      if (err) {
        showPermissionError(
          err.message || `Could not request permission for: ${add.join(', ')}`
        );
        return;
      }
      if (granted && clearInput) {
        userinput.value = '';
        userinput.setCustomValidity('');
        syncAddButtonStates();
        clearPermissionError();
      }
    }
  );
}

function addExcludedPatterns(patterns, clearInput = false) {
  permissionsTouchedByUser = true;
  let changed = false;
  for (const pattern of patterns) {
    if (!excludeList.includes(pattern)) {
      excludeList = excludeList.concat(pattern);
      changed = true;
    }
  }
  if (changed) {
    persistExcludeList();
    renderExcludeChips();
    syncSiteExcludeCheckbox();
    syncTabContext();
  }
  if (clearInput) {
    exclude.value = '';
    exclude.setCustomValidity('');
    syncAddButtonStates();
    clearPermissionError();
  }
}

function submitAllowed() {
  if (!userinput.value.trim()) {
    userinput.setCustomValidity('');
    clearPermissionError();
    return;
  }
  const {valid, invalid, suggested} = parseSiteTokens(userinput.value);
  if (invalid.length > 0) {
    const msg =
      suggested.length > 0
        ? `Whole-site origin required instead of: ${invalid.join(', ')}`
        : `Invalid site or pattern: ${invalid.join(', ')}`;
    userinput.setCustomValidity(msg);
    if (suggested.length > 0) {
      const merged = [...new Set([...valid, ...suggested])];
      const label = `Use ${suggested.map(formatMatchPattern).join(', ')}`;
      showPermissionError(msg, label, () => {
        userinput.setCustomValidity('');
        requestAllowedOrigins(merged, true);
      });
    } else {
      showPermissionError(msg);
    }
    userinput.reportValidity();
    return;
  }
  userinput.setCustomValidity('');
  clearPermissionError();
  requestAllowedOrigins(valid, true);
}

function submitExclude() {
  if (!exclude.value.trim()) {
    exclude.setCustomValidity('');
    clearPermissionError();
    return;
  }
  const {valid, invalid, suggested} = parseSiteTokens(exclude.value);
  if (invalid.length > 0) {
    const msg =
      suggested.length > 0
        ? `Whole-site origin required instead of: ${invalid.join(', ')}`
        : `Invalid site or pattern: ${invalid.join(', ')}`;
    exclude.setCustomValidity(msg);
    if (suggested.length > 0) {
      const merged = [...new Set([...valid, ...suggested])];
      const label = `Use ${suggested.map(formatMatchPattern).join(', ')}`;
      showPermissionError(msg, label, () => {
        exclude.setCustomValidity('');
        addExcludedPatterns(merged, true);
      });
    } else {
      showPermissionError(msg);
    }
    exclude.reportValidity();
    return;
  }
  exclude.setCustomValidity('');
  clearPermissionError();
  addExcludedPatterns(valid, true);
}

for (const [input, onSubmit] of [
  [userinput, submitAllowed],
  [exclude, submitExclude]
]) {
  input.addEventListener('input', () => {
    input.setCustomValidity('');
    syncAddButtonStates();
    clearPermissionError();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      onSubmit();
    }
  });
}

addAllowedBtn.addEventListener('click', submitAllowed);
addExcludeBtn.addEventListener('click', submitExclude);
allowAllBtn.addEventListener('click', () => {
  requestAllowedOrigins(['<all_urls>'], false);
});

document.getElementById('requestaccess')?.addEventListener('click', () => {
  if (!currentSitePattern) return;
  requestAllowedOrigins([currentSitePattern], false);
});

document.getElementById('focusallowed')?.addEventListener('click', () => {
  permissionsTouchedByUser = true;
  if (permissionsSection) permissionsSection.open = true;
  userinput.focus();
});

document.getElementById('revokeaccess')?.addEventListener('click', () => {
  if (!currentSitePattern) return;
  chrome.permissions.remove({origins: [currentSitePattern]}, (removed) => {
    const err = chrome.runtime.lastError;
    if (err || !removed) {
      getPermissions();
      refreshCurrentTab();
    }
  });
});

chrome.permissions.onAdded.addListener(() => {
  getPermissions();
  refreshCurrentTab();
});
chrome.permissions.onRemoved.addListener(() => {
  const focusIdx = pendingAllowedFocusIndex;
  pendingAllowedFocusIndex = null;
  getPermissions(focusIdx);
  refreshCurrentTab();
});

const siteExcludeEl = document.getElementById('siteexclude');
if (siteExcludeEl) {
  siteExcludeEl.addEventListener('click', () => {
    if (!currentSitePattern) return;
    if (siteExcludeEl.checked) {
      if (!excludeList.includes(currentSitePattern)) {
        excludeList = excludeList.concat(currentSitePattern);
      }
    } else {
      excludeList = excludeList.filter((p) => p !== currentSitePattern);
    }
    renderExcludeChips();
    syncSiteExcludeCheckbox();
    syncTabContext();
    persistExcludeList();
  });
}

function hasOtherMatchingPattern(url, isFile, list, exactPattern) {
  if (isFile) {
    return exactPattern !== '<all_urls>' && list.includes('<all_urls>');
  }
  if (!url) return false;
  for (const pattern of list) {
    if (pattern === exactPattern) continue;
    if (matchesUrlPattern(url, pattern)) return true;
  }
  return false;
}

function updateCurrentSitePermission(onUpdated) {
  const seq = ++sitePermCheckSeq;
  if (!currentSitePattern || !permissionsHydrated || permissions.length === 0) {
    currentSiteHasPerm = false;
    onUpdated?.();
    return;
  }
  const targetPattern = currentSitePattern;
  chrome.permissions.contains({origins: [targetPattern]}, (granted) => {
    void chrome.runtime.lastError;
    if (seq !== sitePermCheckSeq || currentSitePattern !== targetPattern) {
      return;
    }
    currentSiteHasPerm = Boolean(granted);
    if (onUpdated) {
      onUpdated();
    } else {
      syncRequestAccessVisibility();
      syncTabContext();
    }
  });
}

function getCurrentSiteAccess() {
  const hasHostAccess = currentSiteHasPerm;
  const hasExactPerm = Boolean(
    hasHostAccess &&
    currentSitePattern &&
    permissions.includes(currentSitePattern)
  );
  const coveredByBroader =
    hasHostAccess &&
    (!hasExactPerm ||
      hasOtherMatchingPattern(
        currentSiteUrl,
        currentSiteIsFile,
        permissions,
        currentSitePattern
      ));
  return {
    hasExactPerm,
    coveredByBroader,
    hasHostAccess
  };
}

function getCurrentSiteExclusion() {
  const hasExactExclude = Boolean(
    currentSitePattern && excludeList.includes(currentSitePattern)
  );
  const coveredByBroaderExclude = hasOtherMatchingPattern(
    currentSiteUrl,
    currentSiteIsFile,
    excludeList,
    currentSitePattern
  );
  return {
    hasExactExclude,
    coveredByBroaderExclude,
    isExcluded: hasExactExclude || coveredByBroaderExclude
  };
}

function syncSiteExcludeCheckbox() {
  const siteExclude = document.getElementById('siteexclude');
  if (!siteExclude || !currentSitePattern) return;
  const {hasExactExclude, coveredByBroaderExclude} = getCurrentSiteExclusion();
  siteExclude.checked = hasExactExclude || coveredByBroaderExclude;
  siteExclude.disabled = coveredByBroaderExclude && !hasExactExclude;
}

function syncRequestAccessVisibility() {
  const requestAccess = document.getElementById('requestaccess');
  const focusAllowed = document.getElementById('focusallowed');
  const revokeAccess = document.getElementById('revokeaccess');
  const siteExcludeRow = document.getElementById('siteexcluderow');
  const tabActions = document.getElementById('tabactions');
  const noPermMode = hasProperty(options, 'nopermission');
  const hasAllUrls = permissions.includes('<all_urls>');
  const {hasExactPerm, coveredByBroader, hasHostAccess} =
    getCurrentSiteAccess();
  const {isExcluded} = getCurrentSiteExclusion();
  const showRequest = Boolean(
    permissionsHydrated &&
    currentTab &&
    currentSitePattern &&
    !hasHostAccess &&
    !noPermMode
  );
  const showFocusAllowed = Boolean(
    permissionsHydrated &&
    currentTab &&
    !hasHostAccess &&
    !showRequest &&
    !noPermMode &&
    !hasAllUrls
  );
  const canRevokeDirectly = Boolean(
    permissionsHydrated &&
    currentTab &&
    currentSitePattern &&
    !noPermMode &&
    hasExactPerm &&
    !coveredByBroader &&
    !isExcluded
  );
  const showRevoke = canRevokeDirectly;
  const showSiteExclude = Boolean(
    permissionsHydrated &&
    currentTab &&
    currentSitePattern &&
    (isExcluded || (hasHostAccess && !canRevokeDirectly && !noPermMode))
  );

  if (requestAccess) requestAccess.hidden = !showRequest;
  if (focusAllowed) focusAllowed.hidden = !showFocusAllowed;
  if (revokeAccess) revokeAccess.hidden = !showRevoke;
  if (siteExcludeRow) siteExcludeRow.hidden = !showSiteExclude;
  if (tabActions) {
    tabActions.hidden = !(showRequest || showFocusAllowed || showRevoke);
  }
}

function setTabStatus(text, variant) {
  const badge = document.getElementById('tabstatus');
  if (!badge) return;
  badge.className = variant ? `status-pill ${variant}` : 'status-pill';
  badge.textContent = text;
  badge.title = text;
  badge.hidden = !text;
}

function syncTabContext() {
  const isManualPaused = Boolean(sessionState.manualPaused);
  document.getElementById('manualpause').checked = isManualPaused;
  document
    .getElementById('globalpausecard')
    ?.classList.toggle('is-blocking', isManualPaused);
  const globalPauseStatus = document.getElementById('globalpausestatus');
  if (globalPauseStatus) globalPauseStatus.hidden = !isManualPaused;
  syncLiveAudioBar();

  const tabContext = document.getElementById('tabcontext');
  if (tabContext) tabContext.hidden = !currentTab;
  if (!currentTab) {
    setTabStatus('', '');
    return;
  }

  const isIgnored = Array.isArray(sessionState.ignoredTabs)
    ? sessionState.ignoredTabs.includes(currentTab.id)
    : false;

  document.getElementById('tabignore').checked = isIgnored;
  const tabBackground = document.getElementById('tabbackground');
  tabBackground.checked = Array.isArray(sessionState.backgroundaudio)
    ? sessionState.backgroundaudio.includes(currentTab.id)
    : false;
  tabBackground.disabled = isIgnored;
  document.getElementById('winautopause').checked =
    sessionState.autoPauseWindow === currentTab.windowId;

  if (isIgnored) {
    setTabStatus('Tab ignored', 'status-warn');
  } else if (hasProperty(options, 'nopermission')) {
    setTabStatus('No-permission mode', 'status-muted');
  } else if (!permissionsHydrated) {
    setTabStatus('', '');
  } else if (currentSiteHost) {
    const {hasHostAccess} = getCurrentSiteAccess();
    const {isExcluded} = getCurrentSiteExclusion();
    if (!hasHostAccess) {
      setTabStatus(`Not allowed on ${currentSiteHost}`, 'status-muted');
    } else if (isExcluded) {
      setTabStatus(`Excluded on ${currentSiteHost}`, 'status-warn');
    } else {
      setTabStatus(`Allowed on ${currentSiteHost}`, 'status-ok');
    }
  } else {
    setTabStatus('No host access on this tab', 'status-muted');
  }
}

function sanitizeExcludeList(raw) {
  if (!Array.isArray(raw)) return [];
  const sanitized = [];
  for (const entry of raw) {
    const normalized = normalizeSitePattern(entry);
    if (normalized !== null && !sanitized.includes(normalized)) {
      sanitized.push(normalized);
    }
  }
  return sanitized;
}

// Security: chrome.storage.sync is not safe from website content scripts.
chrome.storage.sync.get(['options', 'exclude'], (result) => {
  if (typeof result.options === 'object' && result.options !== null) {
    options = result.options;
  }
  if (Array.isArray(result.exclude)) {
    excludeList = sanitizeExcludeList(result.exclude);
  }
  renderExcludeChips();
  syncSiteExcludeCheckbox();
  applyChanges();
  syncHydrated = true;
  checkInitialHydration();
});

function samePairs(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.[0] !== b[i]?.[0] || a[i]?.[1] !== b[i]?.[1]) return false;
  }
  return true;
}

chrome.storage.onChanged.addListener((result, areaName) => {
  if (areaName === 'session') {
    if (
      typeof result.state === 'object' &&
      result.state !== null &&
      typeof result.state.newValue === 'object' &&
      result.state.newValue !== null
    ) {
      const prevWindow = sessionState.autoPauseWindow;
      const prevPipOpeners = sessionState.pipOpeners;
      sessionState = Object.assign(
        {
          ignoredTabs: [],
          backgroundaudio: [],
          micTabs: [],
          pipOpeners: [],
          autoPauseWindow: null,
          manualPaused: false
        },
        result.state.newValue
      );
      if (
        prevWindow !== sessionState.autoPauseWindow ||
        !samePairs(prevPipOpeners, sessionState.pipOpeners)
      ) {
        refreshAudibleTabs();
      }
      syncTabContext();
    }
    return;
  }
  // Security: onChanged fires for every storage area, settings only live in sync.
  if (areaName !== 'sync') return;
  if (
    pendingOptionWrites === 0 &&
    typeof result.options === 'object' &&
    result.options !== null &&
    ((typeof result.options.newValue === 'object' &&
      result.options.newValue !== null) ||
      result.options.newValue === undefined)
  ) {
    options = result.options.newValue ?? {};
    applyChanges();
  }
  if (
    pendingExcludeWrites === 0 &&
    typeof result.exclude === 'object' &&
    result.exclude !== null &&
    (Array.isArray(result.exclude.newValue) ||
      result.exclude.newValue === undefined)
  ) {
    excludeList = sanitizeExcludeList(result.exclude.newValue);
    renderExcludeChips();
    syncSiteExcludeCheckbox();
    syncTabContext();
  }
});

const selfTabPromise = new Promise((resolve) =>
  chrome.tabs.getCurrent(resolve)
);

function refreshCurrentTab() {
  Promise.all([
    chrome.tabs.query({active: true, currentWindow: true}),
    selfTabPromise
  ]).then(([[tab], selfTab]) => {
    if (
      !tab ||
      typeof tab.id !== 'number' ||
      tab.url?.startsWith(location.origin) ||
      (!isPopupView && (!selfTab || selfTab.id === tab.id))
    ) {
      currentTab = null;
      currentSitePattern = null;
      currentSiteHost = null;
      currentSiteUrl = null;
      currentSiteIsFile = false;
      currentSiteHasPerm = false;
      currentTabHydrated = true;
      refreshAudibleTabs();
      syncRequestAccessVisibility();
      syncTabContext();
      return;
    }

    const sameTabWithoutUrl =
      currentTab?.id === tab.id && typeof tab.url !== 'string';
    currentTab = tab;
    const tabIgnore = document.getElementById('tabignore');
    const tabBackground = document.getElementById('tabbackground');
    const winAutoPause = document.getElementById('winautopause');

    tabIgnore.onclick = () => {
      chrome.runtime.sendMessage({
        type: 'ignoretab',
        tabId: tab.id,
        enabled: tabIgnore.checked
      });
    };

    tabBackground.onclick = () => {
      chrome.runtime.sendMessage({
        type: 'backgroundaudio',
        tabId: tab.id,
        enabled: tabBackground.checked
      });
    };

    winAutoPause.onclick = () => {
      chrome.runtime.sendMessage({
        type: 'autopausewindow',
        windowId: tab.windowId,
        enabled: winAutoPause.checked
      });
    };

    if (!sameTabWithoutUrl) {
      currentSitePattern = null;
      currentSiteHost = null;
      currentSiteUrl = null;
      currentSiteIsFile = false;
      currentSiteHasPerm = false;

      if (typeof tab.url === 'string' && /^https?:\/\//.test(tab.url)) {
        let url = null;
        try {
          url = new URL(tab.url);
        } catch {}
        if (url) {
          const siteInfo = getSitePermission(url);
          const normalizedPattern = normalizeSitePattern(siteInfo.pattern);
          if (normalizedPattern !== null) {
            currentSiteUrl = url;
            currentSitePattern = normalizedPattern;
            currentSiteHost = url.hostname.replace(/\.+$/, '') || url.hostname;
            const requestAccess = document.getElementById('requestaccess');
            if (requestAccess) {
              requestAccess.textContent = siteInfo.allowLabel;
              requestAccess.title = siteInfo.allowLabel;
            }
            const siteExcludeLabel =
              document.getElementById('siteexcludelabel');
            if (siteExcludeLabel) {
              siteExcludeLabel.textContent = siteInfo.excludeLabel;
            }
          }
        }
      } else if (typeof tab.url === 'string' && tab.url.startsWith('file:')) {
        try {
          currentSiteUrl = new URL(tab.url);
        } catch {}
        currentSitePattern = 'file:///*';
        currentSiteHost = 'local files';
        currentSiteIsFile = true;
        const requestAccess = document.getElementById('requestaccess');
        if (requestAccess) {
          requestAccess.textContent = 'Allow local files';
          requestAccess.title = 'Allow local files';
        }
        const siteExcludeLabel = document.getElementById('siteexcludelabel');
        if (siteExcludeLabel) {
          siteExcludeLabel.textContent = 'Exclude local files';
        }
      }
    }

    currentTabHydrated = true;
    syncSiteExcludeCheckbox();
    refreshAudibleTabs();
    updateCurrentSitePermission(() => {
      syncRequestAccessVisibility();
      syncTabContext();
    });
  });
}

{
  const manualPause = document.getElementById('manualpause');
  manualPause.onclick = () => {
    chrome.runtime.sendMessage({
      type: 'manualpause',
      enabled: manualPause.checked
    });
  };

  chrome.storage.session.get('state', (result) => {
    void chrome.runtime.lastError;
    if (typeof result?.state === 'object' && result.state !== null) {
      sessionState = Object.assign(sessionState, result.state);
      syncTabContext();
    }
    sessionHydrated = true;
    refreshAudibleTabs();
    checkInitialHydration();
  });

  syncAddButtonStates();
  refreshCurrentTab();
}

function setRowSubdued(id, subdued) {
  const row = document.getElementById(id)?.closest('.option-row');
  if (row) row.classList.toggle('is-subdued', Boolean(subdued));
}

function updateBadgeCount(elementId, count) {
  const badge = document.getElementById(elementId);
  if (!badge) return;
  badge.textContent = count > 0 ? `${count} active` : '';
  badge.hidden = count === 0;
}

function applyChanges() {
  supported.forEach((id) => {
    const state = hasProperty(options, id);
    document.getElementById(id).checked = state;
  });

  const pauseOnInactive = hasProperty(options, 'pauseoninactive');
  const ignoreTabChange = hasProperty(options, 'ignoretabchange');
  const disableResume = hasProperty(options, 'disableresume');
  const noPermission = hasProperty(options, 'nopermission');

  const noAutoEl = document.getElementById('noauto');
  noAutoEl.checked = hasProperty(options, 'noauto') || pauseOnInactive;
  noAutoEl.disabled = pauseOnInactive;

  const pauseOnInactiveEl = document.getElementById('pauseoninactive');
  pauseOnInactiveEl.disabled = ignoreTabChange && !pauseOnInactive;

  setRowSubdued('pauseoninactive', ignoreTabChange && pauseOnInactive);
  setRowSubdued('noauto', disableResume && !pauseOnInactive);
  setRowSubdued('resumelimit', disableResume);
  setRowSubdued('multipletabs', disableResume);
  setRowSubdued('ask', noPermission);

  const playbackActiveCount = playbackIds.filter((id) =>
    id === 'noauto'
      ? hasProperty(options, 'noauto') || pauseOnInactive
      : hasProperty(options, id)
  ).length;
  updateBadgeCount('playbackcount', playbackActiveCount);

  const chromeVisible = !document.getElementById('chromeonly').hidden;
  const allDetectionIds = chromeVisible
    ? detectionIds.concat(chromeDetectionIds)
    : detectionIds;
  const detectionActiveCount = allDetectionIds.filter((id) =>
    hasProperty(options, id)
  ).length;
  updateBadgeCount('detectioncount', detectionActiveCount);

  syncPermissionsSummary();
  syncRequestAccessVisibility();
  syncTabContext();
}

supported.forEach((id) => {
  document.getElementById(id).onclick = () => {
    toggleOption(id);
  };
});

function hasProperty(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function toggleOption(o) {
  if (hasProperty(options, o)) {
    delete options[o];
  } else {
    options[o] = true;
  }
  applyChanges();
  const snapshot = Object.assign({}, options);
  pendingOptionWrites++;
  return new Promise((resolve) => {
    chrome.storage.sync.set({options: snapshot}, function (result) {
      const hadError = Boolean(chrome.runtime.lastError);
      pendingOptionWrites--;
      if (hadError && pendingOptionWrites === 0) {
        chrome.storage.sync.get('options', (res) => {
          void chrome.runtime.lastError;
          if (typeof res?.options === 'object' && res.options !== null) {
            options = res.options;
            applyChanges();
          }
        });
      }
      resolve(result);
    });
  });
}

function getPermissions(focusIndex = null) {
  chrome.permissions.getAll((resp) => {
    permissions = Array.isArray(resp.origins) ? resp.origins : [];
    permissionsHydrated = true;
    updateCurrentSitePermission(() => {
      renderAllowedChips(focusIndex);
      checkInitialHydration();
    });
  });
}

getPermissions();

function normalizeSitePattern(domain) {
  return normalizeMatchPattern(domain, isValidPatternPort);
}
