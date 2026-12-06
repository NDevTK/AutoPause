function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function createTabEntry(phase = 'pending') {
  return {
    phase,
    authorized: false,
    pausedByUs: false,
    selfMuted: false,
    legacy: false,
    seq: 0,
    resumeOnUnmute: false
  };
}

export function createState() {
  return {
    tabs: new Map(), // Tab ID -> {phase: 'audible' | 'pending' | 'muted', ...} (insertion order = MRU for 'audible')
    otherTabs: new Set(), // Tab IDs of audible media with no content-script permission
    audiblePiP: new Set(), // Opener tab IDs whose documentPictureInPicture tab is audible
    backgroundaudio: new Set(),
    ignoredTabs: new Set(),
    micTabs: new Set(), // Tab IDs with an active microphone stream
    pipOpeners: new Map(), // Document PiP tab ID -> opener tab ID
    mediaPlaying: null, // Tab ID of active media
    activeTab: null,
    activeWindowId: null,
    lastPlaying: null,
    lastToggled: null,
    lastLocked: null,
    heldByMic: false,
    heldByOther: false,
    playSeq: 0,
    manualPaused: false,
    autoPauseWindow: null,
    locked: false
  };
}

export function isAudibleMedia(state, id) {
  return state.tabs.get(id)?.phase === 'audible';
}

export function hasAnyAudibleMedia(state) {
  for (const entry of state.tabs.values()) {
    if (entry.phase === 'audible') return true;
  }
  return false;
}

export function hasAnyTrackedMedia(state) {
  for (const entry of state.tabs.values()) {
    if (entry.phase === 'audible' || entry.phase === 'pending') return true;
  }
  return false;
}

export function isPendingMedia(state, id) {
  return state.tabs.get(id)?.phase === 'pending';
}

export function isPendingAuthorized(state, id) {
  const entry = state.tabs.get(id);
  return Boolean(entry && entry.phase === 'pending' && entry.authorized);
}

export function isPausedPending(state, id) {
  const entry = state.tabs.get(id);
  return Boolean(entry && entry.phase === 'pending' && !entry.authorized);
}

export function hasResumableMedia(state, id) {
  const entry = state.tabs.get(id);
  return Boolean(
    entry &&
    (entry.phase === 'audible' ||
      (entry.phase === 'pending' && !entry.authorized))
  );
}

export function isTabMuted(state, id) {
  const entry = state.tabs.get(id);
  return Boolean(entry && (entry.phase === 'muted' || entry.selfMuted));
}

export function hasMutedMedia(state, id) {
  const entry = state.tabs.get(id);
  return Boolean(entry && (entry.selfMuted || entry.resumeOnUnmute));
}

export function isSelfMuted(state, id) {
  return Boolean(state.tabs.get(id)?.selfMuted);
}

export function isPausedByUs(state, id) {
  return Boolean(state.tabs.get(id)?.pausedByUs);
}

export function markAudibleMedia(state, id) {
  let entry = state.tabs.get(id);
  if (!entry) {
    entry = createTabEntry('audible');
    state.tabs.set(id, entry);
    return true;
  }
  const changed = entry.phase !== 'audible' || entry.authorized;
  entry.phase = 'audible';
  entry.authorized = false;
  return changed;
}

export function promoteAudibleTab(state, id, playSeq) {
  const entry = state.tabs.get(id) ?? createTabEntry('audible');
  entry.phase = 'audible';
  entry.authorized = false;
  entry.pausedByUs = false;
  entry.legacy = false;
  entry.seq = playSeq;
  // Re-insert to move tab to top MRU priority.
  state.tabs.delete(id);
  state.tabs.set(id, entry);
}

export function markPendingMedia(state, id, authorized = false) {
  let entry = state.tabs.get(id);
  if (entry?.phase === 'audible') return false;
  if (!entry) {
    entry = createTabEntry('pending');
    entry.authorized = Boolean(authorized);
    state.tabs.set(id, entry);
    return true;
  }
  const nextAuth = Boolean(authorized);
  const changed =
    entry.phase !== 'pending' ||
    entry.authorized !== nextAuth ||
    entry.selfMuted ||
    entry.legacy;
  entry.phase = 'pending';
  entry.authorized = nextAuth;
  entry.selfMuted = false;
  entry.legacy = false;
  return changed;
}

export function authorizePendingTab(state, id) {
  const entry = state.tabs.get(id);
  if (entry?.phase === 'pending' && !entry.authorized) {
    entry.authorized = true;
    return true;
  }
  return false;
}

export function deauthorizePendingTab(state, id) {
  const entry = state.tabs.get(id);
  if (entry?.phase === 'pending' && entry.authorized) {
    entry.authorized = false;
    return true;
  }
  return false;
}

export function markTabMuted(state, id, resumeOnUnmute = false) {
  let entry = state.tabs.get(id);
  if (!entry) {
    entry = createTabEntry('muted');
    state.tabs.set(id, entry);
  }
  entry.phase = 'muted';
  entry.authorized = false;
  entry.pausedByUs = false;
  entry.selfMuted = false;
  entry.legacy = false;
  entry.resumeOnUnmute = Boolean(resumeOnUnmute);
}

export function markSelfMuted(state, id) {
  const entry = state.tabs.get(id);
  if (entry?.phase === 'audible') {
    const changed = !entry.selfMuted || !entry.resumeOnUnmute;
    entry.selfMuted = true;
    entry.resumeOnUnmute = true;
    return changed;
  }
  return false;
}

export function clearTabMuteFlags(state, id) {
  const entry = state.tabs.get(id);
  if (!entry) return {hadSelfMuted: false, hadMutedMedia: false};
  const hadSelfMuted = entry.selfMuted;
  const hadMutedMedia = entry.selfMuted || entry.resumeOnUnmute;
  entry.selfMuted = false;
  entry.resumeOnUnmute = false;
  return {hadSelfMuted, hadMutedMedia};
}

export function markTabPausedByUs(state, id) {
  const entry = state.tabs.get(id);
  if (entry && entry.phase !== 'muted') {
    entry.pausedByUs = true;
  }
}

export function markTabUnpaused(state, id) {
  const entry = state.tabs.get(id);
  if (entry) {
    entry.pausedByUs = false;
  }
}

export function clearTabMedia(state, id) {
  let changed = state.tabs.delete(id);
  if (state.backgroundaudio.delete(id)) changed = true;
  if (state.lastToggled === id) {
    state.lastToggled = null;
    changed = true;
  }
  if (state.lastLocked === id) {
    state.lastLocked = null;
    changed = true;
  }
  return changed;
}

export function transferPiPMedia(state, pipId, openerId, allowed) {
  const pipEntry = state.tabs.get(pipId);
  state.tabs.delete(pipId);
  if (!pipEntry || !allowed) return;
  const openerEntry = state.tabs.get(openerId);
  if (pipEntry.phase === 'audible') {
    const mergedSeq = Math.max(openerEntry?.seq ?? 0, pipEntry.seq ?? 0);
    const pausedByUs = Boolean(
      openerEntry
        ? openerEntry.pausedByUs && pipEntry.pausedByUs
        : pipEntry.pausedByUs
    );
    const next = openerEntry ?? createTabEntry('audible');
    next.phase = 'audible';
    next.authorized = false;
    next.pausedByUs = pausedByUs;
    next.seq = mergedSeq;
    if (!openerEntry) {
      state.tabs.set(openerId, next);
    }
    if (state.mediaPlaying === pipId) {
      state.mediaPlaying = openerId;
    }
  } else if (pipEntry.phase === 'pending' && openerEntry?.phase !== 'audible') {
    const next = openerEntry ?? createTabEntry('pending');
    next.phase = 'pending';
    next.authorized = Boolean(next.authorized || pipEntry.authorized);
    next.pausedByUs = Boolean(
      openerEntry
        ? openerEntry.pausedByUs && pipEntry.pausedByUs
        : pipEntry.pausedByUs
    );
    state.tabs.set(openerId, next);
  }
}

export function updateLegacyMedia(state, limit = 5) {
  const audibleEntries = [];
  for (const entry of state.tabs.values()) {
    if (entry.phase === 'audible') audibleEntries.push(entry);
  }
  const cutoffIndex = audibleEntries.length - limit;
  for (let i = 0; i < audibleEntries.length; i++) {
    const entry = audibleEntries[i];
    if (
      (entry.seq > 0 && state.playSeq - entry.seq >= limit) ||
      i < cutoffIndex
    ) {
      entry.legacy = true;
    }
  }
}

export function clearLegacyMedia(state) {
  let changed = false;
  for (const entry of state.tabs.values()) {
    if (entry.legacy) {
      entry.legacy = false;
      changed = true;
    }
  }
  return changed;
}

export function getStoredPreferred(state) {
  if (state.lastToggled !== null) {
    return {tabId: state.lastToggled, force: true};
  }
  if (state.lastLocked !== null) {
    return {tabId: state.lastLocked, force: false};
  }
  return {tabId: null, force: false};
}

export function getResumeTab(state, options, exclude = null) {
  // Prefer the active tab
  if (
    state.activeTab !== null &&
    state.activeTab !== exclude &&
    hasResumableMedia(state, state.activeTab)
  ) {
    return state.activeTab;
  }

  const useBgOnly =
    state.backgroundaudio.size > 0 ||
    hasOwn(options, 'pauseoninactive') ||
    hasOwn(options, 'noauto');

  if (useBgOnly) {
    let chosen = null;
    for (const id of state.backgroundaudio) {
      if (
        id !== exclude &&
        hasResumableMedia(state, id) &&
        !state.tabs.get(id)?.legacy
      ) {
        chosen = id;
      }
    }
    return chosen;
  }

  let chosen = null;
  for (const [id, entry] of state.tabs) {
    if (entry.phase === 'audible' && id !== exclude && !entry.legacy) {
      chosen = id;
    }
  }
  return chosen;
}

export function getBroadcastTargets(state) {
  const targets = new Set();
  for (const [id, entry] of state.tabs) {
    if (entry.phase === 'audible' || entry.phase === 'pending') {
      targets.add(id);
    }
  }
  if (state.activeTab !== null && isTabMuted(state, state.activeTab)) {
    targets.add(state.activeTab);
  }
  return targets;
}

export function serializeEngineState(state) {
  const tabs = [];
  for (const [id, entry] of state.tabs) {
    tabs.push([id, Object.assign({}, entry)]);
  }
  return {
    tabs,
    otherTabs: [...state.otherTabs],
    audiblePiP: [...state.audiblePiP],
    mediaPlaying: state.mediaPlaying,
    lastPlaying: state.lastPlaying,
    lastToggled: state.lastToggled,
    lastLocked: state.lastLocked,
    heldByMic: state.heldByMic,
    heldByOther: state.heldByOther,
    playSeq: state.playSeq,
    locked: state.locked
  };
}

export function serializeUiState(state) {
  return {
    ignoredTabs: [...state.ignoredTabs],
    backgroundaudio: [...state.backgroundaudio],
    micTabs: [...state.micTabs],
    pipOpeners: [...state.pipOpeners],
    autoPauseWindow: state.autoPauseWindow,
    manualPaused: state.manualPaused
  };
}

export function hydrateSessionState(state, result) {
  if (!result || typeof result !== 'object') return;
  const {engine, ui, active} = result;
  if (typeof engine === 'object' && engine !== null) {
    if (Array.isArray(engine.tabs)) {
      state.tabs = new Map();
      for (const pair of engine.tabs) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'number') continue;
        const raw = pair[1];
        if (typeof raw !== 'object' || raw === null) continue;
        const phase =
          raw.phase === 'audible' ||
          raw.phase === 'pending' ||
          raw.phase === 'muted'
            ? raw.phase
            : null;
        if (phase === null) continue;
        state.tabs.set(pair[0], {
          phase,
          authorized: phase === 'pending' ? Boolean(raw.authorized) : false,
          pausedByUs: phase !== 'muted' ? Boolean(raw.pausedByUs) : false,
          selfMuted: phase === 'audible' ? Boolean(raw.selfMuted) : false,
          legacy: phase === 'audible' ? Boolean(raw.legacy) : false,
          seq: typeof raw.seq === 'number' ? raw.seq : 0,
          resumeOnUnmute: Boolean(raw.resumeOnUnmute)
        });
      }
    }
    if (Array.isArray(engine.otherTabs)) {
      state.otherTabs = new Set(engine.otherTabs);
    }
    if (Array.isArray(engine.audiblePiP)) {
      state.audiblePiP = new Set(engine.audiblePiP);
    }
    if (
      typeof engine.mediaPlaying === 'number' ||
      engine.mediaPlaying === null
    ) {
      state.mediaPlaying = engine.mediaPlaying;
    }
    if (typeof engine.lastPlaying === 'number' || engine.lastPlaying === null) {
      state.lastPlaying = engine.lastPlaying;
    }
    if (typeof engine.lastToggled === 'number' || engine.lastToggled === null) {
      state.lastToggled = engine.lastToggled;
    }
    if (typeof engine.lastLocked === 'number' || engine.lastLocked === null) {
      state.lastLocked = engine.lastLocked;
    }
    state.heldByMic = Boolean(engine.heldByMic);
    state.heldByOther = Boolean(engine.heldByOther);
    state.playSeq = typeof engine.playSeq === 'number' ? engine.playSeq : 0;
    state.locked = Boolean(engine.locked);
  }
  if (typeof ui === 'object' && ui !== null) {
    if (Array.isArray(ui.ignoredTabs)) {
      state.ignoredTabs = new Set(ui.ignoredTabs);
    }
    if (Array.isArray(ui.backgroundaudio)) {
      state.backgroundaudio = new Set(ui.backgroundaudio);
    }
    if (Array.isArray(ui.micTabs)) {
      state.micTabs = new Set(ui.micTabs);
    }
    if (Array.isArray(ui.pipOpeners)) {
      state.pipOpeners = new Map(ui.pipOpeners);
    }
    if (typeof ui.autoPauseWindow === 'number' || ui.autoPauseWindow === null) {
      state.autoPauseWindow = ui.autoPauseWindow;
    }
    state.manualPaused = Boolean(ui.manualPaused);
  }
  if (typeof active === 'object' && active !== null) {
    if (typeof active.activeTab === 'number' || active.activeTab === null) {
      state.activeTab = active.activeTab;
    }
    if (
      typeof active.activeWindowId === 'number' ||
      active.activeWindowId === null
    ) {
      state.activeWindowId = active.activeWindowId;
    }
  }
}
