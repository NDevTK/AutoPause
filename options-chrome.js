/* global chrome */
export {isValidPatternPort} from './match-pattern.js';

export function getSiteExclude(url) {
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
