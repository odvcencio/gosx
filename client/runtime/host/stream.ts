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
  type StreamFields = Record<string, unknown>;
  type StreamAPI = {
    mount: (root?: Element | Document | null) => number;
    consume: (root?: Element | Document | null) => number;
    observe: (root?: Element | Document | null) => () => void;
  };
  type StreamHost = {
    stream?: StreamAPI;
    surfaces?: { mount: (node: Element) => void };
    regions?: { mount: (node: Element) => void };
    dom?: { replaceFragment: (target: Element, content: Node) => unknown };
  };
  type StreamWindow = Window & {
    __gosx_emit?: (level: string, source: string, message: string, fields: Record<string, unknown>) => void;
    __gosx?: {
      dom?: { replaceFragment: (target: Element, content: Node) => unknown };
      stream?: {
        mount?: StreamAPI["mount"];
        consume?: StreamAPI["consume"];
        observe?: StreamAPI["observe"];
      };
    };
  };
  const streamWindow = window as unknown as StreamWindow;
  const streamHost = gosxHost as unknown as StreamHost;
  const streamCompat = gosxHostCompatibility as unknown as {
    install: (name: string, value: unknown) => void;
  };

  if (streamHost.stream && typeof streamHost.stream.consume === "function") return;

  const selector = "template[data-gosx-stream-template][data-gosx-stream-target]";

  function observe(level: string, message: string, fields?: StreamFields): void {
    const emit = streamWindow.__gosx_emit;
    if (typeof emit !== "function") return;
    emit(level, "stream", message, fields || {});
  }

  function targetFor(template: HTMLTemplateElement | null): Element | null {
    const id = String(template && template.getAttribute && template.getAttribute("data-gosx-stream-target") || "").trim();
    if (!id || typeof document.getElementById !== "function") return null;
    return document.getElementById(id);
  }

  function removeTemplate(template: HTMLTemplateElement | null): void {
    if (!template) return;
    if (typeof template.remove === "function") {
      template.remove();
    } else if (template.parentNode && typeof template.parentNode.removeChild === "function") {
      template.parentNode.removeChild(template);
    }
  }

  function mountInsertedNodes(nodes: readonly Node[] | null | undefined): void {
    if (!nodes || !nodes.length) return;
    for (const node of nodes) {
      if (!node || node.nodeType !== 1) continue;
      if (streamHost.surfaces && typeof streamHost.surfaces.mount === "function") {
        streamHost.surfaces.mount(node as Element);
      }
      if (streamHost.regions && typeof streamHost.regions.mount === "function") {
        streamHost.regions.mount(node as Element);
      }
    }
  }

  function replaceTarget(target: Element, content: Node): unknown {
    const dom = streamWindow.__gosx && streamWindow.__gosx.dom;
    if (dom && typeof dom.replaceFragment === "function") {
      return dom.replaceFragment(target, content);
    }
    if (streamHost.dom && typeof streamHost.dom.replaceFragment === "function") {
      const replaced = streamHost.dom.replaceFragment(target, content);
      if (replaced !== false) return replaced;
    }
    const parent = target.parentNode;
    if (!target || !parent) return false;
    const inserted: Node[] = content && content.childNodes ? Array.from(content.childNodes) : [];
    if (typeof target.replaceWith === "function") {
      target.replaceWith(content);
      mountInsertedNodes(inserted);
      return true;
    }
    if (typeof parent.replaceChild === "function") {
      parent.replaceChild(content, target);
      mountInsertedNodes(inserted);
      return true;
    }
    return false;
  }

  function consume(root?: Element | Document | null): number {
    const host = root || document.body || document.documentElement;
    if (!host || typeof host.querySelectorAll !== "function") return 0;
    let consumed = 0;
    let passConsumed = 0;
    const seen = new Set<HTMLTemplateElement>();
    do {
      passConsumed = 0;
      const templates = Array.from(host.querySelectorAll(selector)) as HTMLTemplateElement[];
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

  function observeStream(root?: Element | Document | null): () => void {
    const host = root || document.body || document.documentElement;
    if (!host) return function () {};
    consume(host);
    if (typeof MutationObserver !== "function") return function () {};
    let scheduled = false;
    const flush = function () {
      scheduled = false;
      consume(host);
    };
    const observer = new MutationObserver(function (records: MutationRecord[]) {
      let hasTemplates = false;
      for (let i = 0; i < records.length && !hasTemplates; i++) {
        const added = records[i].addedNodes;
        if (!added) continue;
        for (let j = 0; j < added.length; j++) {
          const node = added[j];
          if (!node || node.nodeType !== 1) continue;
          const element = node as Element;
          if ((typeof element.matches === "function" && element.matches(selector)) ||
              (typeof element.querySelector === "function" && element.querySelector(selector))) {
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

  const streamAPI: StreamAPI = {
    mount: consume,
    consume,
    observe: observeStream,
  };
  streamHost.stream = streamAPI;
  streamCompat.install("__gosx_mount_stream_templates", consume);
  streamCompat.install("__gosx_stream_templates", streamAPI);
  if (streamWindow.__gosx) {
    streamWindow.__gosx.stream = streamWindow.__gosx.stream || {};
    (streamWindow.__gosx.stream as any).consume = consume;
    (streamWindow.__gosx.stream as any).observe = observeStream;
  }
})();
