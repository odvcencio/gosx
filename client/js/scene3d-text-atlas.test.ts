"use strict";
// text-atlas.ts draws Props.TextAtlases with the canvas 2D API and resolves
// "gosx-text-atlas:" texture URLs to the drawn image for both renderers. It
// ships in an opt-in chunk; optional-chunks.ts holds the base-side shims.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { transpileScene3DSource } = require("./scene3d-test-source.ts");

type DrawCall =
  | [name: "clearRect" | "fillRect", ...rect: number[]]
  | [name: "fillText", text: string, x: number, y: number, font: string, fillStyle?: string]
  | [name: "strokeText", text: string, x: number, y: number, lineWidth?: number, strokeStyle?: string];
interface AtlasContext {
  ops: DrawCall[]; font: string; fillStyle?: string; strokeStyle?: string; lineWidth?: number;
  clearRect(...rect: number[]): void; fillRect(...rect: number[]): void; measureText(text: string): { width: number };
  fillText(text: string, x: number, y: number): void; strokeText(text: string, x: number, y: number): void;
}
// The atlas code sets the canvas size.
interface AtlasCanvas { ctx: AtlasContext; width?: number; height?: number; getContext(kind: string): AtlasContext | null; toDataURL(type: string): string }
interface AtlasAPI {
  register(specs: object[] | null, mount?: object): void; release(mount: object): void;
  url(texture: string): string; canvas(texture: string): AtlasCanvas | null;
}

function transpile(file: string) {
  return transpileScene3DSource("../runtime/scene3d/" + file);
}
const code = transpile("text-atlas.ts");
const shimCode = transpile("optional-chunks.ts");

function load(): { api: AtlasAPI; window: object; canvases: AtlasCanvas[] } {
  const canvases: AtlasCanvas[] = [];
  const document = { createElement(tag: string) {
    assert.equal(tag, "canvas");
    const ops: DrawCall[] = [];
    const ctx: AtlasContext = {
      ops, font: "",
      clearRect(...a) { ops.push(["clearRect", ...a]); },
      fillRect(...a) { ops.push(["fillRect", ...a]); },
      // Each character is as wide as 0.6 of the font size.
      measureText(text) { const size = Number(/(\d+(\.\d+)?)px/.exec(this.font)![1]); return { width: text.length * size * 0.6 }; },
      fillText(text, x, y) { ops.push(["fillText", text, x, y, this.font, this.fillStyle]); },
      strokeText(text, x, y) { ops.push(["strokeText", text, x, y, this.lineWidth, this.strokeStyle]); },
    };
    const canvas: AtlasCanvas = { ctx, getContext: kind => (kind === "2d" ? ctx : null), toDataURL: type => "data:" + type + ";base64,ATLAS" + canvases.length };
    canvases.push(canvas);
    return canvas;
  } };
  const window: import("node:vm").Context = {};
  const context = vm.createContext({ window, document });
  vm.runInContext(code, context);
  return { api: window.__gosx_scene3d_text_atlas_api, window, canvases };
}

const spec = {
  id: "numbers", texture: "gosx-text-atlas:numbers#00ff", labels: ["7", "", "1234567890"],
  cellWidth: 100, cellHeight: 50, columns: 2, font: "sans-serif", weight: "700", color: "#ffffff",
  outlineColor: "#000000", outlineWidth: 2, padding: 0.1,
};

test("atlases draw once, skip blank cells and shrink long labels to fit", () => {
  const h = load();
  h.api.register([spec]);
  h.api.register([spec]);
  assert.equal(h.canvases.length, 1, "one draw per texture URL");
  const canvas = h.canvases[0];
  assert.equal(canvas.width, 200);
  assert.equal(canvas.height, 100, "three labels in two columns make two rows");
  const fills = canvas.ctx.ops.filter(op => op[0] === "fillText");
  assert.deepEqual(fills.map(op => op[1]), ["7", "1234567890"], "the blank label is not drawn");
  // Label 0 sits at the center of cell (0,0); label 2 at the center of cell (0,1).
  assert.deepEqual(fills.map(op => [op[2], op[3]]), [[50, 25], [50, 75]]);
  // "7" keeps the padded cell height as its size; the long label shrinks to the padded width minus the outline.
  assert.match(fills[0][4], /^700 40px sans-serif$/);
  const longSize = Number(/(\d+(\.\d+)?)px/.exec(fills[1][4])![1]);
  assert.ok(Math.abs(longSize * 0.6 * 10 - (100 * 0.8 - 4)) < 1e-6, "long label width " + longSize * 6);
  assert.equal(canvas.ctx.ops.filter(op => op[0] === "strokeText").length, 2, "outlined labels get a stroke");
});

test("a background fills each labeled cell inside a transparent margin", () => {
  const h = load();
  h.api.register([Object.assign({}, spec, { texture: "gosx-text-atlas:plates#01", background: "#f2d14b" })]);
  const rects = h.canvases[0].ctx.ops.filter(op => op[0] === "fillRect");
  // Cells are 100x50, so the margin is floor(50 / 12) = 4 px; the blank
  // label 1 gets no fill, so filtering cannot bleed a fill into it.
  assert.deepEqual(rects.map(op => op.slice(1)), [[4, 4, 92, 42], [4, 54, 92, 42]]);
});

test("atlas URLs resolve to the drawn image and other URLs pass through", () => {
  const h = load();
  assert.equal(h.api.url(spec.texture), "", "an atlas not drawn yet resolves to no image, so nothing fetches the scheme URL");
  h.api.register([spec]);
  assert.equal(h.api.url(spec.texture), "data:image/png;base64,ATLAS1");
  assert.equal(h.api.url("/textures/wood.png"), "/textures/wood.png");
  assert.equal(h.api.canvas(spec.texture), h.canvases[0], "the canvas stays available for a direct upload");
  // A new label set is a new URL and a new drawing.
  h.api.register([Object.assign({}, spec, { texture: "gosx-text-atlas:numbers#0100", labels: ["8"] })]);
  assert.equal(h.canvases.length, 2);
  h.api.register(null);
});

// The base chunk keeps only optional-chunks.ts: it loads the text atlas chunk
// when a later prop update brings atlases, resolves atlas URLs through the
// chunk once it is there, and delegates warm-up frames to the warm-up chunk.
test("base shims load the opt-in chunks and delegate to them", async () => {
  const loads: [kind: string, key: string, fallback: string][] = [];
  const events: string[] = [];
  const window: import("node:vm").Context = { __gosx_scene3d_api: {} };
  const helpers = { applyScenePostUniformsCommand() {}, sceneObjectMaterialProfile() {}, sceneWorldObjectRenderPass() {}, scenePBRObjectRenderPass() {} };
  const context = vm.createContext(Object.assign({ window, CustomEvent: class { declare type: string; constructor(type: string) { this.type = type; } },
    ensureSceneGatedFeatureLoaded(kind: string, key: string, fallback: string) { loads.push([kind, key, fallback]); return Promise.resolve({}); } }, helpers));
  vm.runInContext(shimCode + "\n;globalThis.__s = { sceneTextAtlasURL, sceneRegisterTextAtlases, sceneShaderWarmupFrame, sceneShaderWarmupSettle };", context);
  const s = context.__s;
  const mount = { dispatchEvent(event: { type: string }) { events.push(event.type); } };
  assert.equal(s.sceneTextAtlasURL(spec.texture), "", "no chunk yet: no image");
  assert.equal(s.sceneTextAtlasURL("/a.png"), "/a.png");
  s.sceneRegisterTextAtlases({}, mount);
  assert.equal(loads.length, 0, "a scene without atlases loads nothing");
  s.sceneRegisterTextAtlases({ textAtlases: [spec] }, mount);
  assert.deepEqual(loads, [["text-atlas", "gosxScene3dTextAtlasUrl", ""]]);
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(events, ["gosx:scene3d:program-ready"], "the mount redraws when the chunk lands");
  const registered: object[][] = [];
  window.__gosx_scene3d_text_atlas_api = { register: (list: object[]) => registered.push(list), url: () => "data:x" };
  s.sceneRegisterTextAtlases({ textAtlases: [spec] }, mount);
  assert.deepEqual(registered, [[spec]]);
  assert.equal(s.sceneTextAtlasURL(spec.texture), "data:x");
  assert.equal(window.__gosx_scene3d_api.sceneTextAtlasURL, s.sceneTextAtlasURL, "renderer chunks import the resolver from the scene API");
  assert.equal(s.sceneShaderWarmupFrame({}, { shaderWarmup: {} }, {}), null, "no warm-up chunk: no warm-up bundle");
  assert.equal(s.sceneShaderWarmupSettle({ warmup: {} }, "pending"), "pending");
  window.__gosx_scene3d_warmup_api = { frame: (_m: object, _p: object, _r: object, profile: () => void) => (profile === helpers.sceneObjectMaterialProfile ? "bundle" : "no profile"), settle: (_meta: object, outcome: string) => outcome + "!" };
  assert.equal(s.sceneShaderWarmupFrame({}, {}, {}), null, "a scene without Props.shaderWarmup pays one property read");
  assert.equal(s.sceneShaderWarmupFrame({}, { shaderWarmup: {} }, {}), "bundle");
  assert.equal(s.sceneShaderWarmupSettle({ warmup: {} }, "submitted"), "submitted!");
  assert.equal(s.sceneShaderWarmupSettle({}, "submitted"), "submitted");
});

test("superseded atlas revisions are released once their last mount lets go", () => {
  const h = load();
  assert.equal(typeof h.api.release, "function", "the atlas API can release a mount's atlases");
  const rev = (n: number) => Object.assign({}, spec, { texture: "gosx-text-atlas:numbers#rev" + n, labels: [String(n)] });
  const mount1 = {}, mount2 = {};
  h.api.register([rev(1)], mount1);
  h.api.register([rev(1)], mount2);
  h.api.register([rev(1)], mount1);
  assert.equal(h.canvases.length, 1, "re-registering the same revision for another mount does not redraw");
  h.api.register([rev(2)], mount1);
  assert.notEqual(h.api.url(rev(1).texture), "", "mount2 still holds revision 1");
  h.api.register([rev(2)], mount2);
  assert.equal(h.api.url(rev(1).texture), "", "revision 1 stops resolving after its last mount replaces it");
  assert.equal(h.api.canvas(rev(1).texture), null, "its canvas is released too");
  h.api.register([rev(3)], mount1);
  assert.notEqual(h.api.url(rev(2).texture), "", "mount2 still holds revision 2");
  h.api.release(mount2);
  assert.equal(h.api.url(rev(2).texture), "", "revision 2 is released after its last mount lets go");
  h.api.release(mount1);
  assert.equal(h.api.url(rev(3).texture), "", "releasing the mount releases its current revision");
});

test("the base shim forwards the mount to the atlas chunk and releases on an empty list", () => {
  const registrations: [typeof spec[], object][] = [], releases: object[] = [];
  const window = { __gosx_scene3d_text_atlas_api: {
    register: (list: typeof spec[], mount: object) => registrations.push([list, mount]),
    release: (mount: object) => releases.push(mount),
    url: () => "",
  } };
  const helpers = { applyScenePostUniformsCommand() {}, sceneObjectMaterialProfile() {}, sceneWorldObjectRenderPass() {}, scenePBRObjectRenderPass() {} };
  const context = vm.createContext(Object.assign({ window, CustomEvent: class FakeCustomEvent { type: string; constructor(type: string) { this.type = type; } },
    ensureSceneGatedFeatureLoaded() { return Promise.resolve({}); } }, helpers));
  vm.runInContext(shimCode + "\n;globalThis.__s = { sceneRegisterTextAtlases, sceneReleaseTextAtlases };", context);
  const mount = {};
  context.__s.sceneRegisterTextAtlases({ textAtlases: [spec] }, mount);
  assert.deepEqual(registrations, [[[spec], mount]], "the mount is forwarded so the chunk can refcount it");
  context.__s.sceneRegisterTextAtlases({}, mount);
  assert.deepEqual(releases, [mount], "dropping the atlases releases the mount's revisions");
});
