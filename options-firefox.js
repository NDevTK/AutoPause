'use strict';
/* global browser */
// Firefox match patterns do not support port numbers (Bugzilla 1362809).
var matchPatternRegex =
  /^(?:(?:https?|ftp|\*):\/\/(?:\*|(?:\*\.)?[^*/:?#@\[\]]+|\[[0-9a-fA-F:]+\])|file:\/\/(?:\*|(?:\*\.)?[^*/:?#@\[\]]+)?)\/.*$/;

function getSiteExclude(url) {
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
var saveBtn = null;

function commandsUpdate() {
  commands.forEach(async (command) => {
    const id = command.name + 'shortcut';
    const element = document.getElementById(id);
    if (element.value !== command.shortcut) {
      try {
        await browser.commands.update({
          name: command.name,
          shortcut: element.value
        });
      } catch {
        alert('Invalid shortcut used.');
      }
      getCommands();
    }
  });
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
      return;
    }
    const label = document.createElement('label');
    label.innerText = command.description + ' ';
    label.setAttribute('for', id);
    const input = document.createElement('input');
    input.type = 'text';
    input.id = id;
    input.value = command.shortcut;
    label.appendChild(input);
    if (saveBtn) {
      shortcuts.insertBefore(label, saveBtn);
    } else {
      shortcuts.appendChild(label);
    }
  });
  if (!saveBtn) {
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
