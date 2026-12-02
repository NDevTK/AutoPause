// Security: Code here is exposed to the website (opt-in via webaudio option).
// Hand AudioContext instances wired to destination to the content script without changing the DOM.
(function () {
  'use strict';

  if (window.autoPauseWebAudioInjected) return;
  window.autoPauseWebAudioInjected = true;

  const NativeAudioContext = window.AudioContext || window.webkitAudioContext;
  if (!NativeAudioContext || !window.AudioNode?.prototype?.connect) return;

  const connected = new WeakSet();

  function notify(ctx) {
    try {
      if (!(ctx instanceof NativeAudioContext)) return;
      window.dispatchEvent(
        new MouseEvent('autopauseextension-webaudio', {relatedTarget: ctx})
      );
    } catch {
      // Extension errors should not affect the API.
    }
  }

  const Proto = NativeAudioContext.prototype;
  for (const method of ['resume', 'suspend', 'close']) {
    const orig = Proto[method];
    if (typeof orig === 'function') {
      Proto[method] = function () {
        const res = orig.apply(this, arguments);
        try {
          if (connected.has(this)) {
            Promise.resolve(res).then(
              () => notify(this),
              () => {}
            );
          }
        } catch {}
        return res;
      };
    }
  }

  const connect = window.AudioNode.prototype.connect;
  window.AudioNode.prototype.connect = function (dest) {
    const res = connect.apply(this, arguments);
    try {
      const ctx = this.context;
      if (
        ctx instanceof NativeAudioContext &&
        dest === ctx.destination &&
        !(
          window.MediaElementAudioSourceNode &&
          this instanceof window.MediaElementAudioSourceNode
        )
      ) {
        const first = !connected.has(ctx);
        connected.add(ctx);
        if (first) notify(ctx);
      }
    } catch {}
    return res;
  };
})();
