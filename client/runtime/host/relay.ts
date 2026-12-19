// gosx cross-frame relay — postMessage transport for $preview.* shared signals.
//
// Loaded only on pages that opt into preview-mode bootstrap (storefront
// rendered inside the editor iframe). Implements the JS side of the
// architecture defined in ADR 0009 (decisions/0009-iframe-transport-postmessage-relay.md)
// and plan section B of plans/2026-05-26-iframe-cross-frame-signal-transport.md.
//
// Wire contract:
//   - Outbound: WASM-side calls window.__gosx_relay_send(name, valueJSON)
//     which posts {type: "gosx:shared-signal", name, valueJSON, origin}
//     to every registered peer.
//   - Inbound: window message listener filters by type, validates origin and
//     prefix against the registered relay configs, then invokes
//     window.__gosx_relay_dispatch_inbound(name, valueJSON, origin) which the
//     WASM-side hooks to its Bridge.DispatchInboundSignal.
//
// Peer discovery:
//   - In the iframe (window.parent !== window): the only peer is parent.
//   - In the editor (parent of preview iframe): peers are auto-discovered
//     from window.frames after the iframe loads, OR registered explicitly
//     via window.__gosx.relay.registerPeer(target, origin).
//
// Origin validation: configs are pushed via window.__gosx.relay.configure([
//   {prefix, allowedOrigin}, ...]) by the wasm-side at startup. "*" allows
//   any origin (dev mode) and emits a console warning.

(function() {
  "use strict";

  type RelayConfig = { prefix: string; allowedOrigin: string };
  type RelayPeerTarget = { postMessage(message: unknown, targetOrigin: string): void };
  type RelayPeer = { target: RelayPeerTarget; origin: string | null };
  type RelayInbound = { name: string; valueJSON: string; origin: string };
  type RelayState = {
    configs: RelayConfig[];
    peers: RelayPeer[];
    configured: boolean;
    listening: boolean;
    preview?: boolean;
    inboundBuffer?: RelayInbound[];
    inboundLength?: number;
    isPreview?: () => boolean;
    configure?: (configs: unknown) => void;
    registerPeer?: (target: RelayPeerTarget, origin?: unknown) => void;
    send?: (name: string, valueJSON?: unknown) => void;
    flushInboundBuffer?: () => void;
  };
  type RelayHost = {
    compatibility: { install: (name: string, value: unknown) => void };
    relay?: {
      send: (name: string, valueJSON?: unknown) => void;
      isPreview: () => boolean;
      configure: (configs: unknown) => void;
      registerPeer: (target: RelayPeerTarget, origin?: unknown) => void;
      flushInbound: () => void;
    };
  };
  type RelayWindow = Window & {
    __gosx: { host: RelayHost; relay?: RelayState };
    __gosx_relay_dispatch_inbound?: (name: string, valueJSON: string, origin: string) => void;
  };
  const relayWindow = window as unknown as RelayWindow;
  const gosxHost = relayWindow.__gosx.host;
  const gosxHostCompatibility = gosxHost.compatibility;

  if (typeof window === "undefined") {
    return;
  }

  const MESSAGE_TYPE = "gosx:shared-signal";
  const MAX_PENDING_INBOUND = 256;
  const MAX_INBOUND_TOTAL_LENGTH = 4 * 1024 * 1024;
  const MAX_INBOUND_STRING_LENGTH = 64 * 1024;

  function ensureRelayState(): RelayState {
    // compatibility.ts creates the namespace even when relay loads before the
    // regular bootstrap in an embedded frame.
    if (!relayWindow.__gosx.relay) {
      relayWindow.__gosx.relay = {
        configs: [],
        peers: [],
        configured: false,
        listening: false,
      };
    }
    return relayWindow.__gosx.relay as RelayState;
  }

  // Keep preview context across soft navigation and reloads in the same tab.
  function isPreview(): boolean {
    const state = ensureRelayState();
    state.preview = state.preview || /[?&]gosx-preview=1(&|$)/.test(location.search) || window.parent !== window;
    try {
      state.preview = state.preview || sessionStorage.getItem("gosx-preview") === "1";
      if (state.preview) sessionStorage.setItem("gosx-preview", "1");
    } catch (_) {}
    return Boolean(state.preview);
  }

  // configure pushes the relay configurations from the WASM-side. Idempotent
  // per (prefix, allowedOrigin) pair. Emits a console warning for any
  // dev-mode "*" origin so production deployments can audit.
  function configure(configs: unknown): void {
    const state = ensureRelayState();
    if (!Array.isArray(configs)) {
      return;
    }
    for (const cfg of configs) {
      if (!cfg || typeof cfg.prefix !== "string" || cfg.prefix === "") {
        continue;
      }
      if (typeof cfg.allowedOrigin !== "string" || cfg.allowedOrigin === "") {
        continue;
      }
      const allowedOrigin = cfg.allowedOrigin;
      const existing = state.configs.find((c: RelayConfig) => c.prefix === cfg.prefix && c.allowedOrigin === allowedOrigin);
      if (existing) {
        continue;
      }
      state.configs.push({ prefix: cfg.prefix, allowedOrigin: allowedOrigin });
      if (allowedOrigin === "*") {
        // Loud warning so production deployments audit and replace.
        try {
          console.warn(
            "[gosx/relay] dev-mode wildcard origin in use for prefix",
            cfg.prefix + ".",
            "Pin allowedOrigin to your editor origin before shipping.",
          );
        } catch (_e) {
          // console may not exist in some hosts.
        }
      }
    }
    state.configured = true;
    autoRegisterPeers(state);
    ensureMessageListener(state);
  }

  function matchPrefix(state: RelayState, name: unknown): RelayConfig | null {
    if (typeof name !== "string" || name === "") {
      return null;
    }
    for (const cfg of state.configs) {
      if (name.indexOf(cfg.prefix) === 0) {
        return cfg;
      }
    }
    return null;
  }

  function originAllowed(cfg: RelayConfig | null, origin: string): boolean {
    if (!cfg) {
      return false;
    }
    if (cfg.allowedOrigin === "*") {
      return true;
    }
    return cfg.allowedOrigin === origin;
  }

  function registeredSource(state: RelayState, source: unknown, origin: string): boolean {
    if (!source) {
      return false;
    }
    for (const peer of state.peers) {
      if (peer.target === source && (!peer.origin || peer.origin === origin)) {
        return true;
      }
    }
    return false;
  }

  function autoRegisterPeers(state: RelayState): void {
    // Storefront-iframe-side: parent is the editor.
    try {
      if (window.parent && window.parent !== window) {
        registerPeerInternal(state, window.parent, null);
      }
    } catch (_e) {
      // Cross-origin parent access can throw — non-fatal; the explicit
      // registerPeer API handles this case.
    }
    // Editor-side: scan window.frames for child iframes. Their
    // contentWindow is accessed lazily on send (the iframe may not have
    // loaded yet at relay-configure time).
    try {
      const frames = window.frames;
      if (frames && typeof frames.length === "number") {
        for (let i = 0; i < frames.length; i++) {
          const frame = frames[i];
          if (frame && frame !== window) {
            registerPeerInternal(state, frame, null);
          }
        }
      }
    } catch (_e) {
      // Same caveat as above.
    }
  }

  function registerPeerInternal(state: RelayState, target: RelayPeerTarget | null | undefined, origin: string | null): void {
    if (!target) {
      return;
    }
    for (const peer of state.peers) {
      if (peer.target === target) {
        if (origin && !peer.origin) {
          peer.origin = origin;
        }
        return;
      }
    }
    state.peers.push({ target: target, origin: origin || null });
  }

  // registerPeer is the explicit API for callers that need precise control
  // (e.g. after iframe load events, multi-iframe editors).
  function registerPeer(target: RelayPeerTarget | null | undefined, origin?: unknown): void {
    const state = ensureRelayState();
    registerPeerInternal(state, target, typeof origin === "string" ? origin : null);
  }

  // send is invoked by the WASM-side when a relayed-prefix signal write
  // happens locally. Posts to every registered peer with the configured
  // allowed origin (or "*" in dev mode).
  function send(name: string, valueJSON?: unknown): void {
    const state = ensureRelayState();
    const cfg = matchPrefix(state, name);
    if (!cfg) {
      return; // not a relayed signal; nothing to do
    }
    const message = {
      type: MESSAGE_TYPE,
      name: name,
      valueJSON: typeof valueJSON === "string" ? valueJSON : "null",
      origin: (window.location && window.location.origin) || "",
    };
    for (const peer of state.peers) {
      try {
        if (cfg.allowedOrigin !== "*" && peer.origin && peer.origin !== cfg.allowedOrigin) {
          continue;
        }
        const targetOrigin = peer.origin || cfg.allowedOrigin;
        peer.target.postMessage(message, targetOrigin);
      } catch (err) {
        try {
          console.error("[gosx/relay] postMessage failed:", err);
        } catch (_e2) {
          // console-less hosts.
        }
      }
    }
  }

  function ensureMessageListener(state: RelayState): void {
    if (state.listening) {
      return;
    }
    if (typeof window.addEventListener !== "function") {
      return;
    }
    window.addEventListener("message", function(event: MessageEvent) {
      if (!event || !event.data || event.data.type !== MESSAGE_TYPE) {
        return;
      }
      const name = event.data.name;
      const valueJSON = event.data.valueJSON;
      const originatingOrigin = event.origin || "";
      const cfg = matchPrefix(state, name);
      if (!cfg) {
        // Unknown prefix — drop silently (could be a different gosx app).
        return;
      }
      if (!originAllowed(cfg, originatingOrigin)) {
        try {
          console.warn(
            "[gosx/relay] dropped message from disallowed origin",
            originatingOrigin,
            "for signal",
            name,
          );
        } catch (_e) {
          // console-less hosts.
        }
        return;
      }
      if (!registeredSource(state, event.source, originatingOrigin)) {
        try {
          console.warn("[gosx/relay] dropped message from unregistered frame source", originatingOrigin);
        } catch (_e) {
          // console-less hosts.
        }
        return;
      }
      const dispatch = relayWindow.__gosx_relay_dispatch_inbound;
      if (typeof dispatch !== "function") {
        // WASM-side not ready yet — buffer briefly via deferred queue.
        const buffer = state.inboundBuffer || (state.inboundBuffer = []);
        // Keep complete messages only. Truncation can change a name or corrupt JSON.
        if (buffer.length >= MAX_PENDING_INBOUND || typeof name !== "string" || typeof valueJSON !== "string") return;
        const length = name.length + valueJSON.length + originatingOrigin.length;
        const total = (state.inboundLength || 0) + length;
        if (length <= MAX_INBOUND_STRING_LENGTH && total <= MAX_INBOUND_TOTAL_LENGTH) {
          buffer.push({ name, valueJSON, origin: originatingOrigin });
          state.inboundLength = total;
        }
        return;
      }
      try {
        dispatch(name, valueJSON, originatingOrigin);
      } catch (err) {
        try {
          console.error("[gosx/relay] inbound dispatch failed:", err);
        } catch (_e) {
          // console-less hosts.
        }
      }
    });
    state.listening = true;
  }

  // flushInboundBuffer is called by the WASM-side after it registers
  // __gosx_relay_dispatch_inbound, to deliver any messages that arrived
  // before the WASM Bridge was ready.
  function flushInboundBuffer(): void {
    const state = ensureRelayState();
    if (!state.inboundBuffer || state.inboundBuffer.length === 0) {
      return;
    }
    const dispatch = relayWindow.__gosx_relay_dispatch_inbound;
    if (typeof dispatch !== "function") {
      return;
    }
    const pending = state.inboundBuffer;
    state.inboundBuffer = [];
    state.inboundLength = 0;
    for (const item of pending) {
      try {
        dispatch(item.name, item.valueJSON, item.origin);
      } catch (err) {
        try {
          console.error("[gosx/relay] buffered inbound dispatch failed:", err);
        } catch (_e) {
          // console-less hosts.
        }
      }
    }
  }

  const state = ensureRelayState();
  state.isPreview = isPreview;
  state.configure = configure;
  state.registerPeer = registerPeer;
  state.send = send;
  state.flushInboundBuffer = flushInboundBuffer;

  gosxHost.relay = Object.assign(gosxHost.relay || {}, {
    send,
    isPreview,
    configure,
    registerPeer,
    flushInbound: flushInboundBuffer,
  });

  // Expose stable globals for the WASM-side syscall/js bridge through the
  // facade-owned compatibility adapter.
  gosxHostCompatibility.install("__gosx_relay_send", send);
  gosxHostCompatibility.install("__gosx_relay_configure", configure);
  gosxHostCompatibility.install("__gosx_relay_register_peer", registerPeer);
  gosxHostCompatibility.install("__gosx_relay_flush_inbound", flushInboundBuffer);

  // Mark relay as enabled so the host bootstrap knows the JS side is live.
  gosxHostCompatibility.install("__gosx_relay_enabled", true);
})();
