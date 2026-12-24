// The page side of the typed desktop IPC bridge. bootstrap.go embeds the built
// file and replaces __GOSX_METHOD_CAPABILITIES__ with a JSON snapshot.

interface MethodSnapshot { methods: string[]; revision: number }
interface EnvelopeError { code?: string; message?: string; detail?: unknown }
interface Envelope { op: string; method?: string; id?: string; payload?: unknown; error?: EnvelopeError }
interface PendingCall {
  resolve(payload: unknown): void;
  reject(reason: unknown): void;
  onFrame?: DesktopCallOptions["onFrame"] | null;
}
interface DesktopError extends Error { code?: string; detail?: unknown; envelope?: Envelope }
type EventHandler = (payload: unknown, envelope: Envelope) => void;

declare const __GOSX_METHOD_CAPABILITIES__: MethodSnapshot;

(function () {
  "use strict";

  var root = window;
  var capabilities = __GOSX_METHOD_CAPABILITIES__;
  var existing = root.gosxDesktop;
  if (existing && existing.__gosxDesktopBridge === true) {
    if (typeof existing.__setMethodCapabilities === "function") {
      existing.__setMethodCapabilities(capabilities);
    }
    return;
  }

  var methodRevision = -1;
  var registeredMethods = new Set<string>();
  function setMethodCapabilities(snapshot: MethodSnapshot | undefined) {
    if (!snapshot || !Array.isArray(snapshot.methods) || snapshot.revision < methodRevision) {
      return;
    }
    registeredMethods = new Set(snapshot.methods);
    methodRevision = snapshot.revision;
  }
  setMethodCapabilities(capabilities);

  function hasMethod(method: string) {
    return registeredMethods.has(method);
  }

  var pending = new Map<string, PendingCall>();
  var methodQueryGeneration = 0;
  var listeners = new Map<string, Set<EventHandler>>();
  var serviceCache = new Map<string, DesktopService>();
  var nextID = 1;

  function nextRequestID() {
    return "gosx-" + Date.now().toString(36) + "-" + (nextID++).toString(36);
  }

  function makeError(env: Envelope) {
    var src: EnvelopeError = env && env.error ? env.error : {};
    var err: DesktopError = new Error(src.message || "desktop bridge error");
    err.name = "GosxDesktopError";
    err.code = src.code || "bridge.error";
    if (src.detail) {
      err.detail = src.detail;
    }
    err.envelope = env;
    return err;
  }

  function postEnvelope(env: Envelope) {
    var raw = JSON.stringify(env);
    if (root.chrome && root.chrome.webview && typeof root.chrome.webview.postMessage === "function") {
      root.chrome.webview.postMessage(raw);
      return;
    }
    throw new Error("gosx desktop bridge transport is unavailable");
  }

  function send(op: string, method: string, payload?: unknown, id?: string) {
    if (typeof method !== "string" || method.length === 0) {
      throw new TypeError("gosxDesktop method must be a non-empty string");
    }
    var env: Envelope = { op: op, method: method };
    if (id) {
      env.id = id;
    }
    if (payload !== undefined) {
      env.payload = payload;
    }
    postEnvelope(env);
  }

  function call(method: string, payload?: unknown, options?: DesktopCallOptions): Promise<unknown> {
    var id = nextRequestID();
    var onFrame = options && typeof options.onFrame === "function" ? options.onFrame : null;
    return new Promise(function (resolve, reject) {
      pending.set(id, { resolve: resolve, reject: reject, onFrame: onFrame });
      try {
        send("req", method, payload, id);
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  }

  function sortedMethods() {
    return Array.from(registeredMethods).sort();
  }

  function refreshMethods(): Promise<string[]> {
    var id = nextRequestID();
    var queryGeneration = ++methodQueryGeneration;
    var capturedRevision = methodRevision;
    return new Promise(function (resolve, reject) {
      pending.set(id, {
        resolve: function (payload: { methods?: string[] } | undefined) {
          if (queryGeneration === methodQueryGeneration && methodRevision === capturedRevision && payload && Array.isArray(payload.methods)) {
            registeredMethods = new Set(payload.methods);
          }
          resolve(sortedMethods());
        },
        reject: reject
      });
      try {
        postEnvelope({ op: "list_methods", id: id });
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  }

  function emit(method: string, payload?: unknown) {
    send("evt", method, payload);
  }

  function on(method: string, handler: EventHandler) {
    if (typeof method !== "string" || method.length === 0) {
      throw new TypeError("gosxDesktop event method must be a non-empty string");
    }
    if (typeof handler !== "function") {
      throw new TypeError("gosxDesktop event handler must be a function");
    }
    var set = listeners.get(method)!;
    if (!set) {
      set = new Set();
      listeners.set(method, set);
    }
    set.add(handler);
    return function unsubscribe() {
      set.delete(handler);
      if (set.size === 0) {
        listeners.delete(method);
      }
    };
  }

  function dispatchEvent(env: Envelope) {
    if (env.method === "gosx.desktop.methods.changed") {
      setMethodCapabilities(env.payload as MethodSnapshot | undefined);
      return;
    }
    if (env.method === "gosx.dev.reload") {
      root.location.reload();
      return;
    }
    var set = listeners.get(env.method!);
    if (!set) {
      return;
    }
    Array.from(set).forEach(function (handler) {
      handler(env.payload, env);
    });
  }

  function handleEnvelope(env: Envelope | null) {
    if (!env || typeof env.op !== "string") {
      return;
    }
    if (env.op === "evt") {
      dispatchEvent(env);
      return;
    }

    var id = env.id;
    var request = id ? pending.get(id) : null;
    if (!request) {
      if (env.op === "err" && !id && pending.size === 1) {
        var only = pending.entries().next().value!;
        pending.delete(only[0]);
        only[1].reject(makeError(env));
      }
      return;
    }

    if (env.op === "res") {
      pending.delete(id!);
      request.resolve(env.payload);
      return;
    }
    if (env.op === "err") {
      pending.delete(id!);
      request.reject(makeError(env));
      return;
    }
    if (env.op === "frame") {
      if (request.onFrame) {
        try {
          request.onFrame(env.payload, env);
        } catch (err) {
          pending.delete(id!);
          request.reject(err);
        }
      }
      return;
    }
    if (env.op === "end") {
      pending.delete(id!);
      request.resolve(undefined);
    }
  }

  function receive(raw: string | Envelope | null) {
    var env = typeof raw === "string" ? JSON.parse(raw) : raw;
    handleEnvelope(env);
  }

  function onWebViewMessage(event: MessageEvent) {
    receive(event.data);
  }

  function asString(value: unknown) {
    return value == null ? "" : String(value);
  }

  function asSize(width: unknown, height: unknown) {
    return {
      width: Number(width) || 0,
      height: Number(height) || 0
    };
  }

  function serviceMethod(name: unknown, method: unknown) {
    name = asString(name);
    method = asString(method);
    if (!name) {
      throw new TypeError("gosxDesktop service name must be a non-empty string");
    }
    if (!method) {
      throw new TypeError("gosxDesktop service method must be a non-empty string");
    }
    return "gosx.desktop.service." + name + "." + method;
  }

  function callService(name: string, method: string, payload?: unknown, options?: DesktopCallOptions) {
    return call(serviceMethod(name, method), payload, options);
  }

  function makeServiceProxy(name: string): DesktopService {
    var target = Object.freeze({
      call: function (method: string, payload?: unknown, options?: DesktopCallOptions) {
        return callService(name, method, payload, options);
      }
    }) as DesktopService;
    if (typeof Proxy !== "function") {
      return target;
    }
    return new Proxy(target, {
      get: function (obj, prop) {
        if (prop in obj) {
          return obj[prop as "call"];
        }
        if (prop === "then" || typeof prop !== "string") {
          return undefined;
        }
        return function (payload?: unknown, options?: DesktopCallOptions) {
          return callService(name, prop, payload, options);
        };
      }
    });
  }

  function service(name: string) {
    name = asString(name);
    if (!name) {
      throw new TypeError("gosxDesktop service name must be a non-empty string");
    }
    var existing = serviceCache.get(name);
    if (existing) {
      return existing;
    }
    var proxy = makeServiceProxy(name);
    serviceCache.set(name, proxy);
    return proxy;
  }

  var appAPI = Object.freeze({
    info: function () {
      return call("gosx.desktop.app.info");
    },
    close: function () {
      return call("gosx.desktop.app.close");
    }
  });

  var windowAPI = Object.freeze({
    minimize: function () {
      return call("gosx.desktop.window.minimize");
    },
    maximize: function () {
      return call("gosx.desktop.window.maximize");
    },
    restore: function () {
      return call("gosx.desktop.window.restore");
    },
    focus: function () {
      return call("gosx.desktop.window.focus");
    },
    setTitle: function (title: unknown) {
      return call("gosx.desktop.window.setTitle", { title: asString(title) });
    },
    setFullscreen: function (enabled: unknown) {
      return call("gosx.desktop.window.setFullscreen", { enabled: !!enabled });
    },
    setMinSize: function (width: unknown, height: unknown) {
      return call("gosx.desktop.window.setMinSize", asSize(width, height));
    },
    setMaxSize: function (width: unknown, height: unknown) {
      return call("gosx.desktop.window.setMaxSize", asSize(width, height));
    }
  });

  var dialogAPI = Object.freeze({
    openFile: function (options?: object) {
      return call("gosx.desktop.dialog.openFile", options || {});
    },
    message: function (options?: object) {
      return call("gosx.desktop.dialog.message", options || {});
    },
    saveFile: function (options?: object) {
      return call("gosx.desktop.dialog.saveFile", options || {});
    }
  });

  var clipboardAPI = Object.freeze({
    readText: function () {
      return call("gosx.desktop.clipboard.readText");
    },
    writeText: function (text: unknown) {
      return call("gosx.desktop.clipboard.writeText", { text: asString(text) });
    }
  });

  var shellAPI = Object.freeze({
    openExternal: function (url: unknown) {
      return call("gosx.desktop.shell.openExternal", { url: asString(url) });
    }
  });

  var notificationAPI = Object.freeze({
    show: function (options?: object) {
      return call("gosx.desktop.notification.show", options || {});
    }
  });

  var servicesAPI = Object.freeze({
    available: function () {
      for (var method of registeredMethods) {
        if (method.indexOf("gosx.desktop.service.") === 0) {
          return true;
        }
      }
      return false;
    },
    list: function () {
      return call("gosx.desktop.services.list");
    },
    call: callService
  });

  var api = Object.freeze({
    __gosxDesktopBridge: true,
    __setMethodCapabilities: setMethodCapabilities,
    hasMethod: hasMethod,
    call: call,
    emit: emit,
    refreshMethods: refreshMethods,
    on: on,
    service: service,
    services: servicesAPI,
    app: appAPI,
    window: windowAPI,
    dialog: dialogAPI,
    clipboard: clipboardAPI,
    shell: shellAPI,
    notification: notificationAPI
  });

  Object.defineProperty(root, "gosxDesktop", {
    configurable: false,
    enumerable: true,
    value: api,
    writable: false
  });

  if (root.chrome && root.chrome.webview && typeof root.chrome.webview.addEventListener === "function") {
    root.chrome.webview.addEventListener("message", onWebViewMessage);
  }
}());
