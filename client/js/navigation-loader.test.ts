"use strict";
// The on-demand navigation loader: the first click, the first form submit and
// Back must work although the navigation runtime has not loaded yet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { transpileRuntimeSource } = require("./runtime-source.ts");
const {
  navigationSource, FakeElement, createContext, runScript, flushAsyncWork, buildNavigatedDocument,
} = require("./runtime-test-harness.ts");

const hostCompat = transpileRuntimeSource("../runtime/host/compatibility.ts");
const loaderSource = transpileRuntimeSource("../runtime/host/navigation-loader.ts");
const origin = "http://localhost:3000";

function page(elements: any[] = [], runtimeURL = "/gosx/nav.js", path = "/start") {
  const docs = new Map();
  const runtime = { text: "window.__runtimeLoads = (window.__runtimeLoads || 0) + 1;\n" + navigationSource };
  // Scripts load by their absolute URL.
  const routes: Record<string, any> = { [origin + "/gosx/nav.js"]: runtime, [origin + "/docs/gosx/nav.js"]: runtime };
  for (const route of ["/next", "/search?q=go", "/start"]) routes[origin + route] = { text: route, url: origin + route };
  const env = createContext({ elements, fetchRoutes: routes, parseHTML: (html: string) => docs.get(html)() });
  for (const route of ["/next", "/search?q=go", "/start"]) {
    docs.set(route, () => {
      const main = new FakeElement("main", null);
      main.id = "page" + route;
      return buildNavigatedDocument({ title: route, headNodes: [], bodyNodes: [main] });
    });
  }
  env.context.location.href = origin + path;
  const tag = new FakeElement("script", env.document);
  tag.setAttribute("data-gosx-navigation", "true");
  tag.setAttribute("data-gosx-navigation-runtime-url", runtimeURL);
  tag.setAttribute("data-gosx-navigation-cues-url", "/gosx/cues.js");
  env.document.head.appendChild(tag);
  runScript(hostCompat, env.context, "host-compat.js");
  runScript(loaderSource, env.context, "navigation-loader.js");
  return {
    env,
    loads: () => env.context.__runtimeLoads || 0,
    shown: (route: string) => !!env.document.getElementById("page" + route),
    async settle() { for (let i = 0; i < 4; i++) await flushAsyncWork(); },
    fire(type: string, target: any, extra: Record<string, any> = {}) {
      const event = { type, target, button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
      env.document.dispatchEvent(event);
      return event;
    },
  };
}

function link(href: string) {
  const anchor = new FakeElement("a", null);
  anchor.setAttribute("href", href);
  return anchor;
}

test("a page with nothing to navigate loads no runtime", async () => {
  const site = page([link("/next")]);
  await site.settle();
  assert.equal(site.loads(), 0);
});

test("the first click loads the runtime once and navigates", async () => {
  const anchor = link("/next");
  const site = page([anchor]);
  const event = site.fire("click", anchor);
  assert.equal(event.defaultPrevented, true);
  await site.settle();
  assert.equal(site.loads(), 1);
  assert.equal(site.shown("/next"), true);
  const runtime = site.env.document.head.childNodes.find((node: any) => node.getAttribute?.("src") === origin + "/gosx/nav.js");
  assert.equal(runtime?.getAttribute("data-gosx-navigation"), "true");
  assert.equal(runtime?.getAttribute("data-gosx-navigation-cues-url"), origin + "/gosx/cues.js", "the runtime finds its companions");
});

test("link intent loads the runtime before the click", async () => {
  const anchor = link("/next");
  const site = page([anchor]);
  site.fire("mouseover", anchor);
  await site.settle();
  assert.equal(site.loads(), 1);
});

test("a modified or opted-out click stays with the browser", async () => {
  const anchor = link("/next");
  const native = link("/next");
  native.setAttribute("data-gosx-native", "");
  const site = page([anchor, native]);
  assert.equal(site.fire("click", anchor, { metaKey: true }).defaultPrevented, false);
  assert.equal(site.fire("click", native).defaultPrevented, false);
  await site.settle();
  assert.equal(site.loads(), 0);
});

test("the first form submit goes through the runtime", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/search");
  const field = new FakeElement("input", null);
  field.setAttribute("name", "q");
  field.value = "go";
  form.appendChild(field);
  const site = page([form]);
  env_formData(site.env, [["q", "go"]]);
  assert.equal(site.fire("submit", form).defaultPrevented, true);
  await site.settle();
  assert.equal(site.loads(), 1);
  assert.equal(site.shown("/search?q=go"), true);
});

test("Back loads the runtime and shows the page at the new URL", async () => {
  const site = page();
  site.env.context.location.href = origin + "/next";
  site.env.context.dispatchEvent({ type: "popstate", state: null });
  await site.settle();
  assert.equal(site.loads(), 1);
  assert.equal(site.shown("/next"), true);
});

test("a relative runtime URL still resolves after the location has moved", async () => {
  const site = page([], "../gosx/nav.js", "/docs/guide/");
  site.env.context.location.href = origin + "/next";
  site.env.context.dispatchEvent({ type: "popstate", state: null });
  await site.settle();
  assert.equal(site.loads(), 1);
});

test("an API call loads the runtime", async () => {
  const site = page();
  await site.env.context.__gosx_page_nav.navigate(origin + "/next");
  await site.settle();
  assert.equal(site.loads(), 1);
  assert.equal(site.shown("/next"), true);
  assert.equal(site.env.context.__gosx.navigation.getState().currentURL, origin + "/next");
});

function env_formData(env: any, entries: string[][]) {
  env.context.FormData = class {
    values: string[][];
    constructor() { this.values = entries.slice(); }
    append(name: string, value: string) { this.values.push([name, value]); }
    get(name: string) { return (this.values.find((entry: string[]) => entry[0] === name) || [])[1] ?? null; }
    entries() { return this.values[Symbol.iterator](); }
    [Symbol.iterator]() { return this.values[Symbol.iterator](); }
    forEach(fn: (value: string, name: string) => void) { for (const [name, value] of this.values) fn(value, name); }
  };
}
