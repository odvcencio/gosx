// The dev reload script. dev/server.go puts it in every page that `gosx dev`
// proxies. It opens the event stream (WebSocket, or SSE when that fails), shows
// build errors in an overlay, and reloads, swaps styles or swaps islands. The
// other dev scripts listen on window.__gosxDevEvents.
(function() {
  if (window.__gosxDevReload) {
    return;
  }
  window.__gosxDevReload = true;
  var OVERLAY_ID = "gosx-dev-error-overlay";

  function clearErrorOverlay() {
    var el = document.getElementById(OVERLAY_ID);
    if (el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
  }

  function showErrorOverlay(input: DevErrorPayload | string | null) {
    if (!input) {
      clearErrorOverlay();
      return;
    }
    var root = document.body || document.documentElement;
    if (!root) {
      return;
    }
    var payload: DevErrorPayload = typeof input === "object" && input !== null ? input : { error: String(input) };
    var msg = payload.error || payload.message || "";
    var diags = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
    if (!msg && !diags.length) {
      clearErrorOverlay();
      return;
    }
    var el = document.getElementById(OVERLAY_ID);
    if (!el) {
      el = document.createElement("div");
      el.id = OVERLAY_ID;
      el.setAttribute("style", "position:fixed;inset:0;z-index:2147483640;background:rgba(18,10,8,0.82);color:#fceae3;padding:28px;overflow:auto;font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;pointer-events:auto;");
      root.appendChild(el);
    }
    el.innerHTML = "";
    var card = document.createElement("div");
    card.setAttribute("style", "max-width:880px;margin:24px auto;background:#1f1411;border:1px solid #f97316;border-radius:10px;padding:20px;box-shadow:0 18px 48px rgba(0,0,0,0.6);");
    var head = document.createElement("div");
    head.setAttribute("style", "display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;");
    var title = document.createElement("strong");
    var sub = payload.subsystem ? " [" + String(payload.subsystem).toUpperCase() + "]" : "";
    title.textContent = "GoSX Dev Compile Error" + sub;
    title.setAttribute("style", "color:#fb923c;font-size:15px;");
    var btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Dismiss";
    btn.setAttribute("style", "background:#2c1d18;color:#fceae3;border:1px solid rgba(251,146,60,0.4);border-radius:6px;padding:4px 10px;cursor:pointer;font:inherit;");
    btn.onclick = clearErrorOverlay;
    head.appendChild(title);
    head.appendChild(btn);
    card.appendChild(head);
    if (payload.preserveLiveScene || payload.rolledBack) {
      var banner = document.createElement("div");
      banner.textContent = "Live scene preserved — rolled back to last valid shader/graph.";
      banner.setAttribute("style", "margin-bottom:10px;padding:6px 10px;border-radius:6px;background:rgba(34,197,94,0.14);border:1px solid rgba(34,197,94,0.38);color:#bbf7d0;font-size:12px;");
      card.appendChild(banner);
    }
    if (diags.length) {
      var list = document.createElement("div");
      list.setAttribute("style", "display:flex;flex-direction:column;gap:8px;margin-bottom:10px;");
      diags.forEach(function(d) {
        var row = document.createElement("div");
        row.setAttribute("style", "background:#160d0b;border:1px solid rgba(251,146,60,0.28);border-radius:6px;padding:8px 10px;");
        var loc = (d.file || "") + (d.line ? ":" + d.line + (d.column ? ":" + d.column : "") : "");
        var hdr = (d.code ? "[" + d.code + "] " : "") + (loc ? loc + " — " : "") + String(d.message || "");
        row.textContent = hdr;
        list.appendChild(row);
      });
      card.appendChild(list);
    }
    if (msg) {
      var pre = document.createElement("pre");
      pre.textContent = String(msg);
      pre.setAttribute("style", "margin:0;white-space:pre-wrap;word-break:break-word;background:#120b09;padding:14px;border-radius:8px;color:#ffd7c9;");
      card.appendChild(pre);
    }
    el.appendChild(card);
  }
  window.__gosxDevShowError = showErrorOverlay;
  window.__gosxDevClearError = clearErrorOverlay;

  function swapStylesheets(ts: string | number) {
    var links = document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]');
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      var href = link.getAttribute("href");
      if (!href) {
        continue;
      }
      try {
        var u = new URL(href, window.location.href);
        if (u.origin !== window.location.origin) {
          continue;
        }
        u.searchParams.set("_gosx_css", String(ts || Date.now()));
        link.href = u.pathname + u.search + u.hash;
      } catch (_) {}
    }
  }

  var listeners: Record<string, ((event: DevEvent) => void)[]> = {};
  var source = { addEventListener: function(name: string, fn: (event: DevEvent) => void) {
    if (!listeners[name]) {
      listeners[name] = [];
    }
    listeners[name].push(fn);
  }, dispatchDevEvent: function(name: string, raw: string) {
    var list = listeners[name];
    if (!list) {
      return;
    }
    var ev = { type: name, data: raw };
    list.forEach(function(fn) {
      try {
        fn(ev);
      } catch (err) {
        console.error("[gosx dev] handler error:", err);
      }
    });
  } };

  function connectSSE() {
    if (typeof EventSource !== "function") {
      return;
    }
    var sse = new EventSource("/gosx/dev/events");
    window.__gosxDevSSE = sse;
    ["connected", "reload", "css", "selena", "elio", "elio-uniforms", "program", "patch", "build-error", "build-recovered", "studio-commit"].forEach(function(name) {
      sse.addEventListener(name, function(e) {
        source.dispatchDevEvent(name, e.data);
      });
    });
    sse.onerror = function() {
      console.warn("[gosx dev] reload connection lost");
    };
  }

  function connectWS() {
    if (typeof WebSocket !== "function") {
      connectSSE();
      return;
    }
    var proto = window.location.protocol === "https:" ? "wss://" : "ws://";
    var ws = new WebSocket(proto + window.location.host + "/gosx/dev/ws");
    window.__gosxDevWS = ws;
    var opened = false;
    ws.onopen = function() {
      opened = true;
    };
    ws.onmessage = function(msg) {
      try {
        var f = JSON.parse(msg.data || "{}");
        if (f && f.event) {
          source.dispatchDevEvent(f.event, JSON.stringify(f.data || {}));
        }
      } catch (_) {}
    };
    ws.onerror = function() {
      if (!opened) {
        connectSSE();
      }
    };
    ws.onclose = function() {
      if (!opened) {
        connectSSE();
      }
    };
  }
  window.__gosxDevEvents = source;
  connectWS();

  source.addEventListener("connected", function(event) {
    try {
      var p = JSON.parse(event.data || "{}");
      if (p && p.error) {
        showErrorOverlay(p);
      } else {
        clearErrorOverlay();
      }
    } catch (_) {}
  });
  source.addEventListener("reload", function() {
    clearErrorOverlay();
    window.location.reload();
  });
  source.addEventListener("css", function(event) {
    var ts = Date.now();
    var preserveErr = false;
    try {
      var p = JSON.parse(event.data || "{}");
      if (p && p.ts) {
        ts = p.ts;
      }
      if (p && p.preserveError) {
        preserveErr = true;
      }
    } catch (_) {}
    if (!preserveErr) {
      clearErrorOverlay();
    }
    swapStylesheets(ts);
  });

  source.addEventListener("selena", function() {
    clearErrorOverlay();
  });

  source.addEventListener("elio", function() {
    clearErrorOverlay();
  });
  source.addEventListener("elio-uniforms", function() {
    clearErrorOverlay();
  });
  source.addEventListener("program", function(event) {
    clearErrorOverlay();
    var payload: { component?: string; program: string; format?: string };
    try {
      payload = JSON.parse(event.data || "{}");
    } catch (_) {
      console.error("[gosx dev] bad program payload");
      return;
    }
    var swap = window.__gosx_reload_program;
    if (typeof swap !== "function") {
      window.location.reload();
      return;
    }
    var registry = window.__gosx && window.__gosx.islands;
    if (!registry || typeof registry.forEach !== "function") {
      return;
    }
    var fmt = payload.format || "json";
    var matched = 0;
    registry.forEach(function(entry, islandID) {
      if (!entry || entry.component !== payload.component) {
        return;
      }
      matched++;
      try {
        var res = swap!(islandID, payload.program, fmt);
        if (typeof res === "string" && res !== "") {
          console.error("[gosx dev] hot-swap failed for " + islandID + ": " + res);
        }
      } catch (err) {
        console.error("[gosx dev] hot-swap error for " + islandID + ":", err);
      }
    });
    if (matched === 0 && console.debug) {
      console.debug("[gosx dev] no live island for component " + payload.component);
    }
  });
  source.addEventListener("patch", function(event) {
    var payload: { islandID?: string; patch?: string };
    try {
      payload = JSON.parse(event.data || "{}");
    } catch (_) {
      return;
    }
    var apply = window.__gosx_apply_patches;
    if (typeof apply === "function" && payload.islandID) {
      apply(payload.islandID, payload.patch || "[]");
    }
  });
  source.addEventListener("build-recovered", function() {
    clearErrorOverlay();
  });
  source.addEventListener("build-error", function(event) {
    try {
      var payload = JSON.parse(event.data || "{}");
      var msg = payload.error || payload;
      console.error("[gosx dev] build failed:", msg);
      showErrorOverlay(typeof payload === "object" && payload !== null ? payload : { error: String(msg) });
    } catch (_) {
      console.error("[gosx dev] build failed");
      showErrorOverlay("Build failed");
    }
  });
})();
