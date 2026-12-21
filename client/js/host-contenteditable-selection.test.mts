import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { FakeElement, FakeText, HTML_NS, makeDocument, patchAuthoritySource } from "./patch-test-dom.mts";

test("patching contenteditable restores selection node paths and offsets", () => {
  const doc = makeDocument();
  const selection = {
    anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0,
    setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset) {
      Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset });
    },
  };
  doc.getSelection = () => selection;
  const sandbox = {
    document: doc, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_FRAGMENT_NODE: 11 },
    Map, Set, Array, Math, JSON, String, Number, parseInt, isNaN,
    getSelection: () => selection, console: { warn() {}, error() {} },
  };
  sandbox.window = sandbox;
  new vm.Script(patchAuthoritySource).runInContext(vm.createContext(sandbox));

  const wrapper = new FakeElement(HTML_NS, "div", doc);
  wrapper.id = "island";
  doc.register(wrapper);
  const root = new FakeElement(HTML_NS, "div", doc);
  wrapper.appendChild(root);
  const editable = doc.createElement("div");
  editable.setAttribute("contenteditable", "true");
  editable.isContentEditable = true;
  editable.focus = () => { doc.activeElement = editable; };
  const oldText = new FakeText("old");
  const nextText = new FakeText("next");
  editable.appendChild(oldText);
  editable.appendChild(nextText);
  root.appendChild(editable);
  editable.focus();
  Object.assign(selection, { anchorNode: oldText, anchorOffset: 1, focusNode: nextText, focusOffset: 2 });

  sandbox.__gosx_apply_patches("island", JSON.stringify([
    { kind: 5, path: "0/0" },
    { kind: 4, path: "0", text: "fresh", children: [0] },
  ]));

  assert.equal(selection.anchorNode, editable.childNodes[0]);
  assert.equal(selection.anchorNode.data, "fresh");
  assert.equal(selection.anchorOffset, 1);
  assert.equal(selection.focusNode, editable.childNodes[1]);
  assert.equal(selection.focusNode.data, "next");
  assert.equal(selection.focusOffset, 2);
});
