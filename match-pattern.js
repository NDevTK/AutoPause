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
    pattern.length > 2064
  ) {
    return null;
  }
  if (pattern === '<all_urls>') {
    return {allUrls: true};
  }
  const match = /^(https?|file|ftp|\*):\/\/([^/]*)\/\*$/.exec(pattern);
  if (!match) return null;
  const [, scheme, host] = match;

  if (scheme === 'file') {
    if (host !== '' && host !== '*') return null;
    return {
      allUrls: false,
      scheme,
      wildcardHost: true,
      subdomain: false,
      host: '',
      port: null
    };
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
    return {
      allUrls: false,
      scheme,
      wildcardHost: true,
      subdomain: false,
      host: '',
      port
    };
  }
  if (rawHost.startsWith('*.')) {
    const sub = rawHost.slice(2);
    if (sub.startsWith('[') || sub.includes('*')) return null;
    const baseHost = canonicalizePatternHost(sub);
    if (baseHost === null) return null;
    return {
      allUrls: false,
      scheme,
      wildcardHost: false,
      subdomain: true,
      host: baseHost,
      port
    };
  }
  if (rawHost.includes('*')) return null;
  const baseHost = canonicalizePatternHost(rawHost);
  if (baseHost === null) return null;
  return {
    allUrls: false,
    scheme,
    wildcardHost: false,
    subdomain: false,
    host: baseHost,
    port
  };
}

export function compileMatchPatterns(patterns) {
  const compiled = [];
  for (const pattern of patterns) {
    const parsed = parseMatchPattern(pattern);
    if (parsed) {
      compiled.push(parsed);
    } else {
      console.error('Invalid pattern:', pattern);
    }
  }
  return compiled;
}

function parseUrlOrigin(url) {
  if (typeof url !== 'string' || url.length === 0) return null;
  const schemeMatch = /^(https?|file|ftp):\/\//i.exec(url);
  if (!schemeMatch) return null;
  const schemeEnd = schemeMatch[0].length;
  const limit = Math.min(url.length, schemeEnd + 2049);
  let authEnd = limit;
  for (let i = schemeEnd; i < limit; i++) {
    const c = url.charCodeAt(i);
    if (c === 47 || c === 63 || c === 35) {
      authEnd = i;
      break;
    }
  }
  if (authEnd - schemeEnd > 2048) return null;
  try {
    const parsed = new URL(`${url.slice(0, authEnd)}/`);
    const scheme = parsed.protocol.slice(0, -1);
    return {
      scheme,
      host: stripTrailingDots(parsed.hostname),
      port:
        parsed.port ||
        (scheme === 'http'
          ? '80'
          : scheme === 'https'
            ? '443'
            : scheme === 'ftp'
              ? '21'
              : '')
    };
  } catch {
    return null;
  }
}

export function matchesCompiledPatterns(
  url,
  compiledList,
  extraCompiled = null
) {
  const hasMain = compiledList.length > 0;
  const hasExtra = extraCompiled !== null && extraCompiled.length > 0;
  if (!hasMain && !hasExtra) return false;
  const origin = parseUrlOrigin(url);
  if (!origin) return false;
  const check = (p) => {
    if (p.allUrls) return true;
    if (p.scheme === '*') {
      if (origin.scheme !== 'http' && origin.scheme !== 'https') return false;
    } else if (origin.scheme !== p.scheme) {
      return false;
    }
    if (!p.wildcardHost) {
      if (p.subdomain) {
        if (origin.host !== p.host && !origin.host.endsWith('.' + p.host)) {
          return false;
        }
      } else if (origin.host !== p.host) {
        return false;
      }
    }
    if (p.port !== null && p.port !== '*' && origin.port !== p.port) {
      return false;
    }
    return true;
  };
  return (
    (hasMain && compiledList.some(check)) ||
    (hasExtra && extraCompiled.some(check))
  );
}
