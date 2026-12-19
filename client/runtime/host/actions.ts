// @ts-check
// GoSX browser host: declarative interaction attributes.
// 06-declarative-actions.js — bootstrap-owned declarative interaction attributes.
//
// A single set of capturing document listeners drives discrete client intents
// with NO per-page JS, so GoSX apps stay fully declarative (this mirrors the
// data-gosx-motion subsystem in 05-document-env.ts — attribute-driven, global
// observer/listener, zero app script). Self-contained IIFE; the listeners
// resolve runtime globals (window.__gosx_set_shared_signal,
// window.__gosx_notify_shared_signal) lazily so load order relative to the
// tail is immaterial.
//
// A shared-signal write (data-gosx-set, data-gosx-action-signal) never
// depends on a WASM engine being on the page (gosx#233). setSignal below
// prefers the engine's own window.__gosx_set_shared_signal when the page
// installed one, and falls back to window.__gosx_notify_shared_signal — the
// same JS-only writer 00-textlayout.js already uses for its own
// shared-signal store — the moment that hook is absent or reports an error.
// Every subscriber, whether it reads through
// window.__gosx_subscribe_shared_signal (regions.ts, navigation.ts) or the
// engine's own store, sees the same value either way.
//
//   data-gosx-action="POST /url"    element/button → fetch(url, {Accept: json}); no reload.
//   <form data-gosx-action[="..."]>  submit → fetch URLSearchParams(FormData);
//                                    method/url default to the form's method/action.
//                                    GET/HEAD merge fields into the URL query.
//   data-gosx-reset                  on a data-gosx-action form → clear text inputs on 2xx.
//   data-gosx-submit-on="change"     input → el.form.requestSubmit() on change.
//   data-gosx-set="$signal"          element → on click, set the shared signal to
//                                    data-gosx-set-value (or ""). No WASM engine required.
//   data-gosx-action-event="name"    dispatch the result under a custom event name.
//   data-gosx-action-signal="$name"  write result.value to a shared signal. No WASM
//                                    engine required.
//   data-gosx-action-target="#id"     replace a target with result.html.
//   data-gosx-toggle-target="#id"     toggle an attribute on another element.
//   data-gosx-toggle-attribute="open" attribute name (defaults to data-gosx-open).
//   data-gosx-toggle-close="#id"      remove the configured attribute.
//   data-gosx-copy-button             copy the first code element in its copy scope.
//   data-gosx-bind-source="selector"   project attributes from a selected source
//                                     into descendants using data-gosx-bind-text
//                                     and data-gosx-bind-attr="to:from".
//
// disclosure.ts exclusively owns data-gosx-disclosure-* and publishes its
// authority as window.__gosx.disclosure.
//
// Discrete actions reuse existing idempotent HTTP endpoints whose results the
// server re-broadcasts over the hub, so bound islands re-render with no response
// handling here. Streaming/outbound state uses BindHub outbound bindings, not this.
//
// CSRF: the core request transport attaches X-CSRF-Token to
// POST/PUT/PATCH/DELETE requests when the page carries a <meta name="csrf-token">
// tag — the mirror of
// m31labs.dev/gosx/session.Manager.Protect's expected header (session.go's
// Protect reads r.Header.Get("X-CSRF-Token"), falling back to a csrf_token
// form field only for non-JSON requests; actionFetch's Accept is always
// "application/json", so the header is the only path that reaches it). Apps
// without Protect mounted never render the meta tag, so no header is sent.
// GET requests (Protect's csrfProtectedMethod ignores them) never get the
// header, matching the server's own method filter.
(function () {
  gosxHost.state = gosxHost.state || {};
  if (typeof document === "undefined" || gosxHost.state.declarativeActions) return;
  gosxHost.state.declarativeActions = true;

  // notifySharedSignalFallback is the JS-only half of the shared-signal
  // write path (gosx#233). window.__gosx_notify_shared_signal is
  // 00-textlayout.js's own store writer — the same one it uses when ITS
  // engine hook is absent — so a subscriber reached through
  // window.__gosx_subscribe_shared_signal sees an identical update whether
  // a WASM engine ever mounted or not. 00-textlayout.js loads before
  // actions.ts in every bundle that carries this file (bootstrap.js,
  // bootstrap-lite.js, bootstrap-runtime.js — see cmd/buildbootstrap's
  // outputs), so the guard below only ever fires for a page that loads
  // actions.ts through some other path.
  function notifySharedSignalFallback(name: any, valueJSON: any) {
    var notify = window.__gosx_notify_shared_signal;
    if (typeof notify === "function") {
      notify(name, valueJSON);
      return;
    }
    console.warn("[gosx] no shared signal writer installed; \"" + name + "\" was not written");
  }

  function setSignal(name: any, value: any) {
    if (!name) return;
    var valueJSON = JSON.stringify(value);
    var setSharedSignal = window.__gosx_set_shared_signal;
    if (typeof setSharedSignal === "function") {
      try {
        var result = setSharedSignal(name, valueJSON);
        if (typeof result === "string" && result !== "") {
          console.warn("[gosx] declarative set", name, result);
          notifySharedSignalFallback(name, valueJSON);
        }
        return;
      } catch (e) {
        console.warn("[gosx] declarative set", name, e);
      }
    }
    notifySharedSignalFallback(name, valueJSON);
  }

  function readSignal(name: any) {
    if (!name) return { found: false, value: undefined };
    var shared = window.__gosx && window.__gosx.sharedSignals;
    if (shared && shared.values && typeof shared.values.has === "function" && shared.values.has(name)) {
      return { found: true, value: shared.values.get(name) };
    }
    var getter = window.__gosx_get_shared_signal;
    if (typeof getter === "function") {
      try {
        var raw = getter(name);
        if (typeof raw === "string" && raw !== "" && raw.indexOf("error:") !== 0) {
          return { found: true, value: JSON.parse(raw) };
        }
      } catch (_) {}
    }
    return { found: false, value: undefined };
  }

  function parseOptimisticValue(raw: any) {
    if (raw == null) return undefined;
    var trimmed = String(raw).trim();
    if (trimmed === "") return "";
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    if (trimmed === "null") return null;
    if (/^-?[0-9]+(\.[0-9]+)?$/.test(trimmed)) {
      var n = Number(trimmed);
      if (isFinite(n)) return n;
    }
    var first = trimmed.charAt(0);
    if (first === "{" || first === "[" || first === "\"") {
      try { return JSON.parse(trimmed); } catch (_) {}
    }
    return raw;
  }

  var optimisticSeq = 0;
  var activeSignalTokens = new Map();
  var activeTargetTokens = new Map();

  function parseOptimisticAttrs(spec: any) {
    var pairs: any[] = [];
    String(spec || "").split(";").forEach(function (item: any) {
      var idx = item.indexOf(":");
      if (idx < 1) return;
      var name = item.slice(0, idx).trim();
      var val = item.slice(idx + 1).trim();
      if (!name || !bindingTargetAllowed(name, val)) return;
      pairs.push({ name: name, value: val });
    });
    return pairs;
  }

  function collectOptimisticSpec(el: any, actionEl: any) {
    var src = actionEl || el;
    if (!src || typeof src.getAttribute !== "function") return null;
    var signals = null;
    var rawSignals = src.getAttribute("data-gosx-optimistic-signals");
    if (rawSignals) {
      try {
        var parsed = JSON.parse(rawSignals);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          signals = parsed;
        }
      } catch (_) {}
    }
    var singleSignal = src.getAttribute("data-gosx-optimistic-signal") || "";
    var hasSingleValue = typeof src.hasAttribute === "function"
      ? src.hasAttribute("data-gosx-optimistic-value")
      : src.getAttribute("data-gosx-optimistic-value") != null;
    if (hasSingleValue) {
      if (!singleSignal) singleSignal = src.getAttribute("data-gosx-action-signal") || "";
      if (singleSignal) {
        signals = signals || {};
        signals[singleSignal] = parseOptimisticValue(src.getAttribute("data-gosx-optimistic-value"));
      }
    }

    var targetSel = src.getAttribute("data-gosx-optimistic-target") || "";
    var hasText = typeof src.hasAttribute === "function"
      ? src.hasAttribute("data-gosx-optimistic-text")
      : src.getAttribute("data-gosx-optimistic-text") != null;
    var hasHTML = typeof src.hasAttribute === "function"
      ? src.hasAttribute("data-gosx-optimistic-html")
      : src.getAttribute("data-gosx-optimistic-html") != null;
    var optClass = src.getAttribute("data-gosx-optimistic-class") || "";
    var optAttr = src.getAttribute("data-gosx-optimistic-attr") || "";
    if (!targetSel && (hasText || hasHTML || optClass || optAttr)) {
      targetSel = src.getAttribute("data-gosx-action-target") || "";
    }
    var targets: any[] = [];
    if (targetSel && (hasText || hasHTML || optClass || optAttr)) {
      var targetEl = targetFor(targetSel);
      if (targetEl) {
        var mutation: Record<string, any> = { target: targetEl };
        if (hasText) mutation.text = src.getAttribute("data-gosx-optimistic-text") || "";
        if (hasHTML) mutation.html = src.getAttribute("data-gosx-optimistic-html") || "";
        if (optClass) mutation.addClass = optClass;
        if (optAttr) mutation.attrs = parseOptimisticAttrs(optAttr);
        targets.push(mutation);
      }
    }
    if (!signals && targets.length === 0) return null;
    return { signals: signals, targets: targets };
  }

  function applyTargetClass(target: any, classSpec: any, add: any) {
    if (!target || !classSpec) return;
    var classes = String(classSpec).trim().split(/\s+/).filter(Boolean);
    if (!classes.length) return;
    if (target.classList && typeof target.classList.add === "function" && typeof target.classList.remove === "function") {
      classes.forEach(function (cls: any) {
        if (add) target.classList.add(cls);
        else target.classList.remove(cls);
      });
      return;
    }
    var existing = String(target.className || "").trim().split(/\s+/).filter(Boolean);
    if (add) {
      classes.forEach(function (cls: any) { if (existing.indexOf(cls) < 0) existing.push(cls); });
    } else {
      existing = existing.filter(function (cls: any) { return classes.indexOf(cls) < 0; });
    }
    target.className = existing.join(" ");
  }

  function beginOptimistic(spec: any) {
    if (!spec) return null;
    var token = ++optimisticSeq;
    var signalSnapshots: any[] = [];
    var domSnapshots: any[] = [];

    if (spec.signals && typeof spec.signals === "object") {
      Object.keys(spec.signals).forEach(function (name: any) {
        if (!name) return;
        var prev = readSignal(name);
        signalSnapshots.push({ name: name, found: prev.found, value: prev.value });
        activeSignalTokens.set(name, token);
        setSignal(name, spec.signals[name]);
      });
    }

    if (Array.isArray(spec.targets)) {
      spec.targets.forEach(function (entry: any) {
        if (!entry || !entry.target) return;
        var target = entry.target;
        var snap: any = {
          target: target,
          hasText: Object.prototype.hasOwnProperty.call(entry, "text"),
          prevText: target.textContent,
          hasHTML: Object.prototype.hasOwnProperty.call(entry, "html"),
          prevHTML: target.innerHTML,
          hasClass: !!entry.addClass,
          prevHasClassAttr: typeof target.hasAttribute === "function" ? target.hasAttribute("class") : false,
          prevClassAttr: typeof target.getAttribute === "function" ? target.getAttribute("class") : null,
          prevClassName: target.className,
          attrs: [],
        };
        if (Array.isArray(entry.attrs) && entry.attrs.length) {
          entry.attrs.forEach(function (pair: any) {
            var existed = typeof target.hasAttribute === "function"
              ? target.hasAttribute(pair.name)
              : (typeof target.getAttribute === "function" && target.getAttribute(pair.name) !== null);
            var prevVal = typeof target.getAttribute === "function" ? target.getAttribute(pair.name) : null;
            snap.attrs.push({ name: pair.name, existed: existed, value: prevVal });
          });
        }
        domSnapshots.push(snap);
        activeTargetTokens.set(target, token);
        if (snap.hasText) target.textContent = entry.text;
        if (snap.hasHTML) target.innerHTML = entry.html;
        if (snap.hasClass) applyTargetClass(target, entry.addClass, true);
        if (Array.isArray(entry.attrs)) {
          entry.attrs.forEach(function (pair: any) {
            if (typeof target.setAttribute === "function") target.setAttribute(pair.name, pair.value);
          });
        }
      });
    }

    if (signalSnapshots.length === 0 && domSnapshots.length === 0) return null;

    var tx = {
      token: token,
      signalSnapshots: signalSnapshots,
      domSnapshots: domSnapshots,
      settled: false,
      commit: function () {
        if (tx.settled) return false;
        tx.settled = true;
        signalSnapshots.forEach(function (s: any) {
          if (activeSignalTokens.get(s.name) === token) activeSignalTokens.delete(s.name);
        });
        domSnapshots.forEach(function (d: any) {
          if (activeTargetTokens.get(d.target) === token) activeTargetTokens.delete(d.target);
        });
        return true;
      },
      rollback: function () {
        if (tx.settled) return false;
        tx.settled = true;
        signalSnapshots.forEach(function (s: any) {
          if (activeSignalTokens.get(s.name) !== token) return;
          activeSignalTokens.delete(s.name);
          if (s.found) {
            setSignal(s.name, s.value);
          } else {
            var shared = window.__gosx && window.__gosx.sharedSignals;
            if (shared && shared.values && typeof shared.values.delete === "function") {
              shared.values.delete(s.name);
            }
            setSignal(s.name, null);
            if (shared && shared.values && typeof shared.values.delete === "function") {
              shared.values.delete(s.name);
            }
          }
        });
        domSnapshots.forEach(function (d: any) {
          if (activeTargetTokens.get(d.target) !== token) return;
          activeTargetTokens.delete(d.target);
          var target = d.target;
          if (d.hasText) target.textContent = d.prevText;
          if (d.hasHTML) target.innerHTML = d.prevHTML;
          if (d.hasClass) {
            if (d.prevHasClassAttr && d.prevClassAttr != null && typeof target.setAttribute === "function") {
              target.setAttribute("class", d.prevClassAttr);
            } else if (!d.prevHasClassAttr && d.prevClassName == null && typeof target.removeAttribute === "function") {
              target.removeAttribute("class");
            }
            if (d.prevClassName !== undefined) target.className = d.prevClassName;
          }
          d.attrs.forEach(function (a: any) {
            if (a.existed && a.value != null && typeof target.setAttribute === "function") {
              target.setAttribute(a.name, a.value);
            } else if (typeof target.removeAttribute === "function") {
              target.removeAttribute(a.name);
            }
          });
        });
        return true;
      },
    };
    return tx;
  }

  function gosxActionRequest(url: any, opts: any) {
    if (window.__gosx && typeof window.__gosx.request === "function") {
      return window.__gosx.request(url, opts);
    }
    return gosxRequest(url, opts);
  }

  var SUBMITTER_ATTRS: Record<string, any> = {
    formAction: "formaction",
    formMethod: "formmethod",
  };

  function actionFetch(el: any, method: any, url: any, body?: any, contractEl?: any, optimisticSpec?: any, current?: () => boolean) {
    var queue = window.__gosx.editQueue;
    var queued = contractEl || el;
    var run = function () { return actionFetchNow(el, method, url, body, contractEl, optimisticSpec, current); };
    return queue && queued && queued.hasAttribute("data-gosx-queue") ? (queue as any).run(run) : run();
  }

  function actionFetchNow(el: any, method: any, url: any, body?: any, contractEl?: any, optimisticSpec?: any, current = () => true) {
    var actionEl = contractEl || el;
    function disable(disabled: boolean) {
      if (el && "disabled" in el && current()) el.disabled = disabled;
    }
    var opts: any = { method: method, headers: { Accept: "application/json" } };
    if (body !== undefined) {
      if (/^(GET|HEAD)$/i.test(method)) {
        var target = gosxRequestURL(url);
        var fields = new URLSearchParams(body);
        // Submitted fields replace stale URL values. Delete first so repeated
        // controls retain every submitted value and unrelated queries survive.
        fields.forEach(function (_: any, name: any) { target.searchParams.delete(name); });
        fields.forEach(function (value: any, name: any) {
          target.searchParams.append(name, value);
        });
        url = target.href;
      } else {
        opts.headers["Content-Type"] = "application/x-www-form-urlencoded";
        opts.body = body;
      }
    }
    var optSpec = optimisticSpec || collectOptimisticSpec(el, actionEl);
    var tx = optSpec ? beginOptimistic(optSpec) : null;
    if (tx) {
      dispatchActionEvent("gosx:action:optimistic", {
        element: el,
        actionElement: actionEl,
        method: method,
        url: url,
        token: tx.token,
        signals: optSpec.signals || null,
      });
    }
    disable(true);
    return gosxActionRequest(url, opts)
      .then(function (r: any) {
        if (!r.ok) {
          console.warn("[gosx] action failed", method, url, r.status);
          reportActionFailure(
            "action response",
            new Error("action failed with status " + (r.status || 0)),
            {
              element: el,
              source: url,
              telemetry: { method: method, url: url, status: r.status || 0 },
            }
          );
        }
        return responsePayload(r).then(function (result: any) {
          // The body is ready; enable before projection restores focus.
          disable(false);
          var committed = !!r.ok && !(result && result.ok === false);
          if (tx) {
            if (committed) {
              tx.commit();
            } else {
              tx.rollback();
            }
          }
          // Superseded writes can still commit and invalidate server data.
          // Only the current submission can patch the form's UI.
          if (current()) applyActionResult(actionEl, result, el);
          var detail = {
            element: el,
            actionElement: actionEl,
            method: method,
            url: url,
            ok: !!r.ok,
            status: r.status || 0,
            response: r,
            result: result,
          };
          if (tx) {
            dispatchActionEvent(committed ? "gosx:action:commit" : "gosx:action:rollback", Object.assign({ token: tx.token }, detail));
          }
          if (committed && result && Array.isArray(result.invalidateTags) && result.invalidateTags.length > 0) {
            dispatchActionEvent("gosx:action:invalidate", Object.assign({ tags: result.invalidateTags }, detail));
          }
          dispatchActionEvent("gosx:action:result", detail);
          if (actionEl && typeof actionEl.getAttribute === "function") {
            var eventName = actionEl.getAttribute("data-gosx-action-event");
            if (eventName) dispatchActionEvent(eventName, detail);
          }
          if (!r.ok) dispatchActionEvent("gosx:action:error", detail);
          observeAction(r.ok ? "info" : "warn", r.ok ? "action completed" : "action failed", {
            method: method,
            url: url,
            status: r.status || 0,
          });
          return r;
        });
      })
      .catch(function (err: any) {
        disable(false);
        if (tx && tx.rollback()) {
          dispatchActionEvent("gosx:action:rollback", {
            element: el,
            actionElement: actionEl,
            method: method,
            url: url,
            ok: false,
            status: 0,
            token: tx.token,
            error: err,
          });
        }
        console.warn("[gosx] action error", method, url, err);
        dispatchActionEvent("gosx:action:error", {
          element: el,
          method: method,
          url: url,
          ok: false,
          status: 0,
          error: err,
        });
        reportActionFailure("action request", err, {
          element: el,
          source: url,
          telemetry: { method: method, url: url },
        });
        observeAction("error", "action request failed", { method: method, url: url });
        return null;
      });
  }

  // "POST /url" → {method,url}; "/url" → {fallbackMethod, url}.
  function parseAction(spec: any, fallbackMethod: any) {
    var s = String(spec || "").trim();
    var sp = s.indexOf(" ");
    if (sp > 0) return { method: s.slice(0, sp).toUpperCase(), url: s.slice(sp + 1).trim() };
    return { method: (fallbackMethod || "POST").toUpperCase(), url: s };
  }

  function dispatchActionEvent(type: any, detail: any) {
    if (typeof document.dispatchEvent !== "function" || typeof CustomEvent !== "function") return;
    document.dispatchEvent(new CustomEvent(type, { detail: detail }));
  }

  function observeAction(level: any, message: any, fields: any) {
    if (typeof window.__gosx_emit !== "function") return;
    window.__gosx_emit(level, "action", message, fields || {});
  }

  function reportActionFailure(operation: any, error: any, fields: any) {
    if (window.__gosx && typeof window.__gosx.reportFailure === "function") {
      return window.__gosx.reportFailure(operation, error, Object.assign({
        scope: "action",
        type: "action",
        fallback: "server",
      }, fields || {}));
    }
    if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
      return window.__gosx.reportIssue(Object.assign({
        scope: "action",
        type: "action",
        severity: "warning",
        error,
        fallback: "server",
      }, fields || {}));
    }
    return null;
  }

  function responsePayload(response: any) {
    if (!response) return Promise.resolve(null);
    if (window.__gosx && window.__gosx.transport && typeof window.__gosx.transport.json === "function") {
      return window.__gosx.transport.json(response);
    }
    var candidate = typeof response.clone === "function" ? response.clone() : response;
    if (candidate && typeof candidate.json === "function") {
      return candidate.json().catch(function () { return null; });
    }
    return Promise.resolve(null);
  }

  function actionResultValue(result: any) {
    if (result && Object.prototype.hasOwnProperty.call(result, "value")) return result.value;
    if (result && result.data && Object.prototype.hasOwnProperty.call(result.data, "value")) return result.data.value;
    return undefined;
  }

  function actionResultHTML(result: any) {
    if (result && typeof result.html === "string") return result.html;
    if (result && result.data && typeof result.data.html === "string") return result.data.html;
    return "";
  }

  function focusAfterAction(target: any, trigger: any) {
    if (!target || !trigger) return;
    if (trigger.isConnected && typeof trigger.focus === "function") {
      try {
        trigger.focus({ preventScroll: true });
      } catch (_) {
        trigger.focus();
      }
      return;
    }
    if (typeof target.querySelector !== "function") return;
    var next = target.querySelector('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
    if (!next || typeof next.focus !== "function") return;
    try {
      next.focus({ preventScroll: true });
    } catch (_) {
      next.focus();
    }
  }

  function applyActionResult(el: any, result: any, trigger: any) {
    if (!el || !result) return;
    var signal = typeof el.getAttribute === "function" ? el.getAttribute("data-gosx-action-signal") : "";
    var value = actionResultValue(result);
    if (signal && value !== undefined) setSignal(signal, value);

    var selector = typeof el.getAttribute === "function" ? el.getAttribute("data-gosx-action-target") : "";
    var html = actionResultHTML(result);
    if (!selector || !html || typeof document.querySelector !== "function") return;
    var target = document.querySelector(selector);
    if (!target) return;
    if (typeof gosxHostCompatibility.read("__gosx_replace_runtime_content") === "function") {
      // gosxHost.dom.replace is a forwarding shim that always exists (see
      // compatibility.ts), so the ambient name it forwards to is the only
      // reliable signal that dom.ts is actually loaded. Once it is,
      // gosxHost.dom.replace owns the whole replace lifecycle, including its
      // own failure path (see dom.ts replaceRuntimeContent): it disposes the
      // old subtree, and on failure may have already written the new HTML
      // before returning false. Return unconditionally so a failed managed
      // replace does not fall through to the unmanaged dispose/innerHTML/
      // stream-consume/mount path below and double-apply on top of it.
      gosxHost.dom.replace(target, html);
      focusAfterAction(target, trigger);
      return;
    }
    if (gosxHost.surfaces && typeof gosxHost.surfaces.dispose === "function") {
      gosxHost.surfaces.dispose(target);
    }
    target.innerHTML = html;
    if (gosxHost.stream && typeof gosxHost.stream.consume === "function") {
      gosxHost.stream.consume(target);
    }
    if (gosxHost.surfaces && typeof gosxHost.surfaces.mount === "function") {
      gosxHost.surfaces.mount(target);
    }
    if (gosxHost.regions && typeof gosxHost.regions.mount === "function") {
      gosxHost.regions.mount(target);
    }
    focusAfterAction(target, trigger);
  }

  function submitterAttribute(submitter: any, name: any) {
    if (!submitter) return "";
    var attrName = SUBMITTER_ATTRS[name] || String(name || "").toLowerCase();
    if (!submitter.hasAttribute || !submitter.hasAttribute(attrName)) return "";
    var property = submitter[name];
    if (typeof property === "string" && property) return property;
    return typeof submitter.getAttribute === "function" ? String(submitter.getAttribute(attrName) || "") : "";
  }

  function formActionSpec(form: any, submitter: any) {
    var spec = (form.getAttribute("data-gosx-action") || "").trim();
    if (spec) return parseAction(spec, submitterAttribute(submitter, "formMethod") || form.getAttribute("method") || "POST");
    return {
      method: (submitterAttribute(submitter, "formMethod") || form.getAttribute("method") || "POST").toUpperCase(),
      url: submitterAttribute(submitter, "formAction") || form.getAttribute("action") || "",
    };
  }

  function formBody(form: any, submitter: any) {
    var formData = new FormData(form);
    // FormData(form) excludes submit buttons. A matching field name must not
    // suppress the clicked button or collapse repeated successful controls.
    if (submitter && submitter.name && !submitter.disabled) {
      formData.append(submitter.name, submitter.value);
    }
    return new URLSearchParams(formData as any);
  }

  const formSubmissions = new WeakMap();
  function captureFormState(form: any) {
    if (!form || !form.getAttribute) return { pending: null, state: null };
    return {
      pending: form.getAttribute("data-gosx-pending"),
      state: form.getAttribute("data-gosx-form-state"),
    };
  }

  function setFormPending(form: any) {
    if (!form || !form.setAttribute) return;
    form.setAttribute("data-gosx-pending", "true");
    form.setAttribute("data-gosx-form-state", "pending");
  }

  function restoreFormState(form: any, snapshot: any) {
    if (!form || !form.setAttribute) return;
    var previous = snapshot || { pending: null, state: null };
    if (previous.pending == null) {
      if (form.removeAttribute) form.removeAttribute("data-gosx-pending");
    } else {
      form.setAttribute("data-gosx-pending", previous.pending);
    }
    form.setAttribute("data-gosx-form-state", previous.state == null ? "idle" : previous.state);
  }

  function formContractElement(form: any, submitter: any) {
    if (!submitter || !submitter.hasAttribute) return form;
    if (submitter.hasAttribute("data-gosx-action-target") ||
      submitter.hasAttribute("data-gosx-action-event") ||
      submitter.hasAttribute("data-gosx-action-signal")) {
      return submitter;
    }
    return form;
  }

  function targetFor(selector: any) {
    if (!selector || typeof document.querySelector !== "function") return null;
    try { return document.querySelector(selector); } catch (_) { return null; }
  }

  function toggleAttribute(trigger: any, forceClose: any) {
    var selector = trigger.getAttribute(forceClose ? "data-gosx-toggle-close" : "data-gosx-toggle-target");
    if (forceClose && !selector) selector = trigger.getAttribute("data-gosx-toggle-target");
    var target = targetFor(selector);
    if (!target) return false;
    var attribute = trigger.getAttribute("data-gosx-toggle-attribute") || "data-gosx-open";
    if (gosxHost.attributes.isReservedDispatchName(attribute)) return false;
    var open = forceClose ? false : !target.hasAttribute(attribute);
    if (open) target.setAttribute(attribute, "true");
    else target.removeAttribute(attribute);
    var controller = forceClose
      ? targetFor('[data-gosx-toggle-target="' + selector + '"]')
      : trigger;
    if (controller && typeof controller.setAttribute === "function") {
      controller.setAttribute("aria-expanded", open ? "true" : "false");
    }
    return true;
  }

  function copyCodeFallback(text: any) {
    var field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.setAttribute("aria-hidden", "true");
    field.style.cssText = "position:fixed;opacity:0;pointer-events:none";
    (document.body || document.documentElement).appendChild(field);
    try {
      field.select();
      return typeof document.execCommand === "function" && document.execCommand("copy");
    } finally {
      field.remove();
    }
  }

  function copyCode(button: any) {
    var scope = button.closest("[data-gosx-copy-scope]");
    var code = scope && scope.querySelector("pre code");
    if (!code) return;
    var status = scope.querySelector("[data-gosx-copy-status]");
    var label = button.getAttribute("data-gosx-copy-label") || "Copy";
    var copiedText = code.textContent || "";
    var finish = function (copied: any) {
      button.disabled = false;
      button.textContent = copied ? "Copied" : "Try again";
      if (status) status.textContent = copied
        ? "Copied code to the clipboard."
        : "Copy failed. Select the code and copy it manually.";
      if (typeof setTimeout === "function") setTimeout(function () {
        button.textContent = label;
        if (status) status.textContent = "";
      }, 1800);
    };
    button.disabled = true;
    button.textContent = "Copying…";
    if (status) status.textContent = "Copying code.";

    var clipboard = window.navigator && window.navigator.clipboard;
    var result: any;
    var fallbackIsPrimary = !(clipboard && typeof clipboard.writeText === "function");
    try {
      result = !fallbackIsPrimary
        ? clipboard.writeText(copiedText)
        : Promise.resolve(copyCodeFallback(copiedText));
    } catch (_) {
      result = Promise.reject(_);
    }
    Promise.resolve(result).then(function (copied: any) { finish(fallbackIsPrimary ? !!copied : true); }, function () {
      var fallbackWorked = false;
      try { fallbackWorked = copyCodeFallback(copiedText); } catch (_) {}
      finish(fallbackWorked);
    });
  }

  function bindingTargetAllowed(name: any, value: any) {
    var lower = name.replace(/[A-Z]/g, function(c: any) { return String.fromCharCode(c.charCodeAt(0) + 32); });
    if (!/^[a-z_][-a-z0-9_.]*$/.test(lower) || lower.indexOf("data-gosx-") === 0 || lower === "data-csrf" || lower === "data-csrf-token") return false;
    // Match live bindings: permit inert targets explicitly rather than trying
    // to enumerate every executable HTML and SVG attribute.
    if (/^(title|value|datetime|disabled|hidden)$/.test(lower) || lower.indexOf("data-") === 0 || lower.indexOf("aria-") === 0) return true;
    if (lower !== "href") return false;
    if (value === null) return true;
    // Browsers ignore ASCII controls in schemes and normalize backslashes in
    // web URLs. Check the URL they resolve, including network-path references.
    var clean = String(value).replace(/[\u0000-\u0020\u007f]/g, "").replace(/\\/g, "/");
    if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return /^https?:/i.test(clean);
    return clean.indexOf("//") !== 0;
  }

  function bindAttribute(target: any, spec: any, source: any) {
    String(spec || "").split(";").forEach(function (mapping: any) {
      var split = mapping.indexOf(":");
      if (split < 1) return;
      var targetName = mapping.slice(0, split).trim();
      var sourceName = mapping.slice(split + 1).trim();
      var value = source.getAttribute(sourceName);
      if (!bindingTargetAllowed(targetName, value)) return;
      if (value === null || value === "") target.removeAttribute(targetName);
      else target.setAttribute(targetName, value);
    });
  }

  function bindSource(root: any) {
    var selector = root.getAttribute("data-gosx-bind-source");
    var source = targetFor(selector);
    if (!source) return false;
    var targets = [root];
    if (typeof root.querySelectorAll === "function") {
      targets = targets.concat(Array.prototype.slice.call(root.querySelectorAll("[data-gosx-bind-text], [data-gosx-bind-attr]")));
    }
    targets.forEach(function (target: any) {
      var textAttribute = target.getAttribute && target.getAttribute("data-gosx-bind-text");
      if (textAttribute) {
        var value = source.getAttribute(textAttribute);
        if (value !== null) target.textContent = value;
      }
      var attributeSpec = target.getAttribute && target.getAttribute("data-gosx-bind-attr");
      if (attributeSpec) bindAttribute(target, attributeSpec, source);
    });
    return true;
  }

  function refreshBindings() {
    var root = document.documentElement;
    if (root && root.getAttribute("data-gosx-copy-ready") !== "true") {
      root.setAttribute("data-gosx-copy-ready", "true");
    }
    if (typeof document.querySelectorAll !== "function") return;
    document.querySelectorAll("[data-gosx-bind-source]").forEach(bindSource);
  }

  document.addEventListener(
    "click",
    function (e: any) {
      var t = e.target;
      if (!t || !t.closest) return;
      var copy = t.closest("[data-gosx-copy-button]");
      if (copy) {
        e.preventDefault();
        if (!copy.disabled) copyCode(copy);
        return;
      }
      var toggleClose = t.closest("[data-gosx-toggle-close]");
      if (toggleClose) {
        toggleAttribute(toggleClose, true);
        return;
      }
      var toggle = t.closest("[data-gosx-toggle-target]");
      if (toggle) {
        e.preventDefault();
        toggleAttribute(toggle, false);
        return;
      }
      var setEl = t.closest("[data-gosx-set]");
      if (setEl) {
        e.preventDefault();
        setSignal(setEl.getAttribute("data-gosx-set"), setEl.getAttribute("data-gosx-set-value") || "");
        return;
      }
      var act = t.closest("[data-gosx-action]");
      if (act && act.tagName !== "FORM") {
        e.preventDefault();
        var a = parseAction(act.getAttribute("data-gosx-action"), "POST");
        if (a.url) actionFetch(act, a.method, a.url);
      }
    },
    true
  );

  document.addEventListener(
    "submit",
    function (e: any) {
      var f = e.target;
      if (!f || !f.matches || !f.matches("form[data-gosx-action]")) return;
      e.preventDefault();
      var submit = e.submitter || f.querySelector("[type=submit]");
      var a = formActionSpec(f, submit);
      if (!a.url) return;
      var prior = formSubmissions.get(f);
      if (prior?.submit) prior.submit.disabled = false;
      var submission = { submit, previous: prior ? prior.previous : captureFormState(f) };
      formSubmissions.set(f, submission);
      var current = () => formSubmissions.get(f) === submission;
      setFormPending(f);
      actionFetch(submit, a.method, a.url, formBody(f, submit), formContractElement(f, submit), undefined, current).then(function (r: any) {
        if (current() && r && r.ok && f.hasAttribute("data-gosx-reset")) {
          f.querySelectorAll("input[type=text]").forEach(function (i: any) {
            i.value = "";
          });
        }
      }).finally(function () {
        if (!current()) return;
        formSubmissions.delete(f);
        restoreFormState(f, submission.previous);
      });
    },
    true
  );

  document.addEventListener("keydown", function (e: any) {
    if (!e) return;
    if (e.key === "Escape") {
      if (typeof document.querySelectorAll === "function") {
        document.querySelectorAll("[data-gosx-toggle-target][aria-expanded='true']").forEach(function (trigger: any) {
          toggleAttribute(trigger, true);
        });
      }
    }
  }, true);

  document.addEventListener("gosx:navigate", function () {
    refreshBindings();
    if (typeof setTimeout === "function") setTimeout(refreshBindings, 0);
  });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", refreshBindings, { once: true });
  }
  refreshBindings();

  document.addEventListener(
    "change",
    function (e: any) {
      var t = e.target;
      if (t && t.matches && t.matches("[data-gosx-submit-on='change']") && t.form && t.form.requestSubmit) {
        t.form.requestSubmit();
      }
    },
    true
  );

  var actionsAPI = {
    run: actionFetch,
    parse: parseAction,
    applyResult: applyActionResult,
    dispatch: dispatchActionEvent,
    refreshBindings: refreshBindings,
    optimistic: {
      begin: beginOptimistic,
      fromElement: collectOptimisticSpec,
    },
  };
  window.__gosx.actions = Object.assign(window.__gosx.actions || {}, actionsAPI);
  gosxHost.actions = window.__gosx.actions;
  gosxHostCompatibility.install("__gosx_declarative_actions", gosxHost.actions);
})();
