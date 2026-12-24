"use strict";
// The on-demand navigation loader: the first click, the first form submit and
// Back must work although the navigation runtime has not loaded yet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { transpileRuntimeSource } = require("./runtime-source.ts");
const {
  navigationSource, FakeElement, createContext, runScript, flushAsyncWork, buildNavigatedDocument,
} = require("./runtime-test-harness.ts");
type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FetchReply = import("./runtime-test-harness.ts").FetchReply;
type RuntimeTestEnv = import("./runtime-test-harness.ts").RuntimeTestEnv;

const hostCompat = transpileRuntimeSource("../runtime/host/compatibility.ts");
const loaderSource = transpileRuntimeSource("../runtime/host/navigation-loader.ts");
const origin = "http://localhost:3000";

function page(elements: FakeElement[] = [], runtimeURL = "/gosx/nav.js", path = "/start") {
  const docs = new Map<string, () => ReturnType<typeof buildNavigatedDocument>>();
  const runtime = { text: "window.__runtimeLoads = (window.__runtimeLoads || 0) + 1;\n" + navigationSource };
  // Scripts load by their absolute URL.
  const routes: Record<string, FetchReply> = { [origin + "/gosx/nav.js"]: runtime, [origin + "/docs/gosx/nav.js"]: runtime };
  for (const route of ["/next", "/search?q=go", "/start"]) routes[origin + route] = { text: route, url: origin + route };
  const env = createContext({ elements, fetchRoutes: routes, parseHTML: (html: string) => docs.get(html)!() });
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
    fire(type: string, target: FakeElement, extra: object = {}) {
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
  const runtime = site.env.document.head.childNodes.find((node): node is FakeElement => node.getAttribute?.("src") === origin + "/gosx/nav.js");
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

// Native and full-runtime submits read the form when it is submitted. The
// loader has to as well: the runtime arrives later.
test("a replayed submit sends what the form held when it was submitted", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/search");
  const field = new FakeElement("input", null);
  field.setAttribute("name", "q");
  field.value = "go";
  form.appendChild(field);
  const site = page([form]);
  const values: [string, string][] = [["q", "go"]];
  env_formData(site.env, values);
  site.fire("submit", form, { submitter: null });
  values[0] = ["q", "edited afterwards"];
  await site.settle();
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

function env_formData(env: RuntimeTestEnv, entries: string[][]) {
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

// The loader writes the current-link markers so that a page linking to itself
// does not fetch the runtime for them. The rule is the runtime's own.
function markedLinks(path: string) {
  const specs: Record<string, string>[] = [
    { href: path, "data-gosx-link": "" }, { href: path.replace(/\/$/, "") || "/" }, { href: path + "/" },
    { href: "/" }, { href: "/docs" }, { href: "/docs/" }, { href: "/docs/guide" }, { href: "/docs/guide?tab=1" },
    { href: "/doc" }, { href: "/other" }, { href: "#part" }, { href: path, target: "_blank" }, { href: path, "data-gosx-native": "" },
    { href: path, "data-gosx-link-current": "none" }, { href: "/other", "data-gosx-link-current-policy": "page" },
    { href: path, "aria-current": "step" }, { href: "https://elsewhere.example/docs" }, { href: path, download: "" },
  ];
  return specs.map((spec) => {
    const anchor = new FakeElement("a", null);
    for (const [name, value] of Object.entries(spec)) anchor.setAttribute(name, value);
    return anchor;
  });
}

for (const path of ["/", "/docs/guide", "/docs/guide/"]) {
  test("a page at " + path + " marks its current links like the runtime, and loads nothing", async () => {
    const attributes = (anchors: FakeElement[]) => anchors.map((anchor) => Array.from(anchor.attributes.entries()).sort());
    const withLoader = markedLinks(path);
    const site = page(withLoader, "/gosx/nav.js", path);
    await site.settle();
    assert.equal(site.loads(), 0);

    const withRuntime = markedLinks(path);
    const env = createContext({ elements: withRuntime });
    env.context.location.href = origin + path;
    runScript(hostCompat, env.context, "host-compat.js");
    runScript(navigationSource, env.context, "navigation_runtime.js");
    await flushAsyncWork();
    assert.deepEqual(attributes(withLoader), attributes(withRuntime));
    assert.equal(site.env.document.body.getAttribute("data-gosx-navigation-current-path"),
      env.document.body.getAttribute("data-gosx-navigation-current-path"));
  });
}

// When the runtime cannot be fetched the browser submits the form itself, with
// the button the visitor clicked: its name, value and formaction still count.
test("a submit the runtime cannot take over goes back to the browser with its button", async () => {
  const form = new FakeElement("form", null);
  form.setAttribute("data-gosx-form", "");
  form.setAttribute("method", "post");
  form.setAttribute("action", "/items/7/save");
  const button = new FakeElement("button", null);
  button.setAttribute("name", "op");
  button.setAttribute("value", "delete");
  button.setAttribute("formaction", "/items/7/delete");
  form.appendChild(button);
  const site = page([form], "/gosx/missing.js");
  const native: { submitter?: FakeElement | null; prevented: boolean }[] = [];
  form.requestSubmit = (submitter?: FakeElement | null) => {
    // The browser raises submit again; the loader must let this one through.
    const again = site.fire("submit", form, { submitter });
    native.push({ submitter, prevented: again.defaultPrevented });
  };
  site.fire("submit", form, { submitter: button });
  await site.settle();
  assert.equal(native.length, 1);
  assert.equal(native[0].submitter, button);
  assert.equal(native[0].prevented, false);
  assert.equal(form.submitCalls.length, 0, "form.submit() would drop the button");
  assert.equal(form.hasAttribute("data-gosx-native"), false, "the opt-out is only for the fallback");
});
