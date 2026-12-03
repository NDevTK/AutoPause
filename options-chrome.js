'use strict';
/* global chrome */
const hostPattern = '(?:\\*|(?:\\*\\.)?[^*/:?#@\\[\\]]+|\\[[0-9a-fA-F:]+\\])';
const portPattern =
  '(?:\\*|6553[0-5]|655[0-2]\\d|65[0-4]\\d{2}|6[0-4]\\d{3}|[1-5]\\d{4}|[1-9]\\d{0,3}|0)';
var matchPatternRegex = new RegExp(
  `^(?:(?:https?|ftp):\\/\\/${hostPattern}(?::${portPattern})?|\\*:\\/\\/${hostPattern}(?::\\*)?|file:\\/\\/${hostPattern}?)\\/.*$`
);

function getSiteExclude(url) {
  return {
    pattern: `${url.origin}/*`,
    label: `Exclude ${url.origin}`
  };
}

var chromeonly = document.getElementById('chromeonly');
chromeonly.hidden = false;

var shortcuts = document.getElementById('shortcuts');
var btn = document.createElement('button');
btn.innerText = 'Edit shortcuts';

btn.addEventListener('click', () => {
  chrome.tabs.create({url: 'chrome://extensions/shortcuts'});
});

shortcuts.appendChild(btn);
