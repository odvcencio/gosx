// @ts-check
// GoSX browser host: streamed-template lifecycle.
// 26-runtime-stream.js — bootstrap-owned streamed-template consumption.
//
// Server streaming normally executes the tiny replacement script emitted next
// to each template. During enhanced navigation, however, body nodes are
// cloned into the live document and cloned inline scripts do not execute.
// The declarative template contract makes the same stream safe in both paths.
(function () {
  "use strict";

  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (gosxHost.stream && typeof gosxHost.stream.consume === "function") return;

  const selector = "template[data-gosx-stream-template][data-gosx-stream-target]";

  function observe(level, message, fields) {
    if (typeof window.__gosx_emit !== "function") return;
    window.__gosx_emit(level, "stream", message, fields || {});
  }

  function targetFor(template) {
    const id = String(template && template.getAttribute && template.getAttribute("data-gosx-stream-target") || "").trim();
    if (!id || typeof document.getElementById !== "function") return null;
    return document.getElementById(id);
  }

  function removeTemplate(template) {
    if (!template) return;
    if (typeof template.remove === "function") {
      template.remove();
    } else if (template.parentNode && typeof template.parentNode.removeChild === "function") {
      template.parentNode.removeChild(template);
    }
  }

  function mountInsertedNodes(nodes) {
    if (!nodes || !nodes.length) return;
    for (const node of nodes) {
      if (!node || node.nodeType !== 1) continue;
      if (gosxHost.surfaces && typeof gosxHost.surfaces.mount === "function") {
        gosxHost.surfaces.mount(node);
      }
      if (gosxHost.regions && typeof gosxHost.regions.mount === "function") {
        gosxHost.regions.mount(node);
      }
    }
  }

  function replaceTarget(target, content) {
    const dom = window.__gosx && window.__gosx.dom;
    if (dom && typeof dom.replaceFragment === "function") {
      return dom.replaceFragment(target, content);
    }
    if (gosxHost.dom && typeof gosxHost.dom.replaceFragment === "function") {
      const replaced = gosxHost.dom.replaceFragment(target, content);
      if (replaced !== false) return replaced;
    }
    if (!target || !target.parentNode) return false;
    const inserted = content && content.childNodes ? Array.from(content.childNodes) : [];
    if (typeof target.replaceWith === "function") {
      target.replaceWith(content);
      mountInsertedNodes(inserted);
      return true;
    }
    if (typeof target.parentNode.replaceChild === "function") {
      target.parentNode.replaceChild(content, target);
      mountInsertedNodes(inserted);
      return true;
    }
    return false;
  }

  function consume(root) {
    const host = root || document.body || document.documentElement;
    if (!host || typeof host.querySelectorAll !== "function") return 0;
    let consumed = 0;
    let passConsumed = 0;
    const seen = new Set();
    do {
      passConsumed = 0;
      const templates = Array.from(host.querySelectorAll(selector));
      for (const template of templates) {
        if (!template || seen.has(template)) continue;
        const target = targetFor(template);
        if (!target || !target.parentNode) continue;
        const content = template.content && typeof template.content.cloneNode === "function"
          ? template.content.cloneNode(true)
          : null;
        if (!content) continue;
        if (!replaceTarget(target, content)) continue;
        seen.add(template);
        removeTemplate(template);
        passConsumed += 1;
        consumed += 1;
        observe("debug", "stream template consumed", { target: target.id || "" });
        if (typeof document.dispatchEvent === "function" && typeof CustomEvent === "function") {
          document.dispatchEvent(new CustomEvent("gosx:stream:consume", {
            detail: { target, template },
          }));
        }
      }
    } while (passConsumed > 0);
    return consumed;
  }

  function observeStream(root) {
    const host = root || document.body || document.documentElement;
    if (!host) return function () {};
    consume(host);
    if (typeof MutationObserver !== "function") return function () {};
    let scheduled = false;
    const flush = function () {
      scheduled = false;
      consume(host);
    };
    const observer = new MutationObserver(function (records) {
      let hasTemplates = false;
      for (let i = 0; i < records.length && !hasTemplates; i++) {
        const added = records[i].addedNodes;
        if (!added) continue;
        for (let j = 0; j < added.length; j++) {
          const node = added[j];
          if (!node || node.nodeType !== 1) continue;
          if ((typeof node.matches === "function" && node.matches(selector)) ||
              (typeof node.querySelector === "function" && node.querySelector(selector))) {
            hasTemplates = true;
            break;
          }
        }
      }
      if (!hasTemplates) return;
      if (typeof queueMicrotask === "function") {
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(flush);
        }
      } else {
        flush();
      }
    });
    observer.observe(host, { childList: true, subtree: true });
    return function () {
      observer.disconnect();
    };
  }

  const streamAPI = {
    mount: consume,
    consume,
    observe: observeStream,
  };
  gosxHost.stream = streamAPI;
  gosxHostCompatibility.install("__gosx_mount_stream_templates", consume);
  gosxHostCompatibility.install("__gosx_stream_templates", streamAPI);
  if (window.__gosx) {
    window.__gosx.stream = window.__gosx.stream || {};
    window.__gosx.stream.consume = consume;
    window.__gosx.stream.observe = observeStream;
  }
})();
