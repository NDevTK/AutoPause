function canonicalizePatternHost(host) {
  if (!host) return null;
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
    return url.hostname.replace(/\.+$/, '') || null;
  } catch {
    return null;
  }
}

function defaultValidPatternPort(scheme, port) {
  if (port === '*') return scheme !== 'file';
  return (
    (scheme === 'http' || scheme === 'https' || scheme === 'ftp') &&
    /^(?:0|[1-9]\d{0,4})$/.test(port) &&
    Number(port) <= 65535
  );
}

export function parseMatchPattern(
  pattern,
  validatePort = defaultValidPatternPort
) {
  if (typeof pattern !== 'string' || pattern.length === 0) return null;
  if (pattern === '<all_urls>') {
    return {allUrls: true};
  }
  const match = /^(https?|file|ftp|\*):\/\/([^/]*)(\/.*)$/.exec(pattern);
  if (!match) return null;
  const [, scheme, host, path] = match;

  if (scheme === 'file') {
    if (host === '' || host === '*') {
      return {
        allUrls: false,
        scheme,
        wildcardHost: true,
        subdomain: false,
        host: '',
        port: null,
        path
      };
    }
    if (host.includes(':')) return null;
    if (host.startsWith('*.')) {
      const sub = host.slice(2);
      if (sub.startsWith('[') || sub.includes('*')) return null;
      const baseHost = canonicalizePatternHost(sub);
      if (baseHost === null) return null;
      return {
        allUrls: false,
        scheme,
        wildcardHost: false,
        subdomain: true,
        host: baseHost,
        port: null,
        path
      };
    }
    if (host.includes('*') || canonicalizePatternHost(host) === null) {
      return null;
    }
    try {
      const fileHost = new URL(`file://${host}/`).hostname.replace(/\.+$/, '');
      return {
        allUrls: false,
        scheme,
        wildcardHost: false,
        subdomain: false,
        host: fileHost,
        port: null,
        path
      };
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
    return {
      allUrls: false,
      scheme,
      wildcardHost: true,
      subdomain: false,
      host: '',
      port,
      path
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
      port,
      path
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
    port,
    path
  };
}

function matchGlob(text, pattern) {
  if (pattern === '/*') return text.startsWith('/');
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === text[ti]) {
      ti++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi++;
      matchIdx = ti;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      ti = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

export function matchesUrlPattern(pattern, parsedUrl) {
  const urlScheme = parsedUrl.protocol.slice(0, -1);
  const parsedPattern = parseMatchPattern(pattern);
  if (!parsedPattern) {
    console.error('Invalid pattern:', pattern);
    return false;
  }
  if (parsedPattern.allUrls) {
    return (
      urlScheme === 'http' ||
      urlScheme === 'https' ||
      urlScheme === 'file' ||
      urlScheme === 'ftp'
    );
  }
  if (parsedPattern.scheme === '*') {
    if (urlScheme !== 'http' && urlScheme !== 'https') return false;
  } else if (urlScheme !== parsedPattern.scheme) {
    return false;
  }
  if (!parsedPattern.wildcardHost) {
    const urlHost = parsedUrl.hostname.replace(/\.+$/, '');
    if (parsedPattern.subdomain) {
      if (
        urlHost !== parsedPattern.host &&
        !urlHost.endsWith('.' + parsedPattern.host)
      ) {
        return false;
      }
    } else if (urlHost !== parsedPattern.host) {
      return false;
    }
  }
  if (parsedPattern.port !== null && parsedPattern.port !== '*') {
    const effectivePort =
      parsedUrl.port ||
      (urlScheme === 'http'
        ? '80'
        : urlScheme === 'https'
          ? '443'
          : urlScheme === 'ftp'
            ? '21'
            : '');
    if (effectivePort !== parsedPattern.port) return false;
  }
  return matchGlob(parsedUrl.pathname + parsedUrl.search, parsedPattern.path);
}
