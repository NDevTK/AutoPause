/* global browser */
// Firefox match patterns do not support port numbers (Bugzilla 1362809).
export function isValidPatternPort() {
  return false;
}

export function getSitePermission(url) {
  const hostOrigin = `${url.protocol}//${url.hostname}`;
  const display = url.protocol === 'https:' ? url.hostname : hostOrigin;
  const portSuffix = url.port ? ' (all ports)' : '';
  return {
    pattern: `${hostOrigin}/*`,
    allowLabel: `Allow ${display}${portSuffix}`,
    excludeLabel: `Exclude ${display}${portSuffix}`
  };
}

const isMac = /Mac|iPhone|iPad|iPod/i.test(
  navigator.platform || navigator.userAgent
);

const mediaKeys = new Set([
  'MediaNextTrack',
  'MediaPlayPause',
  'MediaPrevTrack',
  'MediaStop'
]);

const namedSpecialKeys = new Map([
  ['ArrowUp', 'Up'],
  ['ArrowDown', 'Down'],
  ['ArrowLeft', 'Left'],
  ['ArrowRight', 'Right'],
  ['Home', 'Home'],
  ['End', 'End'],
  ['PageUp', 'PageUp'],
  ['PageDown', 'PageDown'],
  ['Insert', 'Insert'],
  ['Delete', 'Delete']
]);

function extractMainShortcutKey(event) {
  if (/^[a-zA-Z]$/.test(event.key)) {
    return {key: event.key.toUpperCase(), standalone: false};
  }
  if (/^[0-9]$/.test(event.key)) {
    return {key: event.key, standalone: false};
  }
  if (/^F(?:[1-9]|1[0-2])$/.test(event.key)) {
    return {key: event.key, standalone: true};
  }
  if (mediaKeys.has(event.key)) {
    return {key: event.key, standalone: true};
  }
  if (event.key === ',') {
    return {key: 'Comma', standalone: false};
  }
  if (event.key === '.') {
    return {key: 'Period', standalone: false};
  }
  if (event.key === ' ') {
    return {key: 'Space', standalone: false};
  }
  if (namedSpecialKeys.has(event.key)) {
    return {key: namedSpecialKeys.get(event.key), standalone: false};
  }
  const letterMatch = /^Key([A-Z])$/.exec(event.code);
  if (letterMatch) return {key: letterMatch[1], standalone: false};
  const digitMatch = /^Digit([0-9])$/.exec(event.code);
  if (digitMatch) return {key: digitMatch[1], standalone: false};
  if (event.code === 'Comma') {
    return {key: 'Comma', standalone: false};
  }
  if (event.code === 'Period') {
    return {key: 'Period', standalone: false};
  }
  if (event.code === 'Space') {
    return {key: 'Space', standalone: false};
  }
  return null;
}

function shortcutFromKeyboardEvent(event) {
  const main = extractMainShortcutKey(event);
  if (!main) {
    return {
      error: 'Unsupported key — use A–Z, 0–9, F1–F12, arrows, Space, or ./,'
    };
  }
  if (mediaKeys.has(main.key)) {
    return {shortcut: main.key};
  }

  const primaryMods = [];
  if (isMac) {
    if (event.metaKey) primaryMods.push('Command');
    if (event.ctrlKey) primaryMods.push('MacCtrl');
  } else if (event.ctrlKey) {
    primaryMods.push('Ctrl');
  }
  if (event.altKey) primaryMods.push('Alt');

  if (primaryMods.length === 0) {
    if (main.standalone && !event.shiftKey) {
      return {shortcut: main.key};
    }
    return {
      error: isMac
        ? 'Include Cmd, Ctrl, or Option (e.g. Alt+K)'
        : 'Include Ctrl or Alt (e.g. Alt+K)'
    };
  }

  const mods = primaryMods.slice();
  if (event.shiftKey) mods.push('Shift');
  if (mods.length > 2) {
    return {error: 'Shortcuts support at most two modifier keys'};
  }

  return {shortcut: `${mods.join('+')}+${main.key}`};
}

var commands = [];
var shortcuts = document.getElementById('shortcuts');
var shortcutError = null;
var footerEl = null;

function getCommandLabel(command) {
  return (
    command.description ||
    (command.name === '_execute_action' ? 'Open AutoPause popup' : command.name)
  );
}

function clearShortcutError() {
  if (shortcutError && !shortcuts.querySelector('input:invalid')) {
    shortcutError.textContent = '';
    shortcutError.hidden = true;
  }
}

function showShortcutError(message) {
  if (!shortcutError) return;
  shortcutError.textContent = message;
  shortcutError.hidden = false;
}

function syncShortcutsBadge() {
  const badge = document.getElementById('shortcutscount');
  if (!badge) return;
  const count = commands.filter((cmd) => Boolean(cmd.shortcut)).length;
  badge.textContent = count > 0 ? `${count} set` : '';
  badge.hidden = count === 0;
}

async function applyShortcut(command, nextShortcut, input, clearBtn) {
  try {
    await browser.commands.update({
      name: command.name,
      shortcut: nextShortcut
    });
    command.shortcut = nextShortcut;
    input.value = nextShortcut;
    input.setCustomValidity('');
    clearBtn.hidden = !nextShortcut;
    clearShortcutError();
    syncShortcutsBadge();
    if (nextShortcut) input.blur();
  } catch {
    const msg = `Invalid or unavailable shortcut "${nextShortcut}" for ${getCommandLabel(command)}`;
    input.setCustomValidity(msg);
    showShortcutError(msg);
  }
}

getCommands();

async function getCommands() {
  commands = await browser.commands.getAll();
  commands.forEach((command) => {
    const id = command.name + 'shortcut';
    const commandLabel = getCommandLabel(command);
    const existingInput = document.getElementById(id);
    if (existingInput) {
      existingInput.value = command.shortcut || '';
      existingInput.setCustomValidity('');
      const clearBtn =
        existingInput.parentElement?.querySelector('.shortcut-clear');
      if (clearBtn) clearBtn.hidden = !command.shortcut;
      return;
    }

    const row = document.createElement('div');
    row.className = 'shortcut-row';

    const label = document.createElement('label');
    label.textContent = commandLabel;
    label.setAttribute('for', id);

    const control = document.createElement('div');
    control.className = 'shortcut-control';

    const input = document.createElement('input');
    input.type = 'text';
    input.id = id;
    input.readOnly = true;
    input.placeholder = 'Not set';
    input.value = command.shortcut || '';

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'shortcut-clear';
    clearBtn.textContent = '×';
    clearBtn.title = 'Clear shortcut';
    clearBtn.setAttribute('aria-label', `Clear ${commandLabel} shortcut`);
    clearBtn.hidden = !command.shortcut;

    input.addEventListener('focus', () => {
      input.placeholder = 'Press keys…';
      input.setCustomValidity('');
      clearShortcutError();
    });

    input.addEventListener('blur', () => {
      input.placeholder = 'Not set';
    });

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Tab') return;
      if (event.key === 'Escape') {
        event.preventDefault();
        input.blur();
        return;
      }
      if (
        (event.key === 'Backspace' || event.key === 'Delete') &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        applyShortcut(command, '', input, clearBtn);
        return;
      }
      if (
        event.key === 'Control' ||
        event.key === 'Shift' ||
        event.key === 'Alt' ||
        event.key === 'Meta' ||
        event.key === 'OS' ||
        event.key === 'AltGraph'
      ) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      const parsed = shortcutFromKeyboardEvent(event);
      if (parsed.error) {
        input.setCustomValidity(parsed.error);
        showShortcutError(parsed.error);
        return;
      }
      applyShortcut(command, parsed.shortcut, input, clearBtn);
    });

    clearBtn.addEventListener('click', () => {
      applyShortcut(command, '', input, clearBtn);
    });

    control.appendChild(input);
    control.appendChild(clearBtn);
    row.appendChild(label);
    row.appendChild(control);

    if (shortcutError) {
      shortcuts.insertBefore(row, shortcutError);
    } else {
      shortcuts.appendChild(row);
    }
  });

  if (!footerEl) {
    shortcutError = document.createElement('p');
    shortcutError.className = 'error';
    shortcutError.setAttribute('role', 'alert');
    shortcutError.hidden = true;
    shortcuts.appendChild(shortcutError);

    footerEl = document.createElement('div');
    footerEl.className = 'actions';

    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent =
      'Click a field and press a key combination (Backspace or × to clear)';
    footerEl.appendChild(hint);

    if (typeof browser.commands.reset === 'function') {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn-subtle';
      resetBtn.textContent = 'Reset defaults';
      resetBtn.addEventListener('click', async () => {
        await Promise.allSettled(
          commands.map((cmd) => browser.commands.reset(cmd.name))
        );
        getCommands();
      });
      footerEl.appendChild(resetBtn);
    }

    if (typeof browser.commands.openShortcutSettings === 'function') {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn-subtle';
      openBtn.textContent = 'Manage in Firefox';
      openBtn.addEventListener('click', () => {
        browser.commands.openShortcutSettings();
      });
      footerEl.appendChild(openBtn);
    }

    shortcuts.appendChild(footerEl);
  }

  clearShortcutError();
  syncShortcutsBadge();
}
