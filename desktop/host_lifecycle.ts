// The page side of HostLifecycleBootstrap. host_lifecycle.go embeds the built
// file and replaces each __GOSX_*__ name, so a name must appear only where Go
// puts its text.

interface HostMarker { Name: string; Value: string }
interface HostLifecycleConfig {
  allowBlank: boolean;
  path: string;
  report: boolean;
  interval: number;
  page: {
    html: string;
    messageID: string;
    detailsID: string;
    retryID: string;
    statusID: string;
    marker: HostMarker;
    defaultError: string;
    emptyDetails: string;
    startingText: string;
    retryError: string;
  };
}
interface HostStatus { state?: string; error?: string; details?: string[] | null; navigate?: boolean }

// JSON values.
declare const __GOSX_ORIGIN__: string;
declare const __GOSX_CONFIG__: HostLifecycleConfig;
declare const __GOSX_SERVICE__: string;
declare const __GOSX_READY__: string;
// Statements, or nothing when the option is unset.
declare const __GOSX_TELEMETRY__: void;
declare const __GOSX_STARTUP__: void;
declare const __GOSX_TEST__: void;
declare const __GOSX_MARKER__: void;

(function() {
  const origin = __GOSX_ORIGIN__, options = __GOSX_CONFIG__;
  let disposed = false, started = false, pending = false, retrying = false, launching = false, timer = 0, startTimer = 0, button: HTMLButtonElement | null = null, status: HTMLElement | null = null, retryQueued = false;
  function sameOrigin() {
    return !disposed && window.top === window && location.origin === origin;
  }
  function allowed() {
    return sameOrigin() || !disposed && options.allowBlank && window.top === window && location.href === "about:blank";
  }
  function bridge() {
    return allowed() && window.gosxDesktop && window.gosxDesktop.__gosxDesktopBridge === true && typeof window.gosxDesktop.service === "function";
  }

  if (!allowed()) return;
  __GOSX_TELEMETRY__;
  __GOSX_STARTUP__;

  function post(message: object) {
    if (!sameOrigin()) return;
    try {
      window.chrome!.webview!.postMessage(JSON.stringify(message));
    } catch (_) {}
  }

  function reportReady() {
    if (sameOrigin() && location.pathname === options.path) post({ type: __GOSX_READY__, href: location.href });
  }

  function reportTestProcessFailure() {
    __GOSX_TEST__;
  }

  function retry() {
    if (!bridge() || retrying || launching) return;
    if (pending) {
      retryQueued = true;
      return;
    }
    retrying = true;
    if (button) button.disabled = true;
    if (status) status.textContent = options.page.startingText;
    let operation;
    try {
      operation = window.gosxDesktop!.service!(__GOSX_SERVICE__).retry();
    } catch (error) {
      failed(error as Error);
      return;
    }
    Promise.resolve(operation).then(function() {
      retrying = false;
      if (allowed()) poll();
    }, failed);
    function failed(error: { message?: string } | null) {
      retrying = false;
      if (!allowed()) return;
      if (button) button.disabled = false;
      if (status) status.textContent = error && error.message ? error.message : options.page.retryError;
    }
  }

  function showFailure(state: HostStatus) {
    if (!allowed() || !document.documentElement || document.documentElement.dataset[options.page.marker.Name] === options.page.marker.Value) return;
    document.documentElement.innerHTML = options.page.html;
    document.documentElement.dataset[options.page.marker.Name] = options.page.marker.Value;
    function text(id: string, value: string) {
      const node = document.getElementById(id);
      if (node) node.textContent = value;
    }
    text(options.page.messageID, state.error || options.page.defaultError);
    text(options.page.detailsID, (state.details || []).join("\n") || options.page.emptyDetails);
    button = document.getElementById(options.page.retryID) as HTMLButtonElement | null;
    status = document.getElementById(options.page.statusID);
    if (button) button.addEventListener("click", retry);
  }

  function poll() {
    if (!bridge() || pending || retrying || launching) return;
    pending = true;
    let operation: Promise<HostStatus>;
    try {
      operation = window.gosxDesktop!.service!(__GOSX_SERVICE__).status() as Promise<HostStatus>;
    } catch (_) {
      finish();
      return;
    }
    Promise.resolve(operation).then(function(state) {
      if (!allowed()) return;
      if (state.navigate) {
        launching = true;
        let navigation;
        try {
          navigation = window.gosxDesktop!.service!(__GOSX_SERVICE__).launch();
        } catch (_) {
          launching = false;
          showFailure(state);
          return;
        }
        Promise.resolve(navigation).then(function() {
          launching = false;
        }, function() {
          launching = false;
          if (allowed()) showFailure(state);
        });
      } else if (state.state === "failed") showFailure(state);
    }).catch(function() {}).then(finish, finish);
    function finish() {
      pending = false;
      if (retryQueued && allowed()) {
        retryQueued = false;
        retry();
      }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    clearTimeout(startTimer);
    document.removeEventListener("DOMContentLoaded", start);
    window.removeEventListener("pagehide", dispose);
    window.removeEventListener("unload", dispose);
    if (button) button.removeEventListener("click", retry);
  }

  function start() {
    if (started || !allowed()) return;
    started = true;
    __GOSX_MARKER__;
    if (options.report) reportReady();
    reportTestProcessFailure();
    poll();
    timer = setInterval(poll, options.interval);
  }

  window.addEventListener("pagehide", dispose);
  window.addEventListener("unload", dispose);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else startTimer = setTimeout(start, 0);
})();
