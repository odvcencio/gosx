package bridge

import (
	"encoding/json"
	"strings"
)

const bootstrapScript = `(function () {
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
  var registeredMethods = new Set();
  function setMethodCapabilities(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.methods) || snapshot.revision < methodRevision) {
      return;
    }
    registeredMethods = new Set(snapshot.methods);
    methodRevision = snapshot.revision;
  }
  setMethodCapabilities(capabilities);

  function hasMethod(method) {
    return registeredMethods.has(method);
  }

  var pending = new Map();
  var methodQueryGeneration = 0;
  var listeners = new Map();
  var serviceCache = new Map();
  var nextID = 1;

  function nextRequestID() {
    return "gosx-" + Date.now().toString(36) + "-" + (nextID++).toString(36);
  }

  function makeError(env) {
    var src = env && env.error ? env.error : {};
    var err = new Error(src.message || "desktop bridge error");
    err.name = "GosxDesktopError";
    err.code = src.code || "bridge.error";
    if (src.detail) {
      err.detail = src.detail;
    }
    err.envelope = env;
    return err;
  }

  function postEnvelope(env) {
    var raw = JSON.stringify(env);
    if (root.chrome && root.chrome.webview && typeof root.chrome.webview.postMessage === "function") {
      root.chrome.webview.postMessage(raw);
      return;
    }
    throw new Error("gosx desktop bridge transport is unavailable");
  }

  function send(op, method, payload, id) {
    if (typeof method !== "string" || method.length === 0) {
      throw new TypeError("gosxDesktop method must be a non-empty string");
    }
    var env = { op: op, method: method };
    if (id) {
      env.id = id;
    }
    if (payload !== undefined) {
      env.payload = payload;
    }
    postEnvelope(env);
  }

  function call(method, payload, options) {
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

  function refreshMethods() {
    var id = nextRequestID();
    var queryGeneration = ++methodQueryGeneration;
    var capturedRevision = methodRevision;
    return new Promise(function (resolve, reject) {
      pending.set(id, {
        resolve: function (payload) {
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

  function emit(method, payload) {
    send("evt", method, payload);
  }

  function on(method, handler) {
    if (typeof method !== "string" || method.length === 0) {
      throw new TypeError("gosxDesktop event method must be a non-empty string");
    }
    if (typeof handler !== "function") {
      throw new TypeError("gosxDesktop event handler must be a function");
    }
    var set = listeners.get(method);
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

  function dispatchEvent(env) {
    if (env.method === "gosx.desktop.methods.changed") {
      setMethodCapabilities(env.payload);
      return;
    }
    if (env.method === "gosx.dev.reload") {
      root.location.reload();
      return;
    }
    var set = listeners.get(env.method);
    if (!set) {
      return;
    }
    Array.from(set).forEach(function (handler) {
      handler(env.payload, env);
    });
  }

  function handleEnvelope(env) {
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
        var only = pending.entries().next().value;
        pending.delete(only[0]);
        only[1].reject(makeError(env));
      }
      return;
    }

    if (env.op === "res") {
      pending.delete(id);
      request.resolve(env.payload);
      return;
    }
    if (env.op === "err") {
      pending.delete(id);
      request.reject(makeError(env));
      return;
    }
    if (env.op === "frame") {
      if (request.onFrame) {
        try {
          request.onFrame(env.payload, env);
        } catch (err) {
          pending.delete(id);
          request.reject(err);
        }
      }
      return;
    }
    if (env.op === "end") {
      pending.delete(id);
      request.resolve(undefined);
    }
  }

  function receive(raw) {
    var env = typeof raw === "string" ? JSON.parse(raw) : raw;
    handleEnvelope(env);
  }

  function onWebViewMessage(event) {
    receive(event.data);
  }

  function asString(value) {
    return value == null ? "" : String(value);
  }

  function asSize(width, height) {
    return {
      width: Number(width) || 0,
      height: Number(height) || 0
    };
  }

  function serviceMethod(name, method) {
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

  function callService(name, method, payload, options) {
    return call(serviceMethod(name, method), payload, options);
  }

  function makeServiceProxy(name) {
    var target = Object.freeze({
      call: function (method, payload, options) {
        return callService(name, method, payload, options);
      }
    });
    if (typeof Proxy !== "function") {
      return target;
    }
    return new Proxy(target, {
      get: function (obj, prop) {
        if (prop in obj) {
          return obj[prop];
        }
        if (prop === "then" || typeof prop !== "string") {
          return undefined;
        }
        return function (payload, options) {
          return callService(name, prop, payload, options);
        };
      }
    });
  }

  function service(name) {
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
    setTitle: function (title) {
      return call("gosx.desktop.window.setTitle", { title: asString(title) });
    },
    setFullscreen: function (enabled) {
      return call("gosx.desktop.window.setFullscreen", { enabled: !!enabled });
    },
    setMinSize: function (width, height) {
      return call("gosx.desktop.window.setMinSize", asSize(width, height));
    },
    setMaxSize: function (width, height) {
      return call("gosx.desktop.window.setMaxSize", asSize(width, height));
    }
  });

  var dialogAPI = Object.freeze({
    openFile: function (options) {
      return call("gosx.desktop.dialog.openFile", options || {});
    },
    message: function (options) {
      return call("gosx.desktop.dialog.message", options || {});
    },
    saveFile: function (options) {
      return call("gosx.desktop.dialog.saveFile", options || {});
    }
  });

  var clipboardAPI = Object.freeze({
    readText: function () {
      return call("gosx.desktop.clipboard.readText");
    },
    writeText: function (text) {
      return call("gosx.desktop.clipboard.writeText", { text: asString(text) });
    }
  });

  var shellAPI = Object.freeze({
    openExternal: function (url) {
      return call("gosx.desktop.shell.openExternal", { url: asString(url) });
    }
  });

  var notificationAPI = Object.freeze({
    show: function (options) {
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
}());`

// BootstrapScript returns the JavaScript page bootstrap for the typed
// desktop IPC bridge. Inject it once during page initialization; the
// script is idempotence-guarded and installs window.gosxDesktop.
func BootstrapScript() string {
	return BootstrapScriptWithMethods(nil, 0)
}

// BootstrapScriptWithMethods installs synchronous capability metadata. A newer
// revision wins when WebView2 replays accumulated document-start scripts.
// This metadata only describes registration; raw calls remain unrestricted.
func BootstrapScriptWithMethods(methods []string, revision uint64) string {
	if methods == nil {
		methods = []string{}
	}
	snapshot, _ := json.Marshal(struct {
		Methods  []string `json:"methods"`
		Revision uint64   `json:"revision"`
	}{methods, revision})
	return strings.Replace(bootstrapScript, "__GOSX_METHOD_CAPABILITIES__", string(snapshot), 1)
}
