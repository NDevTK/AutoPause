/* global browser */
// Firefox match patterns do not support port numbers (Bugzilla 1362809).
export function isValidPatternPort() {
  return false;
}

export function getSiteExclude(url) {
  const hostOrigin = `${url.protocol}//${url.hostname}`;
  return {
    pattern: `${hostOrigin}/*`,
    label: url.port
      ? `Exclude ${hostOrigin} (all ports)`
      : `Exclude ${hostOrigin}`
  };
}

var commands = [];
var shortcuts = document.getElementById('shortcuts');
var shortcutError = null;
var saveBtn = null;

async function commandsUpdate() {
  const invalidNames = [];
  let updated = false;
  for (const command of commands) {
    const id = command.name + 'shortcut';
    const element = document.getElementById(id);
    if (element.value !== command.shortcut) {
      try {
        await browser.commands.update({
          name: command.name,
          shortcut: element.value
        });
        element.setCustomValidity('');
        updated = true;
      } catch {
        element.setCustomValidity('Invalid shortcut used.');
        invalidNames.push(command.description || command.name);
      }
    } else {
      element.setCustomValidity('');
    }
  }
  if (shortcutError) {
    if (invalidNames.length > 0) {
      shortcutError.textContent = `Invalid shortcut for: ${invalidNames.join(', ')}`;
      shortcutError.hidden = false;
      const firstInvalid = shortcuts.querySelector('input:invalid');
      firstInvalid?.reportValidity();
    } else {
      shortcutError.textContent = '';
      shortcutError.hidden = true;
    }
  }
  if (updated && invalidNames.length === 0) {
    getCommands();
  }
}

shortcuts.addEventListener('keyup', (event) => {
  if (event.key === 'Enter' && event.target.tagName === 'INPUT') {
    event.preventDefault();
    commandsUpdate();
  }
});

getCommands();

async function getCommands() {
  commands = await browser.commands.getAll();
  commands.forEach((command) => {
    const id = command.name + 'shortcut';
    const element = document.getElementById(id);
    if (element) {
      element.value = command.shortcut;
      element.setCustomValidity('');
      return;
    }
    const label = document.createElement('label');
    label.innerText = command.description + ' ';
    label.setAttribute('for', id);
    const input = document.createElement('input');
    input.type = 'text';
    input.id = id;
    input.value = command.shortcut;
    input.addEventListener('input', () => {
      input.setCustomValidity('');
      if (shortcutError && !shortcuts.querySelector('input:invalid')) {
        shortcutError.textContent = '';
        shortcutError.hidden = true;
      }
    });
    label.appendChild(input);
    if (shortcutError) {
      shortcuts.insertBefore(label, shortcutError);
    } else {
      shortcuts.appendChild(label);
    }
  });
  if (!saveBtn) {
    shortcutError = document.createElement('p');
    shortcutError.className = 'error';
    shortcutError.setAttribute('role', 'alert');
    shortcutError.hidden = true;
    shortcuts.appendChild(shortcutError);
    saveBtn = document.createElement('div');
    saveBtn.className = 'actions';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.innerText = 'Save shortcuts';
    btn.addEventListener('click', commandsUpdate);
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.innerText = 'Or press Enter after editing';
    saveBtn.appendChild(btn);
    saveBtn.appendChild(hint);
    shortcuts.appendChild(saveBtn);
  }
}
