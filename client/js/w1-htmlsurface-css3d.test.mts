import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, "..", "..");
const readRuntime = (rel: string) => fs.readFileSync(path.join(rootDir, "client", "runtime", "scene3d", rel), "utf8");

function transpileTS(source: string) {
  return stripTypeScriptTypes(source, { mode: "strip" });
}

interface FakeEvent { type: string; bubbles?: boolean; [field: string]: unknown }
type FakeListener = (event: FakeEvent) => void;
interface FakeElement {
  tagName: string; id: string;
  children: FakeElement[]; parentElement: FakeElement | null; parentNode: FakeElement | null;
  scrollTop: number; scrollLeft: number; scrollHeight: number; scrollWidth: number; clientHeight: number; clientWidth: number;
  computedStyle: Record<string, string>;
  style: { setProperty(k: string, v: string): void; getPropertyValue(k: string): string };
  setRect(r: { left: number; top: number; width: number; height: number }): void;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
  appendChild(child: FakeElement): FakeElement;
  contains(node: FakeElement): boolean;
  setAttribute(k: string, v: unknown): void; getAttribute(k: string): string | null; removeAttribute(k: string): void;
  addEventListener(type: string, fn: FakeListener): void; removeEventListener(type: string, fn: FakeListener): void;
  dispatchEvent(event: FakeEvent): boolean;
  _dispatched: FakeEvent[]; _listeners: Map<string, FakeListener[]>; _styleProps: Map<string, string>;
}

function createFakeElement(tagName = "div") {
  const attrs = new Map();
  const listeners = new Map();
  const children: FakeElement[] = [];
  const dispatched: FakeEvent[] = [];
  let rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  const styleProps = new Map();
  const el: FakeElement = {
    tagName: tagName.toUpperCase(),
    id: "",
    children,
    parentElement: null,
    parentNode: null,
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 0,
    scrollWidth: 0,
    clientHeight: 0,
    clientWidth: 0,
    computedStyle: {},
    style: {
      setProperty(k, v) { styleProps.set(k, v); },
      getPropertyValue(k) { return styleProps.get(k) || ""; },
    },
    setRect(r) {
      rect = {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.left + r.width,
        bottom: r.top + r.height,
      };
    },
    getBoundingClientRect() { return rect; },
    appendChild(child) {
      child.parentElement = el;
      child.parentNode = el;
      children.push(child);
      return child;
    },
    contains(node) {
      if (node === el) return true;
      for (const child of children) {
        if (child.contains(node)) return true;
      }
      return false;
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      dispatched.push(event);
      const list = listeners.get(event.type) || [];
      for (const fn of list.slice()) fn(event);
      if (event.bubbles && el.parentElement) {
        el.parentElement.dispatchEvent(event);
      }
      return true;
    },
    _dispatched: dispatched,
    _listeners: listeners,
    _styleProps: styleProps,
  };
  return el;
}

interface SandboxOptions {
  mediaMatches?: Record<string, boolean>;
  scrollHeight?: number; clientHeight?: number;
  elementFromPoint?: (x: number, y: number) => FakeElement | null;
  querySelector?: (selector: string) => FakeElement | null;
}
interface FakeEventInit {
  detail?: unknown; bubbles?: boolean; cancelable?: boolean;
  clientX?: number; clientY?: number; button?: number; deltaX?: number; deltaY?: number;
}
type MediaListener = (event: { matches: boolean; media: string }) => void;

function createSandbox(options: SandboxOptions = {}) {
  const windowListeners = new Map();
  const mediaMatches = new Map(Object.entries(options.mediaMatches || {}));
  const mediaObjects = new Map();
  const resizeObservers: object[] = [];
  let rafSeq = 0;
  const rafQueue = new Map();
  let computedStyleCalls = 0;
  let querySelectorAllCalls = 0;

  class FakeCustomEvent {
    declare type: string; declare detail: unknown; declare bubbles: boolean; declare cancelable: boolean;
    constructor(type: string, init: FakeEventInit = {}) {
      this.type = type;
      this.detail = init.detail;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
    }
  }

  class FakePointerEvent extends FakeCustomEvent {
    declare clientX: number; declare clientY: number; declare button: number;
    constructor(type: string, init: FakeEventInit = {}) {
      super(type, init);
      this.clientX = init.clientX || 0;
      this.clientY = init.clientY || 0;
      this.button = init.button ?? 0;
    }
  }

  class FakeWheelEvent extends FakeCustomEvent {
    declare deltaX: number; declare deltaY: number; declare clientX: number; declare clientY: number;
    constructor(type: string, init: FakeEventInit = {}) {
      super(type, init);
      this.deltaX = init.deltaX || 0;
      this.deltaY = init.deltaY || 0;
      this.clientX = init.clientX || 0;
      this.clientY = init.clientY || 0;
    }
  }

  class FakeResizeObserver {
    declare cb: ResizeObserverCallback; declare targets: Set<object>;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
      this.targets = new Set();
      resizeObservers.push(this);
    }
    observe(target: object) { this.targets.add(target); }
    disconnect() { this.targets.clear(); }
  }

  const canvasesCreated: object[] = [];
  const doc = {
    documentElement: { scrollHeight: options.scrollHeight ?? 2000, clientHeight: options.clientHeight ?? 800 },
    elementFromPoint: options.elementFromPoint || null,
    querySelector: options.querySelector || (() => null),
    querySelectorAll() {
      querySelectorAllCalls += 1;
      return [];
    },
    createElement(tag: string) {
      if (tag === "canvas") {
        const drawCalls: [method: string, ...args: unknown[]][] = [];
        const ctx2d = {
          font: "",
          fillStyle: "",
          textAlign: "center",
          textBaseline: "middle",
          clearRect(...args: number[]) { drawCalls.push(["clearRect", ...args]); },
          fillRect(...args: number[]) { drawCalls.push(["fillRect", ...args]); },
          fillText(...args: unknown[]) { drawCalls.push(["fillText", ...args]); },
          drawImage(...args: unknown[]) { drawCalls.push(["drawImage", ...args]); },
        };
        const canvas = {
          tagName: "CANVAS",
          width: 0,
          height: 0,
          getContext(kind: string) { return kind === "2d" ? ctx2d : null; },
          _drawCalls: drawCalls,
        };
        canvasesCreated.push(canvas);
        return canvas;
      }
      return createFakeElement(tag);
    },
  };

  const win: Context = {
    scrollX: 0,
    scrollY: 0,
    innerHeight: options.clientHeight ?? 800,
    addEventListener(type: string, fn: FakeListener) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type: string, fn: FakeListener) {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    getComputedStyle(el: { computedStyle?: Record<string, string> } | null) {
      computedStyleCalls += 1;
      const raw = (el && el.computedStyle) || {};
      return {
        ...raw,
        getPropertyValue(name: string) {
          return raw[name] != null ? String(raw[name]) : "";
        },
      };
    },
    matchMedia(query: string) {
      if (!mediaObjects.has(query)) {
        const listeners = new Set<MediaListener>();
        mediaObjects.set(query, {
          media: query,
          get matches() { return Boolean(mediaMatches.get(query)); },
          addEventListener(_t: string, fn: MediaListener) { listeners.add(fn); },
          removeEventListener(_t: string, fn: MediaListener) { listeners.delete(fn); },
          _fire() { for (const fn of listeners) fn({ matches: Boolean(mediaMatches.get(query)), media: query }); },
          _listenerCount() { return listeners.size; },
        });
      }
      return mediaObjects.get(query);
    },
    requestAnimationFrame(fn: FrameRequestCallback) {
      const id = ++rafSeq;
      rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id: number) {
      rafQueue.delete(id);
    },
  };

  const ctx: Context = {
    window: win,
    document: doc,
    globalThis: null,
    CustomEvent: FakeCustomEvent,
    PointerEvent: FakePointerEvent,
    MouseEvent: FakePointerEvent,
    WheelEvent: FakeWheelEvent,
    ResizeObserver: FakeResizeObserver,
    OffscreenCanvas: undefined,
    ImageBitmap: undefined,
    setTimeout,
    clearTimeout,
    console,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Promise,
    JSON,
    RegExp,
    Error,
    parseInt,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(transpileTS(readRuntime("html-surface.ts")), ctx, { filename: "html-surface.ts" });
  vm.runInContext(transpileTS(readRuntime("dom-regions.ts")), ctx, { filename: "dom-regions.ts" });

  return {
    ctx,
    win,
    doc,
    windowListeners,
    mediaMatches,
    mediaObjects,
    resizeObservers,
    canvasesCreated,
    flushRAF() {
      const callbacks = [...rafQueue.values()];
      rafQueue.clear();
      for (const fn of callbacks) fn(16);
    },
    setMediaMatch(query: string, value: boolean) {
      mediaMatches.set(query, Boolean(value));
      const mql = mediaObjects.get(query);
      if (mql) mql._fire();
    },
    fireWindowEvent(type: string) {
      for (const fn of (windowListeners.get(type) || []).slice()) fn({ type });
    },
    stats() {
      return { computedStyleCalls, querySelectorAllCalls, rafPending: rafQueue.size };
    },
  };
}

test("HTMLSurface v2 routes raycast UV (u, v) -> DOM (x, y) hover/click/wheel onto mounted 3D quads", () => {
  const env = createSandbox();
  const api = env.win.__gosx_scene3d_html_surface_api;
  assert.equal(api.schema, "gosx.scene3d.html_surface.v2");

  // Upright 2m x 1m quad at (0, 1, 0) facing +Z:
  // bottom-left (-1, 0.5, 0) -> UV (0, 1)
  // bottom-right (1, 0.5, 0) -> UV (1, 1)
  // top-right (1, 1.5, 0) -> UV (1, 0)
  // top-left (-1, 1.5, 0) -> UV (0, 0)
  const positions = [
    -1, 0.5, 0,  1, 0.5, 0,  1, 1.5, 0,
    -1, 0.5, 0,  1, 1.5, 0, -1, 1.5, 0,
  ];
  const uvs = [
    0, 1,  1, 1,  1, 0,
    0, 1,  1, 0,  0, 0,
  ];

  const rootEl = createFakeElement("div");
  rootEl.setRect({ left: 0, top: 0, width: 800, height: 400 });
  rootEl.scrollHeight = 1000;
  rootEl.clientHeight = 400;

  const buttonEl = createFakeElement("button");
  buttonEl.id = "buy-btn";
  buttonEl.setRect({ left: 100, top: 50, width: 200, height: 100 });
  rootEl.appendChild(buttonEl);

  const dirtyCalls: [id: string, reason: string][] = [];
  const router = api.createRouter({
    bundle: {
      surfaces: [{
        id: "hud-quad",
        sourceID: "hud-quad",
        kind: "html",
        interactive: true,
        wheelScroll: true,
        textureWidth: 800,
        textureHeight: 400,
        positions,
        uv: uvs,
      }],
      html: [{
        id: "hud-quad",
        target: "console",
        mode: "texture",
        pointerEvents: "auto",
        interactive: true,
        wheelScroll: true,
        textureWidth: 800,
        textureHeight: 400,
      }],
    },
    elements: new Map([["hud-quad", rootEl]]),
    onDirty(id: string, reason: string) { dirtyCalls.push([id, reason]); },
  });

  // Upper-left button center: x = -0.5 -> u = 0.25 (domX = 200), y = 1.25 -> v = 0.25 (domY = 100).
  const rayOnButton = { origin: { x: -0.5, y: 1.25, z: 3 }, dir: { x: 0, y: 0, z: -1 } };
  const hoverRes = router.routePointerEvent("hover", rayOnButton);
  assert.ok(hoverRes && hoverRes.routed);
  assert.ok(Math.abs(hoverRes.uvX - 0.25) < 1e-6);
  assert.ok(Math.abs(hoverRes.uvY - 0.25) < 1e-6);
  assert.ok(Math.abs(hoverRes.domX - 200) < 1e-3);
  assert.ok(Math.abs(hoverRes.domY - 100) < 1e-3);
  assert.equal(hoverRes.targetElement, buttonEl);
  assert.equal(buttonEl.getAttribute("data-gosx-scene-html-hover"), "true");
  assert.equal(rootEl.getAttribute("data-gosx-scene-html-hit-target"), "console");

  // pointerdown + pointerup synthesizes click on the child button.
  router.routePointerEvent("pointerdown", rayOnButton, { button: 0 });
  router.routePointerEvent("pointerup", rayOnButton, { button: 0 });
  assert.ok(buttonEl._dispatched.some((ev) => ev.type === "click"));

  // wheel scrolls the mounted surface container and marks it dirty for re-upload.
  const wheelRes = router.routePointerEvent("wheel", rayOnButton, { deltaX: 0, deltaY: 160 });
  assert.equal(wheelRes.wheelScrolled, true);
  assert.equal(rootEl.scrollTop, 160);
  assert.ok(dirtyCalls.some(([, reason]) => reason === "wheel"));

  // Back-face raycast is rejected unless doubleSided is true.
  const backRay = { origin: { x: 0, y: 1, z: -3 }, dir: { x: 0, y: 0, z: 1 } };
  assert.equal(api.raycastQuadUV(backRay, positions, uvs, { doubleSided: false }), null);
  assert.ok(api.raycastQuadUV(backRay, positions, uvs, { doubleSided: true }));

  router.dispose();
  assert.equal(buttonEl.getAttribute("data-gosx-scene-html-hover"), null);
});

test("HTMLSurface v2 preserves WebGPU copyExternalImageToTexture safety for SVG foreignObject and GPU text quads", async () => {
  const env = createSandbox();
  const api = env.win.__gosx_scene3d_html_surface_api;
  const copied: { src: { source: { tagName: string; _drawCalls: unknown[][] } }; dst: { premultipliedAlpha: boolean }; size: Iterable<number> }[] = [];
  const fakeDevice = {
    queue: {
      copyExternalImageToTexture(src: (typeof copied)[number]["src"], dst: (typeof copied)[number]["dst"], size: Iterable<number>) {
        copied.push({ src, dst, size });
      },
    },
  };
  const fakeTexture = { label: "html-surface-tex" };

  // Raw SVG/DOM elements must NEVER pass directly into copyExternalImageToTexture.
  await assert.rejects(
    api.uploadHTMLSurfaceToWebGPU(fakeDevice, fakeTexture, { tagName: "svg" }, 256, 128),
    /raw DOM\/SVG element cannot pass directly/,
  );
  await assert.rejects(
    api.uploadHTMLSurfaceToWebGPU(fakeDevice, fakeTexture, { tagName: "DIV" }, 256, 128),
    /raw DOM\/SVG element cannot pass directly/,
  );
  assert.equal(copied.length, 0);

  // SVG <foreignObject> data URL must stage through Image -> Canvas2D -> copyExternalImageToTexture.
  class FakeImage {
    declare _src: string; declare onload?: () => void;
    set src(val: string) {
      this._src = val;
      if (this.onload) this.onload();
    }
  }
  const svgDataURL = "data:image/svg+xml;charset=utf-8," + encodeURIComponent('<svg><foreignObject width="100%" height="100%"><div>Hi</div></foreignObject></svg>');
  const svgRes = await api.uploadHTMLSurfaceToWebGPU(fakeDevice, fakeTexture, svgDataURL, 320, 160, { Image: FakeImage });
  assert.equal(svgRes.mode, "svg-foreignobject");
  assert.equal(svgRes.stagedViaCanvas2D, true);
  assert.equal(copied.length, 1);
  assert.equal(copied[0].src.source.tagName, "CANVAS");
  assert.equal(copied[0].dst.premultipliedAlpha, false);
  assert.deepEqual(Array.from(copied[0].size), [320, 160]);

  // GPU-native text/UI quad draws directly onto Canvas2D and uploads safely.
  const textRes = await api.uploadHTMLSurfaceToWebGPU(fakeDevice, fakeTexture, {
    kind: "gpu-text-quad",
    text: "READY",
    color: "#8de1ff",
    background: "#09131c",
  }, 256, 64);
  assert.equal(textRes.mode, "gpu-text-quad");
  assert.equal(copied.length, 2);
  assert.equal(copied[1].src.source.tagName, "CANVAS");
  assert.ok(copied[1].src.source._drawCalls.some((c) => c[0] === "fillText" && c[1] === "READY"));
});

test("@scene3d v2 binds CSS custom properties and rules to WebGPU camera, lighting, and shader uniforms with scroll/media/hover sync", () => {
  const env = createSandbox({
    mediaMatches: { "(prefers-color-scheme: dark)": false },
    scrollHeight: 2000,
    clientHeight: 1000,
  });
  const domRegions = env.win.__gosx_scene3d_dom_regions;
  const mount = createFakeElement("div");
  mount.setRect({ left: 0, top: 500, width: 800, height: 400 });
  mount.computedStyle = {
    "--scene-cam-fov": "62",
    "--scene-exposure": "1.2",
    "--scene-uniform-tint": "#336699",
  };

  const uniformPatches = [];
  const renderReasons: string[] = [];
  const state: {
    camera: Record<string, number>; environment: Record<string, number>;
    lights: { id: string; kind: string; color: string; intensity: number }[];
    materials: { id: string; shaderBackend: string; customFragmentWGSL: string; customUniforms: Record<string, number[]> }[];
    postEffects: { kind: string; name: string; uniforms: Record<string, number[]> }[];
    shaderUniforms?: Record<string, number>;
    onWebGPUUniforms(patch: object): void;
  } = {
    camera: { x: 0, y: 1, z: 6, fov: 45 },
    environment: { exposure: 1.0, ambientIntensity: 0.3 },
    lights: [{ id: "sun", kind: "directional", color: "#ffffff", intensity: 1.0 }],
    materials: [{ id: "hero", shaderBackend: "selena", customFragmentWGSL: "fn f() {}", customUniforms: {} }],
    postEffects: [{ kind: "customPost", name: "FX", uniforms: {} }],
    onWebGPUUniforms(patch: object) { uniformPatches.push(patch); },
  };

  const sync = domRegions.createUniformSync(mount, null, state, (r: string) => renderReasons.push(r));
  sync.configure([
    { target: "camera", uniform: "z", property: "camera-z", cssVar: "--scene-cam-z", value: "5.5", numeric: 5.5, hasNumeric: true },
    { target: "camera", uniform: "z", property: "camera-z", cssVar: "--scene-cam-z", value: "3.2", numeric: 3.2, hasNumeric: true, hover: true },
    { target: "lighting", uniform: "sunIntensity", property: "sun-intensity", media: "(prefers-color-scheme: dark)", value: "2.4", numeric: 2.4, hasNumeric: true },
    { target: "shader", uniform: "pulse", property: "shader-uniform-pulse", value: "scroll(0.2 1.2)", scroll: true },
  ]);

  env.flushRAF();
  assert.equal(state.camera.z, 5.5);
  assert.equal(state.camera.fov, 62);
  assert.equal(state.environment.exposure, 1.2);
  assert.equal(state.lights[0].intensity, 1.0);
  assert.ok(Math.abs(state.shaderUniforms!.pulse - 0.2) < 1e-6);
  assert.equal(state.materials[0].customUniforms.tint.length, 3);
  assert.equal(state.postEffects[0].uniforms.tint.length, 3);
  assert.ok(renderReasons.includes("scene3d-css-uniforms"));

  // Hover sync updates camera.z and shaderUniforms.hover.
  mount.dispatchEvent({ type: "pointerenter" });
  env.flushRAF();
  assert.equal(state.camera.z, 3.2);
  assert.equal(state.shaderUniforms!.hover, 1);

  // Media query sync updates directional light intensity when dark mode activates.
  env.setMediaMatch("(prefers-color-scheme: dark)", true);
  env.flushRAF();
  assert.equal(state.lights[0].intensity, 2.4);

  // Scroll sync updates scroll-driven uniform expression.
  env.win.scrollY = 500; // 500 / (2000 - 1000) = 0.5 -> scroll(0.2 1.2) = 0.7
  env.fireWindowEvent("scroll");
  env.flushRAF();
  assert.ok(Math.abs(state.shaderUniforms!.pulse - 0.7) < 1e-6);

  sync.dispose();
  assert.equal((env.windowListeners.get("scroll") || []).length, 0);
  assert.equal((env.windowListeners.get("resize") || []).length, 0);
  assert.equal(env.mediaObjects.get("(prefers-color-scheme: dark)")._listenerCount(), 0);
  assert.equal((mount._listeners.get("pointerenter") || []).length, 0);
});

test("dom-regions.ts and island/island.go keep optional Scene3D helpers behind lazy gates", async () => {
  const env = createSandbox();
  // Module evaluation + empty tracker must perform zero DOM queries or observer registrations.
  assert.equal(env.stats().computedStyleCalls, 0);
  assert.equal(env.stats().querySelectorAllCalls, 0);
  assert.equal(env.resizeObservers.length, 0);
  assert.equal((env.windowListeners.get("scroll") || []).length, 0);

  const mount = createFakeElement("div");
  const tracker = env.ctx.createSceneCustomPostDOMRegionTracker(mount, () => null, { postEffects: [] }, () => {});
  assert.equal(env.stats().rafPending, 0);
  assert.equal(env.resizeObservers.length, 0);
  assert.equal((env.windowListeners.get("scroll") || []).length, 0);
  tracker.dispose();

  const loadedHTMLSurface = await env.win.__gosx_scene3d_dom_regions.loadOptionalChunk("html-surface", "gosxScene3dHtmlSurfaceUrl", "");
  assert.equal(loadedHTMLSurface.schema, "gosx.scene3d.html_surface.v2");

  // Canvas attachment routes pointer and wheel events and detaches cleanly on dispose.
  const canvasEl = createFakeElement("canvas");
  const rootEl = createFakeElement("div");
  rootEl.setRect({ left: 0, top: 0, width: 400, height: 200 });
  rootEl.scrollHeight = 600;
  rootEl.clientHeight = 200;
  const router = loadedHTMLSurface.createRouter({
    bundle: {
      surfaces: [{
        id: "panel",
        sourceID: "panel",
        kind: "html",
        interactive: true,
        wheelScroll: true,
        textureWidth: 400,
        textureHeight: 200,
        positions: [-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 0, 0, 1, 1, 0, -1, 1, 0],
        uv: [0, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0, 0],
      }],
    },
    elements: new Map([["panel", rootEl]]),
  });
  let prevented = false;
  router.attachToCanvas(canvasEl, () => ({ origin: { x: 0, y: 0.5, z: 2 }, dir: { x: 0, y: 0, z: -1 } }));
  canvasEl.dispatchEvent({ type: "wheel", deltaX: 0, deltaY: 90, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(rootEl.scrollTop, 90);
  router.dispose();
  assert.equal((canvasEl._listeners.get("wheel") || []).length, 0);

  await assert.rejects(
    env.win.__gosx_scene3d_dom_regions.loadOptionalChunk("terrain", "gosxScene3dTerrainUrl", ""),
    /not advertised/,
  );

  const islandSrc = fs.readFileSync(path.join(rootDir, "island", "island.go"), "utf8");
  assert.match(islandSrc, /scene3DNeedsHTMLSurfaceChunk/);
  assert.match(islandSrc, /scene3DNeedsDOMRegionsChunk/);
  assert.match(islandSrc, /Scene3DChunkGates/);
  assert.doesNotMatch(islandSrc, /"m31labs\.dev\/gosx\/scene"/);
});

test("HTMLSurface attached to a canvas activates a click exactly once", () => {
  const env = createSandbox();
  type Ray = { origin: { x: number; y: number; z: number }; dir: { x: number; y: number; z: number } };
  type HtmlSurfaceRouter = {
    routePointerEvent: (type: string, ray: Ray, event: { button: number }) => void;
    attachToCanvas: (canvas: ReturnType<typeof createFakeElement>, rayForEvent: () => Ray) => void;
    dispose: () => void;
  };
  type HtmlSurfaceAPI = { createRouter: (options: unknown) => HtmlSurfaceRouter };
  const api = (env.win as unknown as { __gosx_scene3d_html_surface_api: HtmlSurfaceAPI }).__gosx_scene3d_html_surface_api;
  const rootEl = createFakeElement("div");
  rootEl.setRect({ left: 0, top: 0, width: 800, height: 400 });
  const buttonEl = createFakeElement("button");
  buttonEl.id = "buy-btn";
  buttonEl.setRect({ left: 100, top: 50, width: 200, height: 100 });
  rootEl.appendChild(buttonEl);
  const positions = [
    -1, 0.5, 0, 1, 0.5, 0, 1, 1.5, 0,
    -1, 0.5, 0, 1, 1.5, 0, -1, 1.5, 0,
  ];
  const uvs = [0, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0, 0];
  const makeRouter = () => api.createRouter({
    bundle: {
      surfaces: [{
        id: "hud-quad", sourceID: "hud-quad", kind: "html", interactive: true,
        textureWidth: 800, textureHeight: 400, positions, uv: uvs,
      }],
      html: [{
        id: "hud-quad", target: "console", mode: "texture", pointerEvents: "auto",
        interactive: true, textureWidth: 800, textureHeight: 400,
      }],
    },
    elements: new Map([["hud-quad", rootEl]]),
  });
  const rayOnButton = { origin: { x: -0.5, y: 1.25, z: 3 }, dir: { x: 0, y: 0, z: -1 } };
  const clicks = () => buttonEl._dispatched.filter((ev) => ev.type === "click").length;

  // Direct callers supply only pointer events and keep click synthesis.
  const direct = makeRouter();
  direct.routePointerEvent("pointerdown", rayOnButton, { button: 0 });
  direct.routePointerEvent("pointerup", rayOnButton, { button: 0 });
  assert.equal(clicks(), 1, "direct pointer events still synthesize one click");
  direct.dispose();

  // A canvas attachment forwards the browser's own click instead.
  const canvasEl = createFakeElement("canvas");
  const attached = makeRouter();
  attached.attachToCanvas(canvasEl, () => rayOnButton);
  canvasEl.dispatchEvent({ type: "pointerdown", button: 0 });
  canvasEl.dispatchEvent({ type: "pointerup", button: 0 });
  canvasEl.dispatchEvent({ type: "click", button: 0 });
  assert.equal(clicks(), 2, "the attached sequence adds exactly one more click, from the native event");
  attached.dispose();
});
