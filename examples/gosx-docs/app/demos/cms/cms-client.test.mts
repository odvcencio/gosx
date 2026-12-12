import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../../../public/cms-client.js", import.meta.url), "utf8");

function makeElement() {
  const el: any = {
    attrs: {} as Record<string, string>,
    listeners: {} as Record<string, Function>,
    children: [] as any[],
    value: "",
    hidden: false,
    disabled: false,
    textContent: "",
    classList: { add() {}, remove() {} },
    style: {},
    setAttribute(name: string, value: string) { this.attrs[name] = value; },
    getAttribute(name: string) { return name in this.attrs ? this.attrs[name] : null; },
    hasAttribute() { return false; },
    removeAttribute(name: string) { delete this.attrs[name]; },
    addEventListener(name: string, fn: Function) { this.listeners[name] = fn; },
    removeEventListener() {},
    appendChild(child: any) { this.children.push(child); return child; },
    querySelector() { return makeElement(); },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
  };
  return el;
}

function field(role: string, value: string) {
  const el = makeElement();
  el.attrs["data-preview-field"] = role;
  el.value = value;
  return el;
}

function fixture(initialBlockCount = 1) {
  const title = field("title", "A|subtitle=B");
  const subtitle = field("subtitle", "C");
  const block = makeElement();
  block.attrs["data-block-kind"] = "hero";
  block.attrs["data-block-index"] = "0";
  block.querySelectorAll = (sel: string) => sel === "[data-preview-field]" ? [title, subtitle] : [];

  const blockList = makeElement();
  blockList.querySelectorAll = (sel: string) => {
    if (sel === "[data-block-index]") return new Array(initialBlockCount).fill(0);
    if (sel === "[data-block-kind]") return [block];
    return [];
  };

  const form = makeElement();
  form.elements = { csrf_token: { value: "tok" } };
  form.action = "/demos/cms";
  form.method = "post";
  const blockCountInput = makeElement();
  const unsavedBadge = makeElement();
  const palette = makeElement();
  const byId: Record<string, any> = {
    "cms-content-form": form,
    "cms-block-list": blockList,
    "cms-preview-canvas": makeElement(),
    "cms-block-count": blockCountInput,
    "cms-block-total": makeElement(),
    "cms-unsaved-badge": unsavedBadge,
    "cms-palette-list": palette,
  };
  const document: any = {
    readyState: "complete",
    getElementById(id: string) { return byId[id] || makeElement(); },
    createElement() { return makeElement(); },
    createTextNode(text: string) { return { textContent: text }; },
    addEventListener() {},
  };
  document.getElementById = (id: string) => byId[id] || makeElement();

  vm.runInNewContext(source, {
    document,
    window: {},
    requestAnimationFrame: (fn: Function) => fn(),
    URLSearchParams,
    FormData: class {},
    console,
  });

  const input = () => {
    const fakeField: any = {
      getAttribute: (n: string) => n === "data-preview-field" ? "title" : null,
      hasAttribute: () => false,
      closest: () => ({ getAttribute: () => "0" }),
      value: "x",
    };
    form.listeners["input"]({ target: fakeField });
  };
  return { blockList, unsavedBadge, title, subtitle, input, palette, blockCountInput };
}

test("separator text moving between fields still marks the draft unsaved", () => {
  const f = fixture();
  assert.equal(f.unsavedBadge.hidden, true, "baseline draft is saved");
  f.title.value = "A";
  f.subtitle.value = "B|subtitle=C";
  f.input();
  assert.equal(f.unsavedBadge.hidden, false, "draft with moved separator text shows unsaved badge");
});

test("palette refuses to add blocks beyond the 60-block cap", () => {
  const f = fixture(60);
  const card: any = {
    disabled: false,
    getAttribute: (n: string) => n === "data-block-kind" ? "hero" : null,
    closest: () => card,
  };
  const before = f.blockList.children.length;
  f.palette.listeners["click"]({ target: card });
  assert.equal(f.blockList.children.length, before, "no block appended at the cap");
});
