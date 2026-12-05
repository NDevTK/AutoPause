// Security: Code here is exposed to the website (opt-in via webaudio option).
// Hand AudioContext instances wired to destination to the content script without changing the DOM.
(function () {
  'use strict';

  if (window.autoPauseWebAudioInjected) return;
  window.autoPauseWebAudioInjected = true;

  if (
    window === window.top &&
    !window.opener &&
    window.location?.protocol === 'about:'
  )
    return;

  const NativeAudioContext = window.AudioContext || window.webkitAudioContext;
  if (!NativeAudioContext || !window.AudioNode?.prototype?.connect) return;

  const NativeMediaElementSource = window.MediaElementAudioSourceNode;
  const contextGetter = Object.getOwnPropertyDescriptor(
    window.AudioNode.prototype,
    'context'
  )?.get;
  const destinationGetter = Object.getOwnPropertyDescriptor(
    (window.BaseAudioContext || NativeAudioContext).prototype,
    'destination'
  )?.get;
  const dispatchEvent = window.EventTarget.prototype.dispatchEvent;
  const NativeMouseEvent = window.MouseEvent;
  const connected = new WeakSet();

  const connect = window.AudioNode.prototype.connect;
  window.AudioNode.prototype.connect = function (dest) {
    const res = connect.apply(this, arguments);
    try {
      const ctx = contextGetter ? contextGetter.call(this) : this.context;
      const ctxDest =
        ctx && destinationGetter
          ? destinationGetter.call(ctx)
          : ctx?.destination;
      if (
        ctx instanceof NativeAudioContext &&
        dest === ctxDest &&
        !(
          NativeMediaElementSource && this instanceof NativeMediaElementSource
        ) &&
        !connected.has(ctx)
      ) {
        connected.add(ctx);
        dispatchEvent.call(
          window,
          new NativeMouseEvent('autopauseextension-webaudio', {
            relatedTarget: ctx
          })
        );
      }
    } catch {
      // Extension errors should not affect the API.
    }
    return res;
  };
})();
