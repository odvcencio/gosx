import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readBuilt } from "./built-runtime.mts";
import type { RuntimeTestEnv, RuntimeTestOptions } from "./runtime-test-harness.ts";
const require = createRequire(import.meta.url);
const { bootstrapRuntimeSource, createContext, runScript, flushAsyncWork, FakeElement } = require("./runtime-test-harness.ts");
const here = path.dirname(fileURLToPath(import.meta.url));
const workbenchSource = readBuilt("bootstrap-feature-workbench.js");
export const WORKBENCH_URL = "/hashed/bootstrap-feature-workbench.abcd1234.js";
export { FakeElement, flushAsyncWork };

type WorkbenchElement = InstanceType<typeof FakeElement>;
interface WorkbenchPage extends Pick<RuntimeTestOptions, "elements" | "fetchRoutes" | "manifest"> {
  contract?: Record<string, unknown>;
  platform?: string;
}
interface KeyFields {
  key: string; code?: string;
  ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean;
  target?: WorkbenchElement;
  defaultPrevented?: boolean; __gosx_stop_island_fanout?: boolean;
}
type CommandEvent = { detail: { id: string; at: number } };
type CommandFailure = { detail: { id: string; reason: string } };
type Disclosure = [change: string, panel: WorkbenchElement];

export function contractElement(assets: Record<string, unknown>) {
  const el = new FakeElement("script", null);
  el.id = "gosx-document";
  el.textContent = JSON.stringify({ version: 1, assets: { bootstrapMode: "full", manifest: true, ...assets } });
  return el;
}

export function bootWorkbench(extra: WorkbenchPage = {}) {
  const env = createContext({
    elements: [contractElement({ bootstrapFeatureWorkbenchPath: WORKBENCH_URL, ...(extra.contract || {}) }), ...(extra.elements || [])],
    fetchRoutes: { [WORKBENCH_URL]: { text: workbenchSource }, ...(extra.fetchRoutes || {}) },
    manifest: { features: ["workbench"], commands: [], ...(extra.manifest || {}) },
  });
  if (extra.platform) env.context.navigator.platform = extra.platform;
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  return env;
}

export function keydown(env: RuntimeTestEnv, fields: KeyFields) {
  const event = { type: "keydown", target: env.document, prevented: false,
    preventDefault() { this.prevented = true; }, stopPropagation() {}, ...fields };
  env.document.dispatchEvent(event);
  return event;
}

export const cmds = [
  { id: "edit.undo", title: "Undo", keys: ["Mod+Z"], action: { signal: "$edit", value: "undo" } },
  { id: "edit.redo", title: "Redo", keys: ["Mod+Shift+Z"], action: { signal: "$edit", value: "redo" } },
  { id: "transport.play", title: "Play", keys: ["Space"], when: { "$view": "arrange" }, action: { signal: "$transport", value: "toggle" } },
  { id: "transport.resume", title: "Resume", keys: ["Shift+Space"], action: { signal: "$transport", value: "resume" } },
  { id: "zoom.in", title: "Zoom in", keys: ["Plus"], action: { signal: "$zoom", value: 1 } },
  { id: "clip.consolidate", title: "Consolidate", keys: ["Mod+J"], reserved: true },
  { id: "edit.type", title: "Type", keys: ["Mod+T"], allowEditable: true, action: { signal: "$edit", value: "type" } },
];

export function subscribe<Value = unknown>(env: RuntimeTestEnv, name: string) {
  const seen: Value[] = [];
  env.context.__gosx_subscribe_shared_signal(name, (v: Value) => seen.push(v), { immediate: false });
  return seen;
}

test("workbench loads through the hashed contract and installs the commands API", async () => {
  const env = bootWorkbench();
  await flushAsyncWork();
  assert.deepEqual(env.fetchCalls.map(c => String(c.url)), [WORKBENCH_URL]);
  assert.equal(env.context.__gosx.workbench.version, 1);
  for (const key of ["list", "run", "available", "platformMod", "chord"]) {
    assert.equal(typeof env.context.__gosx.commands[key], "function", key);
  }
  assert.equal(env.context.__gosx.ready, true);
});

test("exact chords, symbol Shift, When, and reserved commands dispatch once", async () => {
  const env = bootWorkbench({ manifest: { commands: cmds }, platform: "Win32" });
  await flushAsyncWork();
  const edits = subscribe(env, "$edit"), transport = subscribe(env, "$transport"), zoom = subscribe(env, "$zoom");
  const fired: string[] = [], unavailable: string[] = [];
  env.document.addEventListener("gosx:command", (e: CommandEvent) => { fired.push(e.detail.id); assert.equal(typeof e.detail.at, "number"); });
  env.document.addEventListener("gosx:command:unavailable", (e: CommandEvent) => unavailable.push(e.detail.id));
  assert.equal(keydown(env, { key: "z", ctrlKey: true }).prevented, true);
  keydown(env, { key: "z", ctrlKey: true, shiftKey: true });
  assert.deepEqual(edits, ["undo", "redo"]);
  for (const fields of [{ key: "z", metaKey: true }, { key: "z", ctrlKey: true, altKey: true }, { key: "z", ctrlKey: true, metaKey: true }]) {
    assert.equal(keydown(env, fields).prevented, false);
  }
  assert.equal(keydown(env, { key: " " }).prevented, false);
  env.context.__gosx.workbench.debug.setSignal("$view", "arrange");
  keydown(env, { key: " " });
  keydown(env, { key: " ", shiftKey: true });
  assert.deepEqual(transport, ["toggle", "resume"]);
  keydown(env, { key: "+", shiftKey: true, code: "Equal" });
  assert.deepEqual(zoom, [1]);
  assert.equal(keydown(env, { key: "j", ctrlKey: true }).prevented, true);
  assert.deepEqual(unavailable, ["clip.consolidate"]);
  assert.deepEqual(fired, ["edit.undo", "edit.redo", "transport.play", "transport.resume", "zoom.in"]);
  assert.equal(env.context.__gosx.commands.available("clip.consolidate"), false);
  assert.equal(env.context.__gosx.commands.run("clip.consolidate"), false);
  assert.equal(env.context.__gosx.commands.available("missing"), false);
});

test("Mod follows macOS and userAgentData takes precedence", async () => {
  const env = bootWorkbench({ manifest: { commands: cmds }, platform: "MacIntel" });
  await flushAsyncWork();
  const edits = subscribe(env, "$edit");
  keydown(env, { key: "z", metaKey: true });
  keydown(env, { key: "z", ctrlKey: true });
  assert.deepEqual(edits, ["undo"]);
  assert.equal(env.context.__gosx.commands.platformMod(), "meta");
  const phone = bootWorkbench({ manifest: { commands: cmds }, platform: "Win32" });
  phone.context.navigator.userAgentData = { platform: "iPad" };
  await flushAsyncWork();
  assert.equal(phone.context.__gosx.commands.platformMod(), "meta");
});

test("editable targets and already handled events preserve their keys", async () => {
  const env = bootWorkbench({ manifest: { commands: cmds }, platform: "Win32" });
  await flushAsyncWork();
  const edits = subscribe(env, "$edit");
  for (const tag of ["input", "textarea", "select", "div"]) {
    const target = new FakeElement(tag, null);
    if (tag === "div") target.setAttribute("contenteditable", "true");
    assert.equal(keydown(env, { key: "z", ctrlKey: true, target }).prevented, false);
    keydown(env, { key: "t", ctrlKey: true, target });
  }
  for (const fields of [{ defaultPrevented: true }, { __gosx_stop_island_fanout: true }]) {
    assert.equal(keydown(env, { key: "z", ctrlKey: true, ...fields }).prevented, false);
  }
  assert.deepEqual(edits, ["type", "type", "type", "type"]);
});

test("buttons narrow Mod ARIA shortcuts and reserved buttons stay disabled", async () => {
  const button = new FakeElement("button", null), reserved = new FakeElement("button", null);
  button.setAttribute("data-gosx-command", "edit.undo");
  button.setAttribute("aria-keyshortcuts", "Control+Z Meta+Z");
  reserved.setAttribute("data-gosx-command", "clip.consolidate");
  const child = new FakeElement("span", null);
  button.appendChild(child);
  const env = bootWorkbench({ elements: [button, reserved], manifest: { commands: cmds }, platform: "MacIntel" });
  await flushAsyncWork();
  assert.equal(button.getAttribute("aria-keyshortcuts"), "Meta+Z");
  assert.equal(reserved.getAttribute("aria-disabled"), "true");
  const edits = subscribe(env, "$edit");
  env.document.dispatchEvent({ type: "click", target: child, preventDefault() {} });
  env.document.dispatchEvent({ type: "click", target: reserved, preventDefault() {} });
  assert.deepEqual(edits, ["undo"]);
});

test("programmatic commands use deep When equality, defaults, and disclosures", async () => {
  const panel = new FakeElement("div", null);
  panel.id = "panel";
  const conditional = { id: "panel.open", title: "Open", group: "Panels", keys: ["Option+F9"], when: { "$state": { selected: [1, 2] } }, action: { signal: "$intent", open: "#panel" } };
  const env = bootWorkbench({ elements: [panel], manifest: { commands: [conditional, { id: "panel.close", title: "Close", action: { close: "#panel" } }] } });
  await flushAsyncWork();
  const api = env.context.__gosx.commands, intents = subscribe<{ id: string; at: number }>(env, "$intent"), calls: Disclosure[] = [];
  env.context.__gosx.disclosure = { open: (el: WorkbenchElement) => calls.push(["open", el]), close: (el: WorkbenchElement) => calls.push(["close", el]) };
  assert.equal(api.run("panel.open"), false);
  env.context.__gosx.workbench.debug.setSignal("$state", { selected: [1, 2] });
  assert.equal(api.available("panel.open"), true);
  assert.equal(api.list()[0].group, "Panels");
  assert.equal(api.list()[0].available, true);
  assert.equal(keydown(env, { key: "F9", altKey: true }).prevented, true);
  assert.equal(intents[0].id, "panel.open");
  assert.equal(typeof intents[0].at, "number");
  assert.equal(api.run("panel.close"), true);
  assert.deepEqual(calls, [["open", panel], ["close", panel]]);
});

test("page disposal removes command listeners and rebinding does not duplicate them", async () => {
  const env = bootWorkbench({ manifest: { commands: cmds }, platform: "Win32" });
  await flushAsyncWork();
  const edits = subscribe(env, "$edit");
  await env.context.__gosx_dispose_page();
  assert.equal(env.context.__gosx.commands.list().length, 0);
  assert.equal(keydown(env, { key: "z", ctrlKey: true }).prevented, false);
  await env.context.__gosx_bootstrap_page();
  await flushAsyncWork();
  keydown(env, { key: "z", ctrlKey: true });
  assert.deepEqual(edits, ["undo"]);
});

test("browser chord grammar mirrors the Go grammar", async () => {
  const env = bootWorkbench({ platform: "Win32" });
  await flushAsyncWork();
  const parse = env.context.__gosx.workbench.debug.parseChord;
  for (const [text, key] of [["Mod+Z", "z"], ["Cmd+K", "k"], ["Plus", "+"], ["Shift+Space", " "], ["Control+Up", "ArrowUp"], ["F9", "F9"], ["Shift+É", "é"]]) {
    assert.equal(parse(text).key, key, text);
  }
  for (const text of ["", "Mod", "Mod+", "Ctrl+Mod+Z", "Meta+Mod+Z", "Laser+Z", "Z+Mod", "Ctrl++", "Fno", "Shift+word"]) {
    assert.equal(parse(text), null, text);
  }
});

test("submit actions call requestSubmit on a form or on a button's form", async () => {
  const form = new FakeElement("form", null), button = new FakeElement("button", null);
  form.id = "undo-form"; button.id = "undo-button"; button.form = form; button.type = "submit";
  const calls: (WorkbenchElement | string | null)[] = [];
  form.requestSubmit = (submitter) => calls.push(submitter === undefined ? "form" : submitter);
  const manifest = { commands: [
    { id: "edit.undo", title: "Undo", keys: ["Mod+Z"], action: { submit: "#undo-form" } },
    { id: "edit.redo", title: "Redo", action: { submit: "#undo-button" } },
    { id: "edit.gone", title: "Gone", action: { submit: "#nothing" } },
  ] };
  const env = bootWorkbench({ elements: [form, button], manifest, platform: "Win32" });
  await flushAsyncWork();
  const api = env.context.__gosx.commands;
  const seen: string[] = [], errors: CommandFailure["detail"][] = [];
  env.document.addEventListener("gosx:command", (e: CommandEvent) => seen.push(e.detail.id));
  env.document.addEventListener("gosx:command:error", (e: CommandFailure) => errors.push(e.detail));
  assert.equal(keydown(env, { key: "z", ctrlKey: true }).prevented, true);
  assert.deepEqual(calls, ["form"]);
  assert.deepEqual(seen, ["edit.undo"]);
  assert.equal(api.run("edit.redo"), true);
  assert.deepEqual(calls, ["form", button]);
  assert.doesNotThrow(() => api.run("edit.gone"));
  assert.equal(calls.length, 2);
  assert.equal(JSON.stringify(errors), JSON.stringify([{ id: "edit.gone", reason: "submit-target" }]));
  assert.deepEqual(seen, ["edit.undo", "edit.redo", "edit.gone"]);
  assert.equal(api.list()[0].submit, "#undo-form");
});

test("submit actions accept only forms and real submitters", async () => {
  const form = new FakeElement("form", null);
  form.id = "f";
  const calls: string[] = [];
  form.requestSubmit = (submitter?: WorkbenchElement) => calls.push(submitter === undefined ? "form" : submitter.id);
  const make = (tag: string, id: string, type: string) => { const el = new FakeElement(tag, null); el.id = id; el.type = type; el.form = form; return el; };
  // The DOM reports type "submit" for a button with no or an invalid type attribute.
  const els = [
    make("input", "text", "text"), make("button", "plain", "button"), make("input", "check", "checkbox"),
    make("button", "default", "submit"), make("input", "sub", "submit"), make("input", "img", "image"),
  ];
  const commands = [["f", "#f"], ...els.map(e => [e.id, "#" + e.id])].map(([id, submit]) => ({ id: "c." + id, title: id, action: { submit } }));
  const env = bootWorkbench({ elements: [form, ...els], manifest: { commands } });
  await flushAsyncWork();
  const api = env.context.__gosx.commands, errors: string[] = [];
  env.document.addEventListener("gosx:command:error", (e: CommandFailure) => errors.push(e.detail.id + ":" + e.detail.reason));
  for (const id of ["text", "plain", "check"]) assert.doesNotThrow(() => api.run("c." + id));
  assert.deepEqual(errors, ["c.text:submit-target", "c.plain:submit-target", "c.check:submit-target"]);
  assert.deepEqual(calls, []);
  for (const id of ["f", "default", "sub", "img"]) api.run("c." + id);
  assert.deepEqual(calls, ["form", "default", "sub", "img"]);
  form.requestSubmit = () => { throw new Error("disabled"); };
  assert.doesNotThrow(() => api.run("c.default"));
  assert.doesNotThrow(() => api.run("c.f"));
  assert.deepEqual(errors.slice(3), ["c.default:submit-failed", "c.f:submit-failed"]);
});
