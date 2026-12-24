"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { navigationSource, FakeElement, createContext, runScript, installManualTimers, flushAsyncWork } = require("./runtime-test-harness.ts");

const url = "http://localhost:3000/draft/live.json";
type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type RuntimeTestEnv = import("./runtime-test-harness.ts").RuntimeTestEnv;
type FetchRoute = import("./runtime-test-harness.ts").FetchRoute;

function eventRoot(withSrc: boolean) {
  const root = new FakeElement("div", null);
  root.setAttribute("data-gosx-live-on", "draft:pick draft:clock");
  root.setAttribute("data-gosx-live-mode", "event");
  if (withSrc) root.setAttribute("data-gosx-live-src", url);
  const name = new FakeElement("span", null);
  name.setAttribute("data-gosx-live-bind", "cell.3.4");
  name.textContent = "3.04";
  root.appendChild(name);
  return { root, name };
}
const hubEvent = (env: RuntimeTestEnv, event: string, data: unknown, hubName?: string) =>
  env.document.dispatchEvent({ type: "gosx:hub:event", detail: { hubID: "h", hubName: hubName || "draft-live", event, data } });
async function boot(root: FakeElement, routes?: Record<string, FetchRoute>) {
  const env = createContext({ elements: [root], fetchRoutes: routes || {} });
  installManualTimers(env.context);
  runScript(navigationSource, env.context, "navigation_runtime.js");
  await flushAsyncWork();
  return env;
}

test("event mode applies the hub payload to binds with no fetch and needs no data-gosx-live-src", async () => {
  const { root, name } = eventRoot(false);
  const env = await boot(root);
  hubEvent(env, "draft:pick", { cell: { "3": { "4": "Tee Higgins" } } });
  await flushAsyncWork();
  assert.equal(name.textContent, "Tee Higgins");
  assert.equal(env.fetchCalls.length, 0, "event mode must never fetch on an event");
});

test("event mode ignores an unmatched event and a non-object payload", async () => {
  const { root, name } = eventRoot(false);
  const env = await boot(root);
  hubEvent(env, "draft:seat", { cell: { "3": { "4": "Wrong" } } });
  hubEvent(env, "draft:pick", "not an object");
  await flushAsyncWork();
  assert.equal(name.textContent, "3.04");
});

test("event mode with a src still fetches on window.__gosx.live.refresh", async () => {
  const { root, name } = eventRoot(true);
  const env = await boot(root, { [url]: { text: JSON.stringify({ cell: { "3": { "4": "Repaired" } } }) } });
  assert.equal(env.fetchCalls.length, 0, "no fetch at setup without an interval");
  await env.context.__gosx.live.refresh(root);
  assert.equal(name.textContent, "Repaired");
  assert.equal(env.fetchCalls.filter((call) => call.url === url).length, 1);
});

test("data-gosx-live-hub scopes event mode to one hub; a frame from another hub is ignored", async () => {
  const { root, name } = eventRoot(false);
  root.setAttribute("data-gosx-live-hub", "draft-live");
  const env = await boot(root);
  hubEvent(env, "draft:pick", { cell: { "3": { "4": "Wrong hub" } } }, "chat-hub");
  await flushAsyncWork();
  assert.equal(name.textContent, "3.04", "a frame from a non-matching hub name is ignored");
  hubEvent(env, "draft:pick", { cell: { "3": { "4": "Tee Higgins" } } }, "draft-live");
  await flushAsyncWork();
  assert.equal(name.textContent, "Tee Higgins", "a frame from the matching hub name still applies");
});

test("with no data-gosx-live-hub, a same-named event from any hub applies (shared page-global namespace)", async () => {
  const { root, name } = eventRoot(false);
  const env = await boot(root);
  hubEvent(env, "draft:pick", { cell: { "3": { "4": "Any hub" } } }, "chat-hub");
  await flushAsyncWork();
  assert.equal(name.textContent, "Any hub");
});

test("an invalid data-gosx-live-mode value warns once and behaves as fetch mode", async () => {
  const root = new FakeElement("div", null);
  root.setAttribute("data-gosx-live-src", url);
  root.setAttribute("data-gosx-live-mode", "polling");
  const name = new FakeElement("span", null);
  name.setAttribute("data-gosx-live-bind", "cell.3.4");
  name.textContent = "3.04";
  root.appendChild(name);
  const env = await boot(root, { [url]: { text: JSON.stringify({ cell: { "3": { "4": "Fetched" } } }) } });
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-live-mode/);
  await env.context.__gosx.live.refresh(root);
  assert.equal(name.textContent, "Fetched", "an unrecognized mode value behaves as if the attribute were absent");
});

test("event mode with no data-gosx-live-on warns once", async () => {
  const root = new FakeElement("div", null);
  root.setAttribute("data-gosx-live-mode", "event");
  const env = await boot(root);
  assert.equal(env.consoleLogs.warn.length, 1);
  assert.match(env.consoleLogs.warn[0], /data-gosx-live-on/);
});

test("hub live bindings cannot inject or overwrite reserved dispatch markers", async () => {
  const { root, name } = eventRoot(false);
  const reserved = ["data-gosx-handler", "data-gosx-path", "data-gosx-on-click", "DATA-GOSX-ON-INPUT", "data-gosx-on-"];
  name.setAttribute("data-gosx-live-bind-attr", reserved.map(attr => `${attr}:handler`).concat("data-app-label:label").join(","));
  name.setAttribute("data-gosx-on-click", "real");
  const env = await boot(root);
  hubEvent(env, "draft:pick", { handler: "evil", label: "safe" });
  await flushAsyncWork();
  assert.equal(name.getAttribute("data-gosx-on-click"), "real");
  for (const attr of reserved.filter(attr => attr !== "data-gosx-on-click")) assert.equal(name.getAttribute(attr), null, attr);
  assert.equal(name.getAttribute("data-app-label"), "safe");
});
