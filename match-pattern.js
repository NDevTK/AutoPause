function stripTrailingDots(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 46) end--;
  return end === value.length ? value : value.slice(0, end);
}

function canonicalizePatternHost(host) {
  if (!host || host.length > 2048 || /[\s\\%]/.test(host)) return null;
  try {
    const url = new URL(`http://${host}`);
    if (
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return null;
    }
    const stripped = stripTrailingDots(url.hostname);
    if (!stripped) return null;
    if (stripped !== url.hostname) {
      return new URL(`http://${stripped}`).hostname || null;
    }
    return stripped;
  } catch {
    return null;
  }
}

export function isValidPatternPort(scheme, port) {
  if (port === '*') return scheme !== 'file';
  return (
    (scheme === 'http' || scheme === 'https' || scheme === 'ftp') &&
    /^(?:0|[1-9]\d{0,4})$/.test(port) &&
    Number(port) <= 65535
  );
}

export function parseMatchPattern(pattern, validatePort = isValidPatternPort) {
  if (
    typeof pattern !== 'string' ||
    pattern.length === 0 ||
    pattern.length > 4096
  ) {
    return null;
  }
  if (pattern === '<all_urls>') {
    return {allUrls: true, path: '/*'};
  }
  const schemeSep = pattern.indexOf('://');
  if (schemeSep === -1) return null;
  const scheme = pattern.slice(0, schemeSep);
  if (
    scheme !== 'http' &&
    scheme !== 'https' &&
    scheme !== 'file' &&
    scheme !== 'ftp' &&
    scheme !== '*'
  ) {
    return null;
  }
  const pathStart = pattern.indexOf('/', schemeSep + 3);
  if (pathStart === -1) return null;
  const host = pattern.slice(schemeSep + 3, pathStart);
  const path = pattern.slice(pathStart);

  if (scheme === 'file') {
    if (host === '' || host === '*') {
      return {allUrls: false, path};
    }
    if (host.includes(':')) return null;
    if (host.startsWith('*.')) {
      const sub = host.slice(2);
      if (sub.startsWith('[') || sub.includes('*')) return null;
      return canonicalizePatternHost(sub) !== null
        ? {allUrls: false, path}
        : null;
    }
    if (host.includes('*') || canonicalizePatternHost(host) === null) {
      return null;
    }
    try {
      new URL(`file://${host}/`);
      return {allUrls: false, path};
    } catch {
      return null;
    }
  }

  if (host === '') return null;
  let rawHost;
  let port = null;
  if (host.startsWith('[')) {
    const closeIdx = host.indexOf(']');
    if (closeIdx === -1) return null;
    rawHost = host.slice(0, closeIdx + 1);
    const rest = host.slice(closeIdx + 1);
    if (rest !== '') {
      if (!rest.startsWith(':')) return null;
      port = rest.slice(1);
    }
  } else {
    const colonIdx = host.indexOf(':');
    if (colonIdx === -1) {
      rawHost = host;
    } else {
      rawHost = host.slice(0, colonIdx);
      port = host.slice(colonIdx + 1);
    }
  }

  if (port !== null && !validatePort(scheme, port)) {
    return null;
  }

  if (rawHost === '*') {
    return {allUrls: false, path};
  }
  if (rawHost.startsWith('*.')) {
    const sub = rawHost.slice(2);
    if (sub.startsWith('[') || sub.includes('*')) return null;
    return canonicalizePatternHost(sub) !== null
      ? {allUrls: false, path}
      : null;
  }
  if (rawHost.includes('*')) return null;
  return canonicalizePatternHost(rawHost) !== null
    ? {allUrls: false, path}
    : null;
}
