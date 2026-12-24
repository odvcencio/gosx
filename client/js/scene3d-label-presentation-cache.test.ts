"use strict";

const { sceneFactoryProbe } = require("./scene3d-test-source.ts");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  bootstrapRuntimeSource, createContext, freshFeatureBundleSource, runScript, FakeElement,
} = require("./runtime-test-harness.ts");
const fs = require("node:fs");
const path = require("node:path");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
interface TextLayoutRuntime { applyTextLayoutPresentation(...args: unknown[]): void }
interface LabelProbe {
  render(element: FakeElement, label: object, layoutKey: string, layout: object, metrics: object, box: object, hidden: boolean, occluded: boolean): void;
  key(label: object): string;
  box(label: object, layout: object): { totalWidth: number; totalHeight: number };
}

// labelProbe loads the overlay module and returns three of its functions.
function labelProbe(patch?: (runtime: TextLayoutRuntime) => void): LabelProbe {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  patch?.(env.context.__gosx_runtime_api);
  const source = freshFeatureBundleSource("scene3d").replace(
    "window.__gosx_scene3d_available = true;",
    "window.__initOverlay = sceneOverlayAPI; window.__gosx_scene3d_available = true;",
  );
  runScript(source, env.context, "bootstrap-feature-scene3d.js");
  const probe = sceneFactoryProbe("../runtime/scene3d/overlay-dom.ts", "createSceneOverlayDom",
    "window.__labelPresentationTest = { render: renderSceneLabelElement, key: sceneLabelLayoutKey, box: sceneLabelBoxMetrics };", null);
  runScript(probe, env.context, "overlay-dom.js");
  env.context.__initOverlay();
  return env.context.__labelPresentationTest;
}

test("moving labels retain text presentation while appearance and layout changes stay live", () => {
  let presentations = 0;
  const api = labelProbe((runtime) => {
    const original = runtime.applyTextLayoutPresentation;
    runtime.applyTextLayoutPresentation = (...args: unknown[]) => {
      presentations += 1;
      return original(...args);
    };
  });
  const element = new FakeElement("div", null);
  const label: { text: string; font: string; [field: string]: unknown } = { id: "turn", text: "Your turn", font: "600 13px system-ui", maxWidth: 180, color: "#ffffff" };
  const layout = { lines: [{ text: label.text }], maxLineWidth: 64, height: 18, truncated: false };
  const metrics = { totalWidth: 84, totalHeight: 34, maxTotalWidth: 200 };
  const render = (x: number, hidden = false) => api.render(element, label, api.key(label), layout, metrics,
    { anchor: { x, y: 40 } }, hidden, false);
  render(20);
  assert.equal(presentations, 1);
  const line = element.children[0];
  label.color = "#ffd080";
  label.className = "active-turn";
  label.priority = 4;
  render(30, true);
  render(40);
  assert.equal(presentations, 1, "position and appearance changes do not reapply text layout");
  assert.equal(element.children[0], line, "moving text retains its DOM line");
  assert.equal(element.style["--gosx-scene-label-left"], "40px");
  assert.equal(element.style["--gosx-scene-label-color"], "#ffd080");
  assert.equal(element.getAttribute("class"), "gosx-scene-label active-turn");
  assert.equal(element.getAttribute("data-gosx-scene-label-visibility"), "visible");
  label.text = "Partner's turn";
  label.font = "700 16px system-ui";
  label.textAlign = "right";
  layout.lines = [{ text: label.text }];
  render(40);
  assert.equal(presentations, 2, "a new text/font/alignment layout reapplies presentation");
  assert.equal(element.children[0].textContent, label.text);
  assert.equal(element.style["--gosx-scene-label-font"], label.font);
});

test("the box of a label leaves its text the width that it was laid out for", () => {
  const css = fs.readFileSync(path.join(__dirname, "bootstrap-src/01-textlayout-engine.ts"), "utf8");
  const rule = /'\[data-gosx-scene-label\] \{',([\s\S]*?)'\}',/.exec(css)?.[1] ?? "";
  const [, padY, padX] = /padding: (\d+)px (\d+)px;/.exec(rule) ?? [];
  const [, border] = /border: (\d+)px solid/.exec(rule) ?? [];
  assert.ok(padX && padY && border && rule.includes("box-sizing: border-box"), "the style of a label has moved");
  const box = labelProbe().box({ maxWidth: 180, lineHeight: 18 }, { maxLineWidth: 63.2, height: 36 });
  assert.equal(box.totalWidth - 2 * (Number(padX) + Number(border)), 64);
  assert.equal(box.totalHeight - 2 * (Number(padY) + Number(border)), 36);
});
