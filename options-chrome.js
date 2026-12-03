/* global chrome */
export function isValidPatternPort(scheme, port) {
  if (port === '*') return scheme !== 'file';
  return (
    (scheme === 'http' || scheme === 'https' || scheme === 'ftp') &&
    /^(?:0|[1-9]\d{0,4})$/.test(port) &&
    Number(port) <= 65535
  );
}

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
