/* global chrome */
export {isValidPatternPort} from './match-pattern.js';

export function getSitePermission(url) {
  const display = url.protocol === 'https:' ? url.host : url.origin;
  return {
    pattern: `${url.origin}/*`,
    allowLabel: `Allow ${display}`,
    excludeLabel: `Exclude ${display}`
  };
}

var chromeonly = document.getElementById('chromeonly');
chromeonly.hidden = false;

var shortcuts = document.getElementById('shortcuts');

function renderChromeShortcuts(list) {
  shortcuts.textContent = '';
  if (Array.isArray(list)) {
    let setCount = 0;
    for (const cmd of list) {
      if (cmd.name === '_execute_action' && !cmd.shortcut) continue;
      if (cmd.shortcut) setCount++;

      const row = document.createElement('div');
      row.className = 'shortcut-row';

      const desc = document.createElement('span');
      desc.className = 'shortcut-desc';
      desc.textContent =
        cmd.description ||
        (cmd.name === '_execute_action' ? 'Open AutoPause popup' : cmd.name);

      const kbd = document.createElement('kbd');
      kbd.className = cmd.shortcut ? 'kbd' : 'kbd is-unset';
      kbd.textContent = cmd.shortcut || 'Not set';

      row.appendChild(desc);
      row.appendChild(kbd);
      shortcuts.appendChild(row);
    }

    const badge = document.getElementById('shortcutscount');
    if (badge) {
      badge.textContent = setCount > 0 ? `${setCount} set` : '';
      badge.hidden = setCount === 0;
    }
  }

  const actions = document.createElement('div');
  actions.className = 'actions';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = 'Edit shortcuts';
  btn.addEventListener('click', () => {
    chrome.tabs.create({url: 'chrome://extensions/shortcuts'});
  });
  actions.appendChild(btn);
  shortcuts.appendChild(actions);
}

if (typeof chrome.commands?.getAll === 'function') {
  chrome.commands.getAll(renderChromeShortcuts);
} else {
  renderChromeShortcuts(null);
}
