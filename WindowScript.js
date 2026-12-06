// Security: Code here is exposed to the website.
// Hand media the content script can't see (detached or in a shadow root) to it without changing the DOM.
(function () {
  'use strict';

  // This is okay because the HTMLMediaElement prototype gets hooked.
  // Note to self: DO NOT CHANGE NAME
  if (window.autoPauseExtensionInjected) return;
  window.autoPauseExtensionInjected = true;

  if (
    window === window.top &&
    !window.opener &&
    window.location?.protocol === 'about:'
  )
    return;

  const NativeMediaElement = window.HTMLMediaElement;
  const play = NativeMediaElement.prototype.play;
  const pausedGetter = Object.getOwnPropertyDescriptor(
    NativeMediaElement.prototype,
    'paused'
  )?.get;
  const getRootNode = window.Node.prototype.getRootNode;
  const ownerDocGetter = Object.getOwnPropertyDescriptor(
    window.Node.prototype,
    'ownerDocument'
  )?.get;
  const dispatchEvent = window.EventTarget.prototype.dispatchEvent;
  const NativeMouseEvent = window.MouseEvent;

  const NativeElement = window.Element;
  const attachShadow = NativeElement?.prototype?.attachShadow;
  if (attachShadow) {
    NativeElement.prototype.attachShadow = function () {
      const shadowRoot = attachShadow.apply(this, arguments);
      try {
        // Pass the host element (never the ShadowRoot itself) so closed ShadowRoots cannot leak to page listeners.
        dispatchEvent.call(
          window,
          new NativeMouseEvent('autopauseextension-shadow', {
            relatedTarget: this
          })
        );
      } catch {
        // Extension errors should not affect the API.
      }
      return shadowRoot;
    };
  }

  NativeMediaElement.prototype.play = function () {
    try {
      pausedGetter?.call(this);
      // Detached or in a shadow root: play events won't reach the content script's document listener.
      if (
        pausedGetter &&
        ownerDocGetter &&
        getRootNode.call(this) !== ownerDocGetter.call(this)
      ) {
        // relatedTarget passes the element reference to the content script's isolated world.
        dispatchEvent.call(
          window,
          new NativeMouseEvent('autopauseextension-media', {
            relatedTarget: this
          })
        );
      }
    } catch {
      // Extension errors should not affect the API.
    }
    return play.apply(this, arguments);
  };
})();
