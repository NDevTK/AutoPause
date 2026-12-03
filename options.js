/* global chrome */
import {normalizeMatchPattern} from './match-pattern.js';
import {getSiteExclude, isValidPatternPort} from './options-browser.js';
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

var userinput = document.getElementById('userinput');
var exclude = document.getElementById('exclude');
var permissionError = document.getElementById('permissionerror');
var excludeList = [];
var currentSitePattern = null;
var currentTab = null;
var canRequestAccess = false;
const isPopupView = Boolean(
  chrome.extension?.getViews?.({type: 'popup'})?.includes(window)
);
if (isPopupView) document.documentElement.classList.add('popup');
var sessionState = {
  ignoredTabs: [],
  backgroundaudio: [],
  autoPauseWindow: null,
  manualPaused: false
};

function clearPermissionError() {
  if (permissionError && userinput.validity.valid && exclude.validity.valid) {
    permissionError.textContent = '';
    permissionError.hidden = true;
  }
}

function setSiteInputValue(input, patterns) {
  input.value = patterns.join(' ');
  input.setCustomValidity('');
  clearPermissionError();
}

const common = new Map([
  ['youtube', 'https://www.youtube.com/*'],
  ['soundcloud', 'https://soundcloud.com/*'],
  ['twitch', 'https://www.twitch.tv/*'],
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
  ['facebook', 'https://www.facebook.com/*']
]);

// User edits or presses enter in site inputs
for (const input of [userinput, exclude]) {
  input.addEventListener('input', () => {
    const result = input.value.split(' ');
    let changed = false;
    for (const [index, value] of result.entries()) {
      const key = value.toLowerCase();
      if (common.has(key)) {
        result[index] = common.get(key);
        changed = true;
      }
    }
    if (changed) input.value = result.join(' ');
    input.setCustomValidity('');
    clearPermissionError();
  });
  input.addEventListener('keyup', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      permissionUpdate();
    }
  });
}

document.getElementById('savepermissions').addEventListener('click', () => {
  permissionUpdate();
});

chrome.permissions.onAdded.addListener(getPermissions);
chrome.permissions.onRemoved.addListener(getPermissions);

function syncSiteExcludeCheckbox() {
  if (!currentSitePattern) return;
  const siteExclude = document.getElementById('siteexclude');
  if (siteExclude)
    siteExclude.checked = excludeList.includes(currentSitePattern);
}

function syncRequestAccessVisibility() {
  const requestAccess = document.getElementById('requestaccess');
  const tabActions = document.getElementById('tabactions');
  const show = canRequestAccess && !hasProperty(options, 'nopermission');
  if (requestAccess) requestAccess.hidden = !show;
  if (tabActions) tabActions.hidden = !show;
}

function syncTabContext() {
  document.getElementById('manualpause').checked = Boolean(
    sessionState.manualPaused
  );
  if (!currentTab) return;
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
}

// Security: chrome.storage.sync is not safe from website content scripts.
chrome.storage.sync.get(['options', 'exclude'], (result) => {
  if (typeof result.options === 'object' && result.options !== null) {
    options = result.options;
    applyChanges();
  }
  if (Array.isArray(result.exclude)) {
    excludeList = result.exclude;
    setSiteInputValue(exclude, excludeList);
    syncSiteExcludeCheckbox();
  }
});

chrome.storage.onChanged.addListener((result, areaName) => {
  if (areaName === 'session') {
    if (
      typeof result.state === 'object' &&
      result.state !== null &&
      typeof result.state.newValue === 'object' &&
      result.state.newValue !== null
    ) {
      sessionState = Object.assign(
        {
          ignoredTabs: [],
          backgroundaudio: [],
          autoPauseWindow: null,
          manualPaused: false
        },
        result.state.newValue
      );
      syncTabContext();
    }
    return;
  }
  // Security: onChanged fires for every storage area, settings only live in sync.
  if (areaName !== 'sync') return;
  if (
    typeof result.options === 'object' &&
    result.options !== null &&
    typeof result.options.newValue === 'object' &&
    result.options.newValue !== null
  ) {
    options = result.options.newValue;
    applyChanges();
  }
  if (
    typeof result.exclude === 'object' &&
    result.exclude !== null &&
    Array.isArray(result.exclude.newValue)
  ) {
    excludeList = result.exclude.newValue;
    setSiteInputValue(exclude, excludeList);
    syncSiteExcludeCheckbox();
  }
});

{
  const manualPause = document.getElementById('manualpause');
  manualPause.onclick = () => {
    chrome.runtime.sendMessage({
      type: 'manualpause',
      enabled: manualPause.checked
    });
  };

  chrome.storage.session.get('state', (result) => {
    if (typeof result.state === 'object' && result.state !== null) {
      sessionState = Object.assign(sessionState, result.state);
      syncTabContext();
    }
  });

  Promise.all([
    chrome.tabs.query({active: true, currentWindow: true}),
    new Promise((resolve) => chrome.tabs.getCurrent(resolve))
  ]).then(([[tab], selfTab]) => {
    if (
      !tab ||
      typeof tab.id !== 'number' ||
      tab.url?.startsWith(location.origin) ||
      (!isPopupView && (!selfTab || selfTab.id === tab.id))
    ) {
      return;
    }
    currentTab = tab;
    document.getElementById('tabcontrols').hidden = false;
    const tabIgnore = document.getElementById('tabignore');
    const tabBackground = document.getElementById('tabbackground');
    const winAutoPause = document.getElementById('winautopause');
    syncTabContext();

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

    if (typeof tab.url === 'string' && /^https?:\/\//.test(tab.url)) {
      let url = null;
      try {
        url = new URL(tab.url);
      } catch {}
      if (url) {
        const siteExcludeInfo = getSiteExclude(url);
        currentSitePattern =
          normalizeSitePattern(siteExcludeInfo.pattern) ??
          siteExcludeInfo.pattern;
        const siteExcludeRow = document.getElementById('siteexcluderow');
        const siteExcludeLabel = document.getElementById('siteexcludelabel');
        const siteExclude = document.getElementById('siteexclude');
        siteExcludeLabel.textContent = siteExcludeInfo.label;
        siteExcludeRow.hidden = false;
        syncSiteExcludeCheckbox();
        siteExclude.onclick = () => {
          if (siteExclude.checked) {
            if (!excludeList.includes(currentSitePattern))
              excludeList = excludeList.concat(currentSitePattern);
          } else {
            excludeList = excludeList.filter((p) => p !== currentSitePattern);
          }
          setSiteInputValue(exclude, excludeList);
          chrome.storage.sync.set({exclude: excludeList});
        };
      }
    } else if (
      !tab.url &&
      typeof chrome.permissions?.addHostAccessRequest === 'function'
    ) {
      canRequestAccess = true;
      const requestAccess = document.getElementById('requestaccess');
      syncRequestAccessVisibility();
      requestAccess.onclick = () => {
        chrome.permissions
          .addHostAccessRequest({tabId: tab.id})
          .then(() => {
            window.close();
          })
          .catch(() => {
            canRequestAccess = false;
            syncRequestAccessVisibility();
          });
      };
    }
  });
}

function applyChanges() {
  supported.forEach((id) => {
    var state = hasProperty(options, id);
    document.getElementById(id).checked = state;
  });
  syncRequestAccessVisibility();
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
  return new Promise((resolve) => {
    chrome.storage.sync.set(
      {
        options
      },
      function (result) {
        resolve(result);
      }
    );
  });
}

function getPermissions() {
  chrome.permissions.getAll((resp) => {
    permissions = resp.origins;
    setSiteInputValue(userinput, permissions);
  });
}

getPermissions();

function normalizeSitePattern(domain) {
  return normalizeMatchPattern(domain, isValidPatternPort);
}

function permissionUpdate() {
  const rawDomains = userinput.value.trim().split(/\s+/).filter(Boolean);
  const rawExclude = exclude.value.trim().split(/\s+/).filter(Boolean);
  const invalidDomains = [];
  const domains = [];
  for (const pattern of rawDomains) {
    const normalized = normalizeSitePattern(pattern);
    if (normalized === null) {
      if (!invalidDomains.includes(pattern)) invalidDomains.push(pattern);
    } else if (!domains.includes(normalized)) {
      domains.push(normalized);
    }
  }
  const invalidExclude = [];
  const newExclude = [];
  for (const pattern of rawExclude) {
    const normalized = normalizeSitePattern(pattern);
    if (normalized === null) {
      if (!invalidExclude.includes(pattern)) invalidExclude.push(pattern);
    } else if (!newExclude.includes(normalized)) {
      newExclude.push(normalized);
    }
  }

  const domainError =
    invalidDomains.length > 0
      ? `Invalid match pattern: ${invalidDomains.join(', ')}`
      : '';
  const excludeError =
    invalidExclude.length > 0
      ? `Invalid match pattern: ${invalidExclude.join(', ')}`
      : '';

  userinput.setCustomValidity(domainError);
  exclude.setCustomValidity(excludeError);

  if (domainError || excludeError) {
    if (permissionError) {
      permissionError.textContent = [domainError, excludeError]
        .filter(Boolean)
        .join(' ');
      permissionError.hidden = false;
    }
    (domainError ? userinput : exclude).reportValidity();
    return;
  }

  clearPermissionError();

  const add = domains.filter((domain) => !permissions.includes(domain));
  const remove = permissions.filter(
    (permission) => !domains.includes(permission)
  );

  const excludeChanged =
    newExclude.length !== excludeList.length ||
    newExclude.some((pattern, index) => pattern !== excludeList[index]);
  excludeList = newExclude;
  if (excludeChanged) {
    chrome.storage.sync.set({exclude: newExclude});
  }
  setSiteInputValue(exclude, newExclude);
  syncSiteExcludeCheckbox();

  if (remove.length > 0) {
    chrome.permissions.remove(
      {
        origins: remove
      },
      () => {
        void chrome.runtime.lastError;
        getPermissions();
      }
    );
  }
  // Security: Maybe discourage the usage of <all_urls>
  if (add.length > 0) {
    chrome.permissions.request(
      {
        origins: add
      },
      () => {
        void chrome.runtime.lastError;
        getPermissions();
      }
    );
  }
  if (add.length === 0 && remove.length === 0) {
    setSiteInputValue(userinput, permissions);
  }
}
