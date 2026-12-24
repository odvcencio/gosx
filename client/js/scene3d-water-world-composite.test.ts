"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("node:module").createRequire(path.join(__dirname, "../runtime/package.json"))("typescript");

interface FrameBundle { postEffects?: object[]; [field: string]: unknown }
// What the mount hands to the world renderer, and to the water renderer.
interface WorldFrame { compositeBeforePost(target: object): void; compositeOverWater: boolean }
interface WaterFrame { compositeWorld: boolean; clearComposite: boolean; renderTarget: object }
interface WorldRenderer {
  render(bundle: FrameBundle, viewport: object, frame: WorldFrame): unknown;
  renderSurfaces(bundle: FrameBundle, target: object): void; dispose(): void;
}
interface WaterRenderer { render(bundle: FrameBundle, viewport: object, frame: WaterFrame): unknown; dispose(): void }
// The renderer that the mount makes from the two.
interface MountRenderer {
  kind: string; isWaterForced: boolean; isWaterWorldComposite: boolean;
  render(bundle: FrameBundle, viewport: object, frame: object): unknown; dispose(): void;
  pollPerformanceSample(): string; suppressedPostFXAddsFXAA(kept: boolean): boolean; drawnPostEffects(): { kind: string }[];
}
interface MountCanvas { getContext?(kind: string, attributes?: WebGLContextAttributes): object | null }
type CreateResult = (canvas: MountCanvas, props: object, capability: object, reason: string) => { renderer: MountRenderer; degraded: string[] };
interface MountContext {
  sceneNumber(value: unknown, fallback: number): number;
  sceneBool(value: unknown, fallback: boolean): boolean;
  window: {
    __gosx_scene3d_api: { createSceneWebGLRenderer?(canvas: object, attributes: WebGLContextAttributes): object };
    __gosx_scene3d_webgl_api?: {
      createSceneWaterRendererWebGL(gl: object): WaterRenderer;
      createScenePBRRendererOrFallback(gl: object): WorldRenderer;
    };
  };
  // The mount source, run in this context, adds these.
  createSceneWaterWebGLResult?: CreateResult; createSceneWebGLResult?: CreateResult;
}
interface RecordedPass { pass: string; bundle: FrameBundle; viewport?: object; options?: Partial<WorldFrame & WaterFrame>; target?: object }

const source = fs.readFileSync(
  path.join(__dirname, "../runtime/scene3d/mount-webgl.ts"), "utf8",
);

test("WebGL water blends over the depth-tested world in one context", () => {
  const draws: RecordedPass[] = [];
  const gl = {};
  const target = { framebuffer: {}, width: 320, height: 180, linear: true };
  const context: MountContext = {
    sceneNumber: (value, fallback) => Number(value) || fallback,
    sceneBool: (value, fallback) => value == null ? fallback : Boolean(value),
    window: {
      __gosx_scene3d_api: {},
      __gosx_scene3d_webgl_api: {
        createSceneWaterRendererWebGL(receivedGL) {
          assert.equal(receivedGL, gl);
          return {
            render(bundle, viewport, options) { draws.push({ pass: "water", bundle, viewport, options }); },
            dispose() {},
          };
        },
        createScenePBRRendererOrFallback(receivedGL) {
          assert.equal(receivedGL, gl);
          return {
            render(bundle, viewport, options) {
              draws.push({ pass: "world", bundle, viewport, options });
              options.compositeBeforePost(target);
              draws.push({ pass: "post", bundle });
            },
            renderSurfaces(bundle, target) { draws.push({ pass: "surfaces", bundle, target }); },
            dispose() {},
          };
        },
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context, { filename: "mount-webgl.ts" });

  const canvas = { getContext: (kind: string) => kind === "webgl2" ? gl : null };
  const props = { scene: { waterSystems: [{ id: "cove" }], models: [{ id: "cliff" }] } };
  const result = context.createSceneWaterWebGLResult!(canvas, props, { tier: "full" }, "");
  assert.equal(result.renderer.isWaterWorldComposite, true);

  const bundle = { background: "#31424b", postEffects: [{ kind: "fxaa" }] };
  const viewport = { width: 640, height: 360 };
  result.renderer.render(bundle, viewport, { nowMS: 42 });

  assert.deepEqual(draws.map(({ pass }) => pass), ["world", "water", "surfaces", "post"]);
  assert.equal(draws[0].bundle.postEffects, bundle.postEffects);
  assert.equal(draws[0].options!.compositeOverWater, false);
  assert.equal(draws[1].bundle, bundle);
  assert.equal(draws[1].options!.compositeWorld, true);
  assert.equal(draws[1].options!.clearComposite, false);
  assert.equal(draws[1].options!.renderTarget, target);
  assert.equal(draws[0].viewport, draws[1].viewport);
  assert.equal(draws[2].bundle, bundle);
  assert.equal(draws[2].target, target);
  assert.deepEqual(Array.from(result.degraded), []);
});

const {
  FakeWebGLContext, createContext, runScript, bootstrapRuntimeSource, freshFeatureBundleSource,
} = require('./runtime-test-harness.ts');

test("water wrapper follows live world state and timing methods", () => {
  const waterSample = () => "water", worldSample = () => "world";
  const context: MountContext = {
    sceneNumber: (value, fallback) => Number(value) || fallback,
    sceneBool: (value, fallback) => value == null ? fallback : Boolean(value),
    window: { __gosx_scene3d_api: {}, __gosx_scene3d_webgl_api: {
      createSceneWaterRendererWebGL: () => ({kind:"webgl", isWaterForced:true, pollPerformanceSample:waterSample, render() {}, dispose() {}}),
      createScenePBRRendererOrFallback: () => ({pollPerformanceSample:worldSample, render() {}, renderSurfaces() {}, dispose() {}}),
    } },
  };
  vm.createContext(context);
  vm.runInContext(ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText, context);
  const result = context.createSceneWaterWebGLResult!({getContext:()=>({})}, {scene:{waterSystems:[{id:"cove"}]}}, {tier:"full"}, "");
  assert.equal(result.renderer.kind, "webgl");
  assert.equal(result.renderer.isWaterForced, true);
  assert.equal(result.renderer.isWaterWorldComposite, false);
  assert.equal(result.renderer.pollPerformanceSample, waterSample);
  result.renderer.render({environment:{ocean:{}}}, {}, {});
  assert.equal(result.renderer.isWaterWorldComposite, true);
  assert.equal(result.renderer.pollPerformanceSample, worldSample);
  result.renderer.dispose();
});

test("water wrapper answers the suppression question with the world renderer's canvas and chain", () => {
  // Adaptive quality asks the renderer it holds whether suppression will add an FXAA pass, and which post chain
  // the last frame drew. With a world pass the canvas and the chain are the world renderer's, so the wrapper must
  // pass both on; a water-only renderer adds nothing and has no chain.
  const asked: boolean[] = [];
  const worldAnswer = (kept: boolean) => { asked.push(kept); return true; };
  const worldChain = () => [{kind:"vignette"}, {kind:"toneMapping"}];
  const context: MountContext = {
    sceneNumber: (value, fallback) => Number(value) || fallback,
    sceneBool: (value, fallback) => value == null ? fallback : Boolean(value),
    window: { __gosx_scene3d_api: {}, __gosx_scene3d_webgl_api: {
      createSceneWaterRendererWebGL: () => ({kind:"webgl", render() {}, dispose() {}}),
      createScenePBRRendererOrFallback: () => ({suppressedPostFXAddsFXAA:worldAnswer, drawnPostEffects:worldChain, render() {}, renderSurfaces() {}, dispose() {}}),
    } },
  };
  vm.createContext(context);
  vm.runInContext(ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText, context);
  const result = context.createSceneWaterWebGLResult!({getContext:()=>({})}, {scene:{waterSystems:[{id:"cove"}]}}, {tier:"full"}, "");
  assert.equal(typeof result.renderer.suppressedPostFXAddsFXAA, "undefined", "a water-only renderer has no post chain to add FXAA to");
  assert.equal(typeof result.renderer.drawnPostEffects, "undefined", "a water-only renderer has no post chain to report");
  result.renderer.render({environment:{ocean:{}}}, {}, {});
  assert.equal(result.renderer.isWaterWorldComposite, true);
  assert.equal(result.renderer.suppressedPostFXAddsFXAA, worldAnswer);
  assert.equal(result.renderer.suppressedPostFXAddsFXAA(true), true);
  assert.deepEqual(asked, [true]);
  assert.equal(result.renderer.drawnPostEffects, worldChain);
  result.renderer.dispose();
});

// The target that the real renderer gives; a null framebuffer is the canvas.
interface PostTarget { framebuffer: { id: string } | null; width: number; height: number; linear: boolean }

function rendererHarness() {
  const env = createContext({ enableWebGL2: true, disableCanvas2D: true });
  env.context.WebGL2RenderingContext = FakeWebGLContext;
  runScript(bootstrapRuntimeSource, env.context, 'bootstrap-runtime.js');
  runScript(freshFeatureBundleSource('scene3d'), env.context, 'scene3d.js');
  runScript(freshFeatureBundleSource('scene3d-webgl'), env.context, 'scene3d-webgl.js');
  const gl = new FakeWebGLContext();
  const canvas = { width: 640, height: 360 };
  const api = env.context.__gosx_scene3d_api;
  const renderer = env.context.__gosx_scene3d_webgl_api.createScenePBRRendererOrFallback(gl, canvas, {});
  assert.ok(renderer);
  const camera = { x: 0, y: 0, z: 6, fov: 60, near: 0.1, far: 100 };
  const bundle = api.createSceneRenderBundle(640, 360, '#000000', camera,
    [], [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
  return { gl, canvas, renderer, bundle, env };
}

test('the real PBR post target includes a composite while models load and follows size changes', () => {
  const { gl, canvas, renderer, bundle } = rendererHarness();
  bundle.postEffects = [{ kind: 'toneMapping' }, { kind: 'fxaa' }];
  bundle.postFXMaxPixels = 320 * 180;
  const targets: PostTarget[] = [];
  function compositeBeforePost(target: PostTarget) {
    targets.push(target);
    const bind = gl.ops.filter(op => op[0] === 'bindFramebuffer').at(-1)!;
    assert.equal(bind[2], target.framebuffer!.id);
    assert.ok(target.width * target.height <= bundle.postFXMaxPixels);
    assert.equal(target.linear, true);
    gl.ops.push(['composite']);
  }
  renderer.render(bundle, canvas, { compositeBeforePost });
  assert.equal(targets.length, 1, 'empty model data must not skip the water pass');
  assert.equal(targets[0].width, 320);
  assert.equal(targets[0].height, 180);
  const marker = gl.ops.findIndex(op => op[0] === 'composite');
  assert.ok(gl.ops.slice(marker + 1).some(op => op[0] === 'drawArrays'), 'post processing draws after the composite');
  const old = targets[0].framebuffer!;
  bundle.postFXMaxPixels = 160 * 90;
  renderer.render(bundle, canvas, { compositeBeforePost });
  assert.notEqual(targets[1].framebuffer, old);
  assert.ok(gl.ops.some(op => op[0] === 'deleteFramebuffer' && op[1] === old.id));
  assert.equal(targets[1].width, 160);
  assert.equal(targets[1].height, 90);
  // FXAA alone works on display colors, so the composite writes them too.
  bundle.postEffects = [{ kind: 'fxaa' }];
  renderer.render(bundle, canvas, { compositeBeforePost(target: PostTarget) {
    assert.notEqual(target.framebuffer, null);
    assert.equal(target.linear, false);
  }});
  bundle.postEffects = [];
  renderer.render(bundle, canvas, { compositeBeforePost(target: PostTarget) {
    assert.equal(target.framebuffer, null);
    assert.equal(target.linear, false);
    assert.equal(target.width, 640);
    assert.equal(target.height, 360);
  }});
  renderer.dispose();
});

test('water restores the shared target after simulation without clearing world depth', () => {
  const { gl, canvas, renderer: world, bundle, env } = rendererHarness();
  gl.HALF_FLOAT = 0x140b;
  gl.FRAMEBUFFER_COMPLETE = 0x8cd5;
  gl.checkFramebufferStatus = () => gl.FRAMEBUFFER_COMPLETE;
  gl.getExtension = name => ['EXT_color_buffer_float', 'OES_texture_float_linear'].includes(name) ? {} : null;
  const entry: Record<string, string | number | boolean> = { id: 'tide', resolution: 16, surfaceResolution: 4, seedDrops: 0,
    activeObject: 'None', objectKind: 'none', renderPool: false };
  for (const name of ['simulation', 'normal', 'pool', 'surface']) {
    entry[name + 'VertexGLES'] = 'void main() {}';
    entry[name + 'FragmentGLES'] = 'void main() {}';
  }
  const water = env.context.__gosx_scene3d_webgl_api.createSceneWaterRendererWebGL(gl, canvas, entry);
  assert.ok(water);
  bundle.waterSystems = [entry];
  const target = { framebuffer: gl.createFramebuffer(), width: 320, height: 180, linear: true };
  water.render(bundle, canvas, { nowMS: 0, compositeWorld: true, renderTarget: target });
  gl.ops.length = 0;
  water.render(bundle, canvas, { nowMS: 17, compositeWorld: true, renderTarget: target });
  const bind = gl.ops.findLastIndex(op => op[0] === 'bindFramebuffer');
  assert.equal(gl.ops[bind][2], target.framebuffer.id);
  assert.deepEqual(gl.ops.filter(op => op[0] === 'viewport').at(-1), ['viewport', 0, 0, 320, 180]);
  assert.equal(gl.ops.slice(bind).some(op => op[0] === 'clear'), false, 'world depth must survive');
  assert.ok(gl.ops.slice(bind).some(op => op[0] === 'drawArrays'), 'water draws into the shared target');
  water.render(bundle, canvas, { nowMS: 34, compositeWorld: true });
  assert.equal(gl.ops.filter(op => op[0] === 'bindFramebuffer').at(-1)![2], null);
  water.dispose();
  world.dispose();
  assert.equal(gl.ops.some(op => op[0] === 'deleteFramebuffer' && op[1] === target.framebuffer.id), false,
    'the water pass must not own the world target');
});


test("water composition propagates complete outcomes and rejects partial subpasses", () => {
  for (const world of [false, true]) {
    for (const worldOutcome of ["submitted", "pending", "failed", "empty"]) {
      for (const waterOutcome of ["submitted", "pending", "failed", "empty"]) {
        const calls: string[] = []; const gl = {};
        const context: MountContext = {
          sceneNumber: (v, fallback) => Number(v) || fallback,
          sceneBool: (v, fallback) => v == null ? fallback : Boolean(v),
          window: { __gosx_scene3d_api: {}, __gosx_scene3d_webgl_api: {
            createSceneWaterRendererWebGL: () => ({ render() { calls.push("water"); return waterOutcome; }, dispose() {} }),
            createScenePBRRendererOrFallback: () => ({
              render(bundle, viewport, meta) {
                calls.push("world");
                if (worldOutcome === "submitted") meta.compositeBeforePost({});
                return worldOutcome;
              }, renderSurfaces() { calls.push("surfaces"); }, dispose() {},
            }),
          } },
        };
        vm.createContext(context);
        vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
        const result = context.createSceneWaterWebGLResult!({ getContext: () => gl },
          { scene: { waterSystems: [{ id: "cove" }], models: world ? [{ id: "cliff" }] : [] } }, { tier: "full" }, "");
        const outcome = result.renderer.render({}, {}, {});
        assert.equal(outcome, world && worldOutcome !== "submitted" ? worldOutcome : waterOutcome,
          `${world ? "world+water" : "water"}: world=${worldOutcome}, water=${waterOutcome}`);
        assert.equal(outcome === "submitted", waterOutcome === "submitted" && (!world || worldOutcome === "submitted"));
        if (world && worldOutcome !== "submitted") assert.equal(calls.includes("water"), false);
        result.renderer.dispose();
      }
    }
  }
});

test("water-only post requests keep canvas MSAA while composite post disables it", () => {
  for (const models of [[], [{id: "world"}]]) {
    let options!: WebGLContextAttributes;
    const context: MountContext = {
      sceneNumber: (value, fallback) => Number(value) || fallback,
      sceneBool: (value, fallback) => value == null ? fallback : Boolean(value),
      window: {__gosx_scene3d_api: {}, __gosx_scene3d_webgl_api: {
        createSceneWaterRendererWebGL: () => ({render() {}, dispose() {}}),
        createScenePBRRendererOrFallback: () => ({render() {}, renderSurfaces() {}, dispose() {}}),
      }},
    };
    vm.createContext(context);
    vm.runInContext(ts.transpileModule(source, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText, context);
    const canvas = {getContext(kind: string, received: WebGLContextAttributes) {options = received; return {};}};
    context.createSceneWaterWebGLResult!(canvas, {scene: {models, waterSystems: [{id: "cove"}], postEffects: [{kind: "bloom"}]}}, {tier: "full"}, "");
    assert.equal(options.antialias, models.length === 0);
  }
});

test("legacy shader-failure renderer keeps the canvas MSAA request", () => {
  let options!: WebGLContextAttributes;
  const context: MountContext = {
    sceneNumber: (value, fallback) => Number(value) || fallback,
    sceneBool: (value, fallback) => value == null ? fallback : Boolean(value),
    window: {__gosx_scene3d_api: {
      createSceneWebGLRenderer(canvas, received) {options = received; return {render() {}};},
    }},
  };
  vm.createContext(context);
  vm.runInContext(ts.transpileModule(source, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText, context);
  context.createSceneWebGLResult!({}, {scene: {postEffects: [{kind: "bloom"}]}}, {tier: "full"}, "webgl-shader-failed");
  assert.equal(options.antialias, true);
});
