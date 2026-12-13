// @ts-check
// GoSX browser host: realtime hub transport.
// 30c — realtime hub transport.
//
// Chunks: bootstrap.js, bootstrap-feature-hubs.js.
// Holds the framework part of a hub: URL building, binding application,
// anonymous client identity, socket setup, message routing and reconnect.
// 30f closes what this file opens.
//
// The fighting-game input controllers moved to 30c1 and the procedural synth
// moved to 30c2. Keep this file free of one application's vocabulary. The
// bootstrap-size test asserts that.
// 30c — realtime hub connections: socket setup, reconnect policy, signal
// binding, and inbound message routing.
//
// Chunks: bootstrap.js, bootstrap-feature-hubs.js.
// 30f closes what this file opens.
  // --------------------------------------------------------------------------
  // Hub connections
  // --------------------------------------------------------------------------

  const hubConnections = (window.__gosx as any).hubConnections || ((window.__gosx as any).hubConnections = new Map());

  // A local input entry has no path: the fight controller runs without a
  // socket and publishes its samples to a shared signal (input.sink).
  function localInputEntry(entry: any) {
    return Boolean(entry && entry.id && !entry.path && entry.input && String(entry.input.sink || "").trim().toLowerCase() === "signal");
  }

  function hubIdentity(entry: any) {
    if (localInputEntry(entry)) return JSON.stringify(["local", String(entry.id)]);
    return JSON.stringify([String(entry.name || ""), hubURL(entry.path)]);
  }

  function hubSocketLive(record: any) {
    if (record && record.local) return !record.disposed;
    return record && !record.disposed && !record.closed && record.socket && record.socket.readyState !== 2 && record.socket.readyState !== 3;
  }

  function refreshHubBindings(record: any) {
    releaseHubBindings(record);
    const entries = Array.from(record.entries.values());
    // Each manifest entry owns one reference and its set of page bindings.
    // Several entries for the same transport share a socket until all leave.
    record.refCount = entries.length;
    record.entry = Object.assign({}, entries[0], {
      bindings: entries.flatMap(function(entry: any) { return entry.bindings || []; }),
    });
    record.suspended = false;
    record.inputController = createHubInputController(record);
    if (record.socket && (record.socket.readyState === 1 || record.socket.readyState == null)) {
      bindHubOutputs(record);
      startHubRoundTrip(record);
      emitHubConnection(record, "open");
    }
  }

  function hubURL(path: any) {
    if (!path) return "";
    if (isAbsoluteHubURL(path)) {
      return path;
    }
    return hubOrigin() + normalizeHubPath(path);
  }

  function isAbsoluteHubURL(path: any) {
    return path.startsWith("ws://") || path.startsWith("wss://");
  }

  function hubOrigin() {
    return hubScheme() + hubHost();
  }

  function hubScheme() {
    return window.location && window.location.protocol === "https:" ? "wss://" : "ws://";
  }

  function hubHost() {
    return window.location && window.location.host ? window.location.host : "";
  }

  function normalizeHubPath(path: any) {
    return path.startsWith("/") ? path : "/" + path;
  }

  function applyHubBindings(record: any, message: any) {
    const entry = record.entry;
    if (!entry.bindings || entry.bindings.length === 0) return;

    for (let i = 0; i < entry.bindings.length; i++) {
      applyHubBinding(record, entry.bindings[i], message);
    }
  }

  function hubMonotonicNow() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function sendHubRoundTrip(record: any) {
    const config = record.roundTripConfig;
    if (!config || !record.socket || record.socket.readyState !== 1) return;
    record.roundTripSequence++;
    record.roundTripSentAt = hubMonotonicNow();
    record.socket.send(JSON.stringify({ event: config.pingEvent, data: { sequence: record.roundTripSequence } }));
  }

  function startHubRoundTrip(record: any) {
    stopHubRoundTrip(record);
    const config = record.entry && record.entry.roundTrip;
    if (!config || !config.signal) return;
    record.roundTripConfig = config;
    record.roundTripSequence = 0;
    sendHubRoundTrip(record);
    record.roundTripTimer = setInterval(function() { sendHubRoundTrip(record); }, config.intervalMs);
  }

  function stopHubRoundTrip(record: any) {
    if (!record) return;
    if (record.roundTripTimer != null) {
      clearInterval(record.roundTripTimer);
      record.roundTripTimer = null;
    }
    record.roundTripSentAt = 0;
  }

  function observeHubRoundTrip(record: any, message: any) {
    const config = record && record.roundTripConfig;
    if (!config || !message || message.event !== config.pongEvent || !record.roundTripSentAt) return false;
    const sequence = Number(message.data && message.data.sequence);
    if (!Number.isSafeInteger(sequence) || sequence !== record.roundTripSequence) return false;
    const elapsed = Math.max(0, hubMonotonicNow() - record.roundTripSentAt);
    record.roundTripSentAt = 0;
    try {
      setSharedSignalJSON(config.signal, JSON.stringify(Math.round(elapsed * 100) / 100));
    } catch (_e: any) {}
    return true;
  }

  function applyHubBinding(record: any, binding: any, message: any) {
    const entry = record.entry;
    if (binding && binding.direction === "out") return;
    // Welcome frames are transport metadata unless a binding names the
    // welcome event explicitly.
    if (!binding || binding.event !== message.event) return;
    if (binding.signal) {
      try {
        const result = setSharedSignalJSON(binding.signal, JSON.stringify(message.data));
        if (typeof result === "string" && result !== "") {
          console.error(`[gosx] hub binding error (${entry.id}/${binding.signal}):`, result);
        }
      } catch (e: any) {
        console.error(`[gosx] hub binding error (${entry.id}/${binding.signal}):`, e);
      }
    }
    if (binding.sceneCommands) {
      dispatchHubSceneCommands(record, binding, message.data);
    }
    if (binding.refresh) scheduleHubRefresh(record, binding);
  }

  function dispatchHubSceneCommands(record: any, binding: any, data: any) {
    const mountID = String(binding && binding.sceneMountId || "").trim();
    if (!mountID || !data || typeof data !== "object") return;
    const revision = Number(data.revision);
    if (!Number.isSafeInteger(revision) || revision <= 0 || !Array.isArray(data.commands)) return;
    record.lastSceneCommandRevision = record.lastSceneCommandRevision || new Map();
    const lastRevision = record.lastSceneCommandRevision.get(mountID) || 0;
    if (revision <= lastRevision) return;
    record.lastSceneCommandRevision.set(mountID, revision);
    const mount = document.getElementById(mountID);
    const detail = { revision: revision, commands: data.commands };
    if (mount && mount.getAttribute("data-gosx-scene3d-command-ready") === "true") {
      emitHubSceneCommands(mount, detail);
      return;
    }

    // Hub sockets can open before the Scene3D renderer has finished loading.
    // Keep only the newest revision per mount, then apply it as soon as the
    // renderer sets its command-ready attribute. A snapshot is a full diff
    // from the initial scene, so older queued batches are unnecessary.
    record.pendingSceneCommands = record.pendingSceneCommands || new Map();
    record.pendingSceneCommands.set(mountID, detail);
    watchHubSceneCommandMount(record, mountID);
  }

  function watchHubSceneCommandMount(record: any, mountID: any) {
    if (typeof MutationObserver !== "function" || !document.documentElement) return;
    record.sceneCommandObservers = record.sceneCommandObservers || new Map();
    if (record.sceneCommandObservers.has(mountID)) return;
    const observer = new MutationObserver(function() {
      const mount = document.getElementById(mountID);
      if (!mount || mount.getAttribute("data-gosx-scene3d-command-ready") !== "true") return;
      observer.disconnect();
      record.sceneCommandObservers.delete(mountID);
      const detail = record.pendingSceneCommands && record.pendingSceneCommands.get(mountID);
      if (record.pendingSceneCommands) record.pendingSceneCommands.delete(mountID);
      if (detail) emitHubSceneCommands(mount, detail);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-gosx-scene3d-command-ready"],
      childList: true,
      subtree: true,
    });
    record.sceneCommandObservers.set(mountID, observer);
  }

  function emitHubSceneCommands(mount: any, detail: any) {
    if (!mount || typeof mount.dispatchEvent !== "function") return;
    const event = typeof CustomEvent === "function"
      ? new CustomEvent("gosx:scene3d:commands", { detail: detail })
      : { type: "gosx:scene3d:commands", detail: detail };
    mount.dispatchEvent(event);
  }

  function hubNavigationFetchEpoch(navigation: any) {
    if (!navigation || typeof navigation.getFetchEpoch !== "function") return null;
    try {
      const snapshot = navigation.getFetchEpoch();
      if (!snapshot || typeof snapshot !== "object") return null;
      const started = Number(snapshot.started);
      const applied = Number(snapshot.applied);
      return Number.isFinite(started) && Number.isFinite(applied)
        ? { started: started, applied: applied }
        : null;
    } catch (_: any) {
      return null;
    }
  }

  function scheduleHubRefresh(record: any, binding: any) {
    const gosxWindow = window as any;
    const pending = record.refreshTimer != null;
    if (pending) clearTimeout(record.refreshTimer);
    const preserveScroll = binding.refreshPreserveScroll !== false;
    record.refreshPreserveScroll = pending
      ? record.refreshPreserveScroll !== false && preserveScroll
      : preserveScroll;
    record.refreshEvent = binding.event;
    const navigation = gosxWindow.__gosx.navigation || gosxWindow.__gosx_page_nav;
    const fetchEpoch = hubNavigationFetchEpoch(navigation);
    record.refreshFetchEpoch = fetchEpoch ? fetchEpoch.started : null;
    const delay = Math.max(0, Math.floor(Number(binding.refreshDebounceMs || 0)));
    const run = function() {
      record.refreshTimer = null;
      if ((gosxWindow.__gosx.hubs as any).get(record.entry.id) !== record) return;
      const liveNavigation = gosxWindow.__gosx.navigation || gosxWindow.__gosx_page_nav;
      if (!liveNavigation || typeof liveNavigation.revalidate !== "function") return;
      let navigationPending = false;
      try {
        const state = typeof liveNavigation.getState === "function" ? liveNavigation.getState() : null;
        navigationPending = !!state && state.phase === "pending";
      } catch (_: any) {}
      if (navigationPending) {
        record.refreshTimer = setTimeout(run, 32);
        return;
      }
      const refreshPreserveScroll = record.refreshPreserveScroll !== false;
      const refreshEvent = record.refreshEvent;
      const refreshFetchEpoch = record.refreshFetchEpoch;
      record.refreshPreserveScroll = null;
      record.refreshEvent = null;
      record.refreshFetchEpoch = null;
      const liveFetchEpoch = hubNavigationFetchEpoch(liveNavigation);
      if (refreshFetchEpoch != null && liveFetchEpoch && liveFetchEpoch.applied > refreshFetchEpoch) return;
      Promise.resolve().then(function() {
        return liveNavigation.revalidate({ preserveScroll: refreshPreserveScroll });
      }).catch(function(error: any) {
        console.error(`[gosx] hub refresh error (${record.entry.id}/${refreshEvent}):`, error);
      });
    };
    record.refreshTimer = setTimeout(run, delay);
  }

  function initializeClientIdentity(config: any) {
    const gosxWindow = window as any;
    const cfg = normalizeClientIdentityConfig(config);
    if (!cfg) return null;
    const current = gosxWindow.__gosx.identity;
    if (current && current.configKey === cfg.configKey) {
      return current;
    }
    const clientId = ensureClientIdentity(cfg);
    const identity = {
      clientId: clientId,
      headerName: cfg.headerName,
      cookieName: cfg.cookieName,
      configKey: cfg.configKey,
      applyHeaders: function(headers: any) {
        const next = Object.assign({}, headers || {});
        if (cfg.headerName) (next as any)[cfg.headerName] = clientId;
        return next;
      },
    };
    gosxWindow.__gosx.identity = identity;
    if (cfg.globalName && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cfg.globalName)) {
      gosxWindow[cfg.globalName] = identity;
    }
    return identity;
  }

  function normalizeClientIdentityConfig(raw: any) {
    if (!raw || typeof raw !== "object") return null;
    const cookieName = String(raw.cookieName || "gosx_client_id").trim();
    const storageKey = String(raw.storageKey || cookieName).trim();
    const headerName = String(raw.headerName || "X-GoSX-Client-ID").trim();
    if (!cookieName || !storageKey) return null;
    const legacy = Array.isArray(raw.legacyCookieNames)
      ? raw.legacyCookieNames.map(function(value: any) { return String(value || "").trim(); }).filter(Boolean)
      : [];
    const maxAge = Math.max(60, Math.floor(hubInputNumber(raw.maxAgeSeconds, 31536000)));
    return {
      cookieName: cookieName,
      legacyCookieNames: legacy,
      storageKey: storageKey,
      headerName: headerName,
      globalName: String(raw.globalName || "").trim(),
      prefix: String(raw.prefix || "gosx-"),
      maxAgeSeconds: maxAge,
      sameSite: String(raw.sameSite || "Lax").trim() || "Lax",
      configKey: [cookieName, storageKey, headerName].join("|"),
    };
  }

  function ensureClientIdentity(config: any) {
    const id = normalizeClientIdentity(readIdentityCookie(config))
      || normalizeClientIdentity(readIdentityStorage(config.storageKey))
      || randomClientIdentity(config.prefix);
    writeIdentityStorage(config.storageKey, id);
    writeIdentityCookie(config, id);
    return id;
  }

  function normalizeClientIdentity(value: any) {
    const id = String(value || "").trim();
    return /^[A-Za-z0-9_-]{6,96}$/.test(id) ? id : "";
  }

  function readIdentityCookie(config: any) {
    const cookieText = String(document && document.cookie || "");
    if (!cookieText) return "";
    const names = [config.cookieName].concat(config.legacyCookieNames || []);
    const parts = cookieText.split(";");
    for (const name of names) {
      const prefix = name + "=";
      for (const part of parts) {
        const item = String(part || "").trim();
        if (item.indexOf(prefix) !== 0) continue;
        try {
          return decodeURIComponent(item.slice(prefix.length));
        } catch (_e: any) {
          return "";
        }
      }
    }
    return "";
  }

  function writeIdentityCookie(config: any, id: any) {
    if (!document) return;
    try {
      document.cookie = config.cookieName + "=" + encodeURIComponent(id)
        + "; Path=/; Max-Age=" + config.maxAgeSeconds
        + "; SameSite=" + config.sameSite;
    } catch (_e: any) {}
  }

  function readIdentityStorage(key: any) {
    try {
      return window.localStorage ? window.localStorage.getItem(key) || "" : "";
    } catch (_e: any) {
      return "";
    }
  }

  function writeIdentityStorage(key: any, id: any) {
    try {
      if (window.localStorage) window.localStorage.setItem(key, id);
    } catch (_e: any) {}
  }

  function randomClientIdentity(prefix: any) {
    const safePrefix = String(prefix || "gosx-");
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return safePrefix + window.crypto.randomUUID().replace(/-/g, "");
    }
    const bytes = new Uint8Array(16);
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return safePrefix + Array.prototype.map.call(bytes, function(byte: any) {
      return byte.toString(16).padStart(2, "0");
    }).join("");
  }

  function gosxClientIdentity() {
    const gosxWindow = window as any;
    return gosxWindow.__gosx && gosxWindow.__gosx.identity ? gosxWindow.__gosx.identity : null;
  }

  function gosxClientID() {
    const gosxWindow = window as any;
    const identity = gosxClientIdentity();
    if (identity && identity.clientId) return String(identity.clientId);
    const feral = gosxWindow.__feralIdentity;
    return feral && feral.clientId ? String(feral.clientId) : "";
  }

  function gosxIdentityHeaders(headers: any) {
    const gosxWindow = window as any;
    const identity = gosxClientIdentity();
    if (identity && typeof identity.applyHeaders === "function") {
      return identity.applyHeaders(headers);
    }
    const feral = gosxWindow.__feralIdentity;
    if (feral && typeof feral.applyHeaders === "function") {
      return feral.applyHeaders(headers);
    }
    return Object.assign({}, headers || {});
  }
  function hubInputNumber(value: any, fallback: any) {
    const next = Number(value);
    return Number.isFinite(next) ? next : fallback;
  }

  function gamepadPressed(pad: any, index: any) {
    const button = pad && pad.buttons && pad.buttons[index];
    return Boolean(button && (button.pressed || hubInputNumber(button.value, 0) > 0.55));
  }

  function hubInputCapturesKey(event: any) {
    const code = String(event && event.code || "");
    const key = String(event && event.key || "").toLowerCase();
    return code === "KeyW" || code === "KeyA" || code === "KeyS" || code === "KeyD"
      || code === "KeyU" || code === "KeyI" || code === "KeyJ" || code === "KeyK" || code === "KeyL"
      || code === "ArrowUp" || code === "ArrowDown" || code === "ArrowLeft" || code === "ArrowRight"
      || code === "Space"
      || key === "w" || key === "a" || key === "s" || key === "d"
      || key === "u" || key === "i" || key === "j" || key === "k" || key === "l"
      || key === " ";
  }

  // connectHub's optional attempt parameter is the reconnect attempt
  // number this connection is retrying (0 for a fresh, first-ever
  // connection): scheduleHubReconnect below passes its own
  // current.reconnectAttempt through so the NEW record it creates keeps
  // counting up the same exponential-backoff sequence instead of
  // resetting to attempt 0 on every retry, which would otherwise pin
  // every reconnect delay back to reconnectDelayMs(0) forever.
  function connectHub(entry: any, attempt?: any) {
    const gosxWindow = window as any;
    if (!canConnectHub(entry)) return;
    const identity = hubIdentity(entry);
    const previous = (gosxWindow.__gosx.hubs as any).get(entry.id);
    if (previous && previous.identity !== identity) {
      (gosxHost.hubs as any).disconnect(entry.id);
    }
    let record: any = hubConnections.get(identity);
    if (!hubSocketLive(record)) {
      const entries = (record ? Array.from(record.entries.values()) : []) as any[];
      if (record) closeHubConnection(record);
      record = createHubRecord(entry, attempt);
      for (const current of entries) {
        record.entries.set(current.id, current);
        (gosxWindow.__gosx.hubs as any).set(current.id, record);
      }
      hubConnections.set(identity, record);
      attachHubSocketHandlers(record);
    }
    record.entries.set(entry.id, entry);
    (gosxWindow.__gosx.hubs as any).set(entry.id, record);
    refreshHubBindings(record);
    return record;
  }

  function canConnectHub(entry: any) {
    return Boolean(entry && entry.id && ((entry.path && typeof WebSocket === "function") || localInputEntry(entry)));
  }

  function createHubRecord(entry: any, attempt?: any) {
    const local = localInputEntry(entry);
    return {
      entry: entry,
      identity: hubIdentity(entry),
      entries: new Map(),
      refCount: 0,
      local: local,
      socket: local ? null : new WebSocket(hubURL(entry.path)),
      reconnectTimer: null,
      reconnectAttempt: attempt || 0,
    };
  }

  function bindHubOutputs(record: any) {
    record.outputUnsubscribers = record.outputUnsubscribers || [];
    if (record.outputUnsubscribers.length > 0) return;
    const bindings = record.entry && record.entry.bindings;
    if (!bindings || !bindings.length) return;
    for (let bi = 0; bi < bindings.length; bi++) {
      const b = bindings[bi];
      if (!b || b.direction !== "out" || !b.event || (!b.signal && !b.sceneInput)) continue;
      (function(binding: any) {
        let lastSentAt = 0;
        let debounceTimer: any = null;
        const sendValue = function(value: any) {
          const socket = record.socket;
          if (!record.disposed && !record.suspended && socket && (socket.readyState === 1 || socket.readyState == null)) {
            socket.send(JSON.stringify({ event: binding.event, data: value || {} }));
          }
        };
        record.outputUnsubscribers.push(function() {
          if (debounceTimer != null) clearTimeout(debounceTimer);
          debounceTimer = null;
        });
        const fn = function(value: any) {
          if (binding.throttleMs > 0) {
            const now = Date.now();
            if (now - lastSentAt >= binding.throttleMs) {
              lastSentAt = now;
              sendValue(value);
            }
          } else if (binding.debounceMs > 0) {
            if (debounceTimer != null) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(function() {
              debounceTimer = null;
              sendValue(value);
            }, binding.debounceMs);
          } else {
            sendValue(value);
          }
        };
        if (binding.signal) {
          const unsub = gosxSubscribeSharedSignal(binding.signal, fn, { immediate: false });
          record.outputUnsubscribers.push(unsub);
        }
        if (binding.sceneInput) {
          const mountID = String(binding.sceneMountId || "").trim();
          if (!mountID || typeof document.addEventListener !== "function") return;
          const onSceneInput = function(event: any) {
            const mount = document.getElementById(mountID);
            if (!mount || event.target !== mount) return;
            const detail = event && event.detail && typeof event.detail === "object" ? event.detail : null;
            if (!detail) return;
            if (binding.sceneInput !== "all" && detail.kind !== binding.sceneInput) return;
            const payload = Object.assign({}, detail);
            if (binding.sceneInputKind) payload.kind = binding.sceneInputKind;
            fn(payload);
          };
          document.addEventListener("gosx:scene3d:input", onSceneInput);
          record.outputUnsubscribers.push(function() {
            document.removeEventListener("gosx:scene3d:input", onSceneInput);
          });
        }
      })(b);
    }
  }

  function attachHubSocketHandlers(record: any) {
    const socket = record.socket;
    if (!socket) return;
    try {
      socket.binaryType = "arraybuffer";
    } catch (_e: any) {
      // Some test doubles and embedded runtimes expose binaryType as read-only.
    }
    socket.onopen = function() {
      if (record.disposed) return;
      // A successful open proves the connection is healthy again, so the
      // exponential backoff resets: the NEXT unexpected close starts back
      // at reconnectDelayMs(0), not wherever this connection's own retry
      // count left off.
      record.reconnectAttempt = 0;
      if (record.suspended) return;
      if (record.inputController && typeof record.inputController.flush === "function") {
        record.inputController.flush();
      }
      bindHubOutputs(record);
      startHubRoundTrip(record);
    };
    socket.onmessage = function(evt: any) {
      if (record.disposed || record.suspended) return;
      if (dispatchHubBinary(record, evt.data)) return;
      const decoded = decodeHubMessage(record.entry, evt.data);
      if (decoded && typeof decoded.then === "function") {
        decoded.then(function(message: any) {
          dispatchHubMessage(record, message);
        });
        return;
      }
      dispatchHubMessage(record, decoded);
    };

    socket.onclose = function() {
      if (record.disposed) return;
      record.closed = true;
      stopHubRoundTrip(record);
      scheduleHubReconnect(record);
      emitHubConnection(record, "reconnecting");
    };

    socket.onerror = function(e: any) {
      if (!record.disposed) console.error(`[gosx] hub connection error for ${record.entry.id}:`, e);
    };
  }

  function dispatchHubMessage(record: any, message: any) {
    if (!message || record.disposed || record.suspended) return;
    const entry = record.entry;
    observeHubRoundTrip(record, message);
    applyHubBindings(record, message);
    if (record.inputController && typeof record.inputController.onMessage === "function") {
      try {
        record.inputController.onMessage(message);
      } catch (e: any) {
        console.error(`[gosx] hub input message error for ${entry.id}:`, e);
      }
    }
    for (const current of record.entries.values()) emitHubEvent(current, message);
  }

  // A GSXR v2 binary frame goes to the Go runtime (islands re-render), then to
  // the JS codec for GPU sinks, and for DOM subscribers if Go did not take it.
  function dispatchHubBinary(record: any, raw: any) {
    const gosxWindow = window as any;
    if (!(raw instanceof ArrayBuffer) && !ArrayBuffer.isView(raw)) return false;
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (bytes.length < 8 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "GSXR") return true;
    const gsxr = gosxWindow.__gosx.gsxr;
    let skipTargets = 0;
    try {
      const error = gosxWindow.__gosx_apply_gsxr_frame && gosxWindow.__gosx_apply_gsxr_frame(bytes);
      if (error) console.error("[gosx] hub binary frame error:", error);
      else if (gosxWindow.__gosx_apply_gsxr_frame && gsxr) skipTargets = gsxr.TARGET_DOM;
    } catch (e: any) {
      console.error("[gosx] hub binary frame error:", e);
    }
    if (gsxr) gsxr.applyBytes(bytes, { skipTargets: skipTargets });
    return true;
  }

  function decodeHubMessage(entry: any, raw: any) {
    if (typeof raw === "string") {
      return parseHubMessage(entry, raw, false);
    }
    if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
      return null;
    }
    if (raw && typeof raw.text === "function") {
      return raw.text().then(function(text: any) {
        return parseHubMessage(entry, text, true);
      }, function() {
        return null;
      });
    }
    return null;
  }

  function parseHubMessage(entry: any, raw: any, quietNonJSON: any) {
    const text = String(raw == null ? "" : raw);
    const trimmed = text.trim();
    if (quietNonJSON && trimmed && trimmed[0] !== "{" && trimmed[0] !== "[") {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch (e: any) {
      console.error(`[gosx] failed to decode hub message for ${entry.id}:`, e);
      return null;
    }
  }

  function emitHubEvent(entry: any, message: any) {
    if (typeof document.dispatchEvent !== "function" || typeof CustomEvent !== "function") {
      return;
    }
    document.dispatchEvent(new CustomEvent("gosx:hub:event", {
      detail: {
        hubID: entry.id,
        hubName: entry.name,
        event: message.event,
        data: message.data,
      },
    }));
  }

  // Page views observe lifecycle without polling the socket. These local
  // notifications never enter the wire protocol or shared-signal bindings.
  function emitHubConnection(record: any, state: any) {
    for (const entry of record.entries.values()) {
      emitHubEvent(entry, { event: "__connection", data: { state: state } });
    }
  }

  // reconnectDelayMs computes a hub's next reconnect delay: exponential
  // backoff from a 500ms base, doubling per attempt (0-indexed: attempt 0
  // is the first retry after the original connection), capped at 15s, plus
  // up to 25 percent random jitter on top of whichever of those two is
  // smaller — the jitter spreads out a thundering-herd reconnect storm
  // (every hub client on a restarted server retrying at the exact same
  // moment) without ever pushing a delay past the 15s cap itself. random
  // is an injection point for a deterministic test; production callers
  // omit it and get Math.random().
  function reconnectDelayMs(attempt: any, random?: any) {
    var base = Math.min(15000, 500 * Math.pow(2, Math.max(0, attempt)));
    var jitter = typeof random === "number" ? random : Math.random();
    return Math.round(Math.min(15000, base + base * 0.25 * jitter));
  }

  function scheduleHubReconnect(record: any) {
    const current = hubConnections.get(record.identity) as any;
    // current.reconnectTimer != null means a reconnect is already
    // scheduled for this hub id — a second close of the same (already
    // closing) socket, or a close racing an in-flight reconnect, must
    // never schedule a second, overlapping retry on top of the first.
    if (record.disposed || current !== record || current.reconnectTimer != null) return;
    current.reconnectAttempt = (current.reconnectAttempt || 0) + 1;
    current.reconnectDelay = reconnectDelayMs(current.reconnectAttempt - 1);
    current.reconnectTimer = setTimeout(function() {
      if (current.disposed || hubConnections.get(current.identity) !== current) return;
      current.reconnectTimer = null;
      connectHub(current.entries.values().next().value, current.reconnectAttempt);
    }, current.reconnectDelay);
  }

  async function connectAllHubs(manifest: any) {
    const gosxWindow = window as any;
    initializeClientIdentity(manifest && manifest.clientIdentity);
    const groups: any = new Map();
    for (const entry of manifest && manifest.hubs || []) {
      if (!canConnectHub(entry)) continue;
      const identity = hubIdentity(entry);
      if (!groups.has(identity)) groups.set(identity, new Map());
      groups.get(identity).set(entry.id, entry);
    }
    for (const record of Array.from(hubConnections.values()) as any[]) {
      if (!groups.has(record.identity) || !hubSocketLive(record)) closeHubConnection(record);
    }
    (gosxWindow.__gosx.hubs as any).clear();
    for (const [identity, entries] of groups) {
      let record: any = hubConnections.get(identity);
      if (!record) {
        record = createHubRecord(entries.values().next().value);
        hubConnections.set(identity, record);
        attachHubSocketHandlers(record);
      }
      record.entries = entries;
      for (const id of entries.keys()) (gosxWindow.__gosx.hubs as any).set(id, record);
      refreshHubBindings(record);
    }
  }

  // revalidateHubConnections repairs sockets the page lost while it was not
  // running. A page restored from the back-forward cache resumes with every
  // WebSocket already torn down — Chrome reports "WebSocket connection
  // failed: Page entered Back-Forward Cache" on freeze. The socket's close
  // event is the ONLY thing that schedules a reconnect (see
  // scheduleHubReconnect), and a frozen page is not guaranteed to deliver
  // it, which leaves every hub permanently dead: live regions and hub-bound
  // signals stop updating until the reader reloads by hand. Check the actual
  // socket state on pageshow instead of trusting the event to arrive.
  //
  // Deliberately not gated on event.persisted: the same repair is correct for
  // any resume that dropped a socket without dispatching close, and it is a
  // no-op when every socket is live (a first load has no hubs connected yet).
  function revalidateHubConnections() {
    const stale: any[] = [];
    hubConnections.forEach(function(record: any) {
      if (!record || !record.entry || record.local) return;
      const socket = record.socket;
      // WebSocket.CLOSING === 2, CLOSED === 3. A null readyState is a test
      // double that does not model the lifecycle; bindHubOutputs already
      // treats that as live, so leave it alone.
      const state = socket ? socket.readyState : 3;
      if (state === 2 || state === 3) {
        stale.push(record.entries.values().next().value);
      }
    });
    for (const entry of stale) {
      connectHub(entry);
    }
  }

  if (typeof window.addEventListener === "function") {
    window.addEventListener("pageshow", revalidateHubConnections);
  }

  (gosxHost as any).hubs = Object.assign((gosxHost.hubs as any) || {}, {
    connect: connectHub,
    connectAll: connectAllHubs,
    revalidate: revalidateHubConnections,
    reconnectDelayMs: reconnectDelayMs,
  });
