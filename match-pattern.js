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
    if (!stripped || stripped.startsWith('.') || stripped.includes('..')) {
      return null;
    }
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

export function normalizeMatchPattern(
  pattern,
  validatePort = isValidPatternPort
) {
  if (
    typeof pattern !== 'string' ||
    pattern.length === 0 ||
    pattern.length > 2064
  ) {
    return null;
  }
  if (pattern === '<all_urls>') {
    return '<all_urls>';
  }
  const schemeSep = pattern.indexOf('://');
  let scheme;
  let rest;
  if (schemeSep === -1) {
    if (!pattern.includes('.') || pattern.startsWith('[')) return null;
    scheme = 'https';
    rest = pattern;
  } else {
    scheme = pattern.slice(0, schemeSep).toLowerCase();
    rest = pattern.slice(schemeSep + 3);
  }
  if (
    scheme !== 'http' &&
    scheme !== 'https' &&
    scheme !== 'file' &&
    scheme !== 'ftp' &&
    scheme !== '*'
  ) {
    return null;
  }
  const host = rest.endsWith('/*')
    ? rest.slice(0, -2)
    : rest.endsWith('/')
      ? rest.slice(0, -1)
      : rest;
  if (host.includes('/')) return null;

  if (scheme === 'file') {
    return host === '' || host === '*' ? 'file:///*' : null;
  }

  if (host === '') return null;
  let rawHost;
  let port = null;
  if (host.startsWith('[')) {
    const closeIdx = host.indexOf(']');
    if (closeIdx === -1) return null;
    rawHost = host.slice(0, closeIdx + 1);
    const afterBracket = host.slice(closeIdx + 1);
    if (afterBracket !== '') {
      if (!afterBracket.startsWith(':')) return null;
      port = afterBracket.slice(1);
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
  const portSuffix = port !== null && port !== '*' ? `:${port}` : '';

  if (rawHost === '*') {
    return `${scheme}://*${portSuffix}/*`;
  }
  if (rawHost.startsWith('*.')) {
    const sub = rawHost.slice(2);
    if (sub.startsWith('[') || sub.includes('*')) return null;
    const canonSub = canonicalizePatternHost(sub);
    return canonSub !== null
      ? `${scheme}://*.${canonSub}${portSuffix}/*`
      : null;
  }
  if (rawHost.includes('*')) return null;
  const canonHost = canonicalizePatternHost(rawHost);
  return canonHost !== null ? `${scheme}://${canonHost}${portSuffix}/*` : null;
}

function stripPortFromAuthority(authority) {
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    return closeIdx === -1 ? authority : authority.slice(0, closeIdx + 1);
  }
  const colonIdx = authority.indexOf(':');
  return colonIdx === -1 ? authority : authority.slice(0, colonIdx);
}

export function suggestOriginPattern(
  pattern,
  validatePort = isValidPatternPort
) {
  if (
    typeof pattern !== 'string' ||
    pattern.length === 0 ||
    pattern.length > 4096
  ) {
    return null;
  }
  const schemeSep = pattern.indexOf('://');
  let scheme;
  let afterScheme;
  if (schemeSep === -1) {
    if (!pattern.includes('.') || pattern.startsWith('[')) return null;
    scheme = 'https';
    afterScheme = pattern;
  } else {
    scheme = pattern.slice(0, schemeSep).toLowerCase();
    afterScheme = pattern.slice(schemeSep + 3);
  }
  if (scheme === 'file') {
    return normalizeMatchPattern('file:///*', validatePort);
  }
  const endIdx = afterScheme.search(/[/?#]/);
  const authority = endIdx === -1 ? afterScheme : afterScheme.slice(0, endIdx);
  if (!authority) return null;
  const direct = normalizeMatchPattern(
    `${scheme}://${authority}`,
    validatePort
  );
  if (direct !== null) return direct;
  const hostOnly = stripPortFromAuthority(authority);
  if (hostOnly !== authority) {
    return normalizeMatchPattern(`${scheme}://${hostOnly}`, validatePort);
  }
  return null;
}

export function formatMatchPattern(pattern) {
  if (pattern === '<all_urls>') return 'All sites';
  if (pattern === 'file:///*') return 'file:///';
  if (typeof pattern !== 'string') return '';
  if (pattern.startsWith('https://') && pattern.endsWith('/*')) {
    const host = pattern.slice(8, -2);
    if (host !== '*' && !host.startsWith('*:')) {
      return host;
    }
  }
  return pattern.endsWith('/*') ? pattern.slice(0, -2) : pattern;
}
