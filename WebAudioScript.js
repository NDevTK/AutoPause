// Security: Code here is exposed to the website (opt-in via webaudio option).
// Hand AudioContext instances wired to destination to the content script without changing the DOM.
(function () {
  'use strict';

  if (window.autoPauseWebAudioInjected) return;
  window.autoPauseWebAudioInjected = true;

  const NativeAudioContext = window.AudioContext || window.webkitAudioContext;
  if (!NativeAudioContext || !window.AudioNode?.prototype?.connect) return;

  const connected = new WeakSet();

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
        ) &&
        !connected.has(ctx)
      ) {
        connected.add(ctx);
        window.dispatchEvent(
          new MouseEvent('autopauseextension-webaudio', {relatedTarget: ctx})
        );
      }
    } catch {
      // Extension errors should not affect the API.
    }
    return res;
  };
})();
