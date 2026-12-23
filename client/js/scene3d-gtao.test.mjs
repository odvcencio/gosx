// GTAO (scene.GTAO, client/runtime/scene3d/gtao*.ts): ground-truth ambient
// occlusion that darkens indirect light only. GPU-free checks: the chunk's
// settings, a CPU reference of the horizon integral on analytic scenes, the
// shader text of both renderers (occlusion on the ambient term and the image
// light's reflections, never on a direct light), the sampler and texture
// budgets, and which draws the depth pass takes. e2e/scene3d_gtao_e2e_test.go
// runs the shaders on a GPU.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import test from 'node:test';

const ts = createRequire(new URL('../runtime/package.json', import.meta.url))('typescript');
const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function load(files = ['gtao']) {
  const window = { console };
  const context = vm.createContext({ window, console, Float32Array, Float64Array, Map, Object, Math, Number, Array });
  context.globalThis = context;
  for (const name of files) vm.runInContext(compile(read('../runtime/scene3d/' + name + '.ts')), context);
  return window.__gosx_scene3d_gtao_api;
}

test('settings take the Go defaults and clamp to the documented ranges', () => {
  const api = load();
  assert.deepEqual({ ...api.settings({ kind: 'gtao' }) }, { radius: 0.5, intensity: 1, slices: 2, steps: 4 });
  assert.deepEqual({ ...api.settings({ quality: 'high' }) }, { radius: 0.5, intensity: 1, slices: 4, steps: 4 });
  assert.deepEqual({ ...api.settings({ quality: 'ultra', radius: 100, intensity: 4 }) }, { radius: 8, intensity: 1, slices: 2, steps: 4 });
  assert.deepEqual({ ...api.settings({ radius: 0.001, intensity: -1 }) }, { radius: 0.05, intensity: 1, slices: 2, steps: 4 });
});

// A pinhole camera looks down at the scene from above and behind, as a game's
// does. Each scene is a list of analytic surfaces in world space (the floor is
// y = 0); depth(x, y) is the view-space distance along -z of the nearest hit,
// which is what the half-resolution depth pass stores.
const W = 192, H = 108, FOV = 50 * Math.PI / 180;
const unit = v => { const l = Math.hypot(...v); return v.map(c => c / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const CAMERA = [0, 2.6, 2.4], TARGET = [0, 0, -0.9];
const FORWARD = unit(TARGET.map((c, i) => c - CAMERA[i]));
const RIGHT = unit(cross(FORWARD, [0, 1, 0])), UP = cross(RIGHT, FORWARD);
const toView = p => { const d = p.map((c, i) => c - CAMERA[i]); return [dot(d, RIGHT), dot(d, UP), -dot(d, FORWARD)]; };
const toViewDir = n => [dot(n, RIGHT), dot(n, UP), -dot(n, FORWARD)];
function castDepth(scene) {
  const tanHalf = Math.tan(FOV / 2), aspect = W / H;
  const depth = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const dir = [((x + 0.5) / W * 2 - 1) * tanHalf * aspect, (1 - (y + 0.5) / H * 2) * tanHalf, -1];
      let best = Infinity;
      for (const surface of scene) best = Math.min(best, surface(dir));
      depth[y * W + x] = Number.isFinite(best) ? best : 1e6;
    }
  }
  return depth;
}
// Surfaces take a world point and normal (or centre and radius) and answer for a view ray whose z is -1, so t is the depth.
const plane = (point, normal) => {
  const q = toView(point), n = toViewDir(normal);
  return dir => { const t = dot(n, q) / dot(n, dir); return t > 0 ? t : Infinity; };
};
const sphere = (center, radius) => {
  const c = toView(center);
  return dir => {
    const b = dot(dir, c), l = dot(dir, dir), disc = b * b - l * (dot(c, c) - radius * radius);
    if (disc < 0) return Infinity;
    const t = (b - Math.sqrt(disc)) / l;
    return t > 0 ? t : Infinity;
  };
};
const REF = { slices: 64, steps: 48 };
// The pixel where a world point lands.
const project = world => {
  const p = toView(world);
  return [Math.round(((p[0] / -p[2]) / (Math.tan(FOV / 2) * (W / H)) + 1) / 2 * W - 0.5), Math.round((1 - (p[1] / -p[2]) / Math.tan(FOV / 2)) / 2 * H - 0.5)];
};
// The world point the pixel's depth reconstructs to, so the analytic value is taken where the reference reads.
const unproject = (depth, x, y) => {
  const d = depth[y * W + x], tanHalf = Math.tan(FOV / 2);
  const v = [((x + 0.5) / W * 2 - 1) * tanHalf * (W / H) * d, (1 - (y + 0.5) / H * 2) * tanHalf * d, -d];
  return CAMERA.map((c, i) => c + v[0] * RIGHT[i] + v[1] * UP[i] - v[2] * FORWARD[i]);
};
const view = depth => ({ depth, width: W, height: H, fovY: FOV });

test('the CPU reference gives open ground a visibility of 1', () => {
  const api = load();
  const depth = castDepth([plane([0, 0, 0], [0, 1, 0])]);
  for (const [x, y] of [[96, 90], [40, 100], [150, 80], [96, 60]]) {
    for (const hardRadius of [false, true]) {
      const v = api.referenceVisibility(view(depth), x, y, { radius: 1, hardRadius, ...REF });
      assert.ok(Math.abs(v - 1) <= 0.01, `open floor at ${x},${y} (hard radius ${hardRadius}): ${v}`);
    }
  }
});

test('the CPU reference gives the foot of a 90 degree crease the analytic visibility of a wall inside the radius', () => {
  const api = load();
  // A floor under a wall that faces the camera: they meet along y = 0, z = -1.2.
  const depth = castDepth([plane([0, 0, 0], [0, 1, 0]), plane([0, 0, -1.2], [0, 0, 1])]);
  // Every direction that turns toward the wall hits it, at a distance d / (-w.z). With the search radius R as a hard limit,
  // the wall hides the directions with -w.z >= d / R. Cosine-weighted directions are uniform on the disc under the
  // hemisphere (Malley), so the hidden share is the circular segment beyond c = d / R: (acos c - c sqrt(1 - c^2)) / pi.
  const R = 1.5;
  for (const target of [[0, 0, -1.1], [0, 0, -0.9], [0, 0, -0.5]]) {
    const [x, y] = project(target);
    const where = unproject(depth, x, y);
    const c = (-1.2 - where[2]) / -R;
    const analytic = 1 - (Math.acos(Math.abs(c)) - Math.abs(c) * Math.sqrt(1 - c * c)) / Math.PI;
    const v = api.referenceVisibility(view(depth), x, y, { radius: R, hardRadius: true, ...REF });
    assert.ok(Math.abs(v - analytic) <= 0.05, `${(where[2] + 1.2).toFixed(3)} m from the wall: reference ${v.toFixed(3)}, analytic ${analytic.toFixed(3)}`);
  }
});

// The horizon integral with the horizons taken from exact geometry, not from
// samples: for each slice plane the sphere's cross-section is a circle, and the
// horizon on a side is the edge of it nearest the view vector (everything under
// the horizon, down to the surface's tangent plane, counts as solid: the
// assumption GTAO makes). Same closed form as the reference, no depth buffer.
function idealSphereVisibility(P, C, r, slices = 720) {
  const N = [0, 1, 0], V = unit(CAMERA.map((c, i) => c - P[i]));
  const up = Math.abs(V[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0], e1 = unit(cross(V, up)), e2 = cross(V, e1);
  let total = 0;
  for (let s = 0; s < slices; s++) {
    const phi = (s + 0.5) / slices * Math.PI, D = e1.map((c, i) => Math.cos(phi) * c + Math.sin(phi) * e2[i]);
    const axis = cross(D, V), na = dot(N, axis), pr = N.map((c, i) => c - na * axis[i]), pl = Math.hypot(...pr);
    const n = (dot(D, pr) < 0 ? -1 : 1) * Math.acos(Math.max(-1, Math.min(1, dot(pr, V) / pl)));
    let h0 = n - Math.PI / 2, h1 = n + Math.PI / 2;
    const cv = C.map((c, i) => c - P[i]), ca = dot(cv, V), cb = dot(cv, D), t = dot(cv, axis) / Math.hypot(...axis);
    if (Math.abs(t) < r) {
      const rho = Math.sqrt(r * r - t * t), cl = Math.hypot(ca, cb), th = Math.atan2(cb, ca), del = Math.asin(Math.min(1, rho / cl));
      if (cb > 0) h1 = Math.min(h1, th - del); else h0 = Math.max(h0, th + del);
    }
    h0 = n + Math.max(-Math.PI / 2, Math.min(Math.PI / 2, h0 - n));
    h1 = n + Math.max(-Math.PI / 2, Math.min(Math.PI / 2, h1 - n));
    total += pl * ((Math.cos(n) + 2 * h0 * Math.sin(n) - Math.cos(2 * h0 - n)) / 4 + (Math.cos(n) + 2 * h1 * Math.sin(n) - Math.cos(2 * h1 - n)) / 4);
  }
  return total / slices;
}

test('the CPU reference converges to the horizon integral of a sphere resting on a plane, from the depth buffer alone', () => {
  const api = load();
  const r = 0.4, C = [0, r, -0.9], depth = castDepth([plane([0, 0, 0], [0, 1, 0]), sphere(C, r)]);
  for (const dir of [[1, 0], [0, 1], [-0.6, 0.8], [-1, 0]]) {
    for (const s of [0.5, 0.8, 1.2]) {
      const [x, y] = project([dir[0] * s, 0, -0.9 + dir[1] * s]);
      const where = unproject(depth, x, y);
      const v = api.referenceVisibility(view(depth), x, y, { radius: 3, hardRadius: true, ...REF });
      const ideal = idealSphereVisibility(where, C, r);
      assert.ok(Math.abs(v - ideal) <= 0.02, `${s} m toward ${dir}: reference ${v.toFixed(3)}, horizon integral of the exact sphere ${ideal.toFixed(3)}`);
    }
  }
});

test('the CPU reference matches the true form factor of a sphere resting on a plane within 0.05 where the horizons see it whole', () => {
  const api = load();
  // A floor point at horizontal distance s from the contact point sees the whole sphere above its horizon, with the form
  // factor (r / D)^2 cos(theta): D the distance to the centre and cos(theta) = r / D. The visibility is one less (a ray cast
  // against the sphere agrees to four places). A horizon integral reads a slice plane that misses the sphere's centre as
  // solid down to the floor, so a sphere seen from the side is darker than the true value by up to 0.07; the views along
  // the line from the camera to the sphere are the ones the horizons see whole.
  const r = 0.4, depth = castDepth([plane([0, 0, 0], [0, 1, 0]), sphere([0, r, -0.9], r)]);
  for (const dir of [[0, 1], [-0.6, 0.8]]) {
    for (const s of [0.5, 0.8, 1.2]) {
      const [x, y] = project([dir[0] * s, 0, -0.9 + dir[1] * s]);
      const where = unproject(depth, x, y);
      const dist = Math.hypot(where[0], where[2] + 0.9), D = Math.hypot(dist, r);
      const analytic = 1 - Math.pow(r / D, 3);
      const v = api.referenceVisibility(view(depth), x, y, { radius: 3, hardRadius: true, ...REF });
      assert.ok(Math.abs(v - analytic) <= 0.05, `${dist.toFixed(2)} m from the contact point: reference ${v.toFixed(3)}, form factor ${analytic.toFixed(3)}`);
    }
  }
});

// What the noise does to a setting: for each reference point, 16 per-pixel noise seeds. A seed gives each frame one value
// that rotates the slices and, through a hash, slides where the steps start (the first step is a fraction of a step
// long), so the gaps in the horizon search move every frame. "One frame" is the error of a frame; "8 frames" the error of
// the average of 8 consecutive frames of the same pixel, which is what TAA shows. Both are means over seeds, and the
// figure for a setting is its worst point.
function noiseTable(api, slices, steps, frames) {
  const frac = x => x - Math.floor(x);
  const scenes = [
    [castDepth([plane([0, 0, 0], [0, 1, 0]), plane([0, 0, -1.2], [0, 0, 1])]), [[0, 0, -1.1], [0, 0, -0.9], [0, 0, -0.5]], 1.5],
    [castDepth([plane([0, 0, 0], [0, 1, 0]), sphere([0, 0.4, -0.9], 0.4)]), [[0.5, 0, -0.9], [0, 0, -0.4], [-0.8, 0, -0.3], [1.2, 0, -0.9], [0, 0, 0.3]], 3],
  ];
  let worstPoint = 0, index = 0;
  for (const [depth, points, radius] of scenes) {
    for (const world of points) {
      index++;
      const [x, y] = project(world);
      const ref = api.referenceVisibility(view(depth), x, y, { radius, hardRadius: true, ...REF });
      let total = 0;
      for (let seed = 0; seed < 16; seed++) {
        const n0 = frac(seed * 0.618 + index * 0.137);
        let sum = 0;
        for (let f = 0; f < frames; f++) {
          const noise = frac(n0 + f * 0.7548776662);
          sum += api.referenceVisibility(view(depth), x, y, { radius, hardRadius: true, slices, steps, phase: noise, jitter: frac(noise * 5.83) });
        }
        total += Math.abs(sum / frames - ref);
      }
      worstPoint = Math.max(worstPoint, total / 16);
    }
  }
  return worstPoint;
}

test('the shader\'s settings stay within their measured distance of the reference, one frame and averaged over 8', () => {
  const api = load();
  // Measured (worst point, mean over 16 noise seeds), one frame / averaged over 8:
  //   2 x 3  0.138 / 0.095   (misses the 0.08 target for "low")
  //   2 x 4  0.135 / 0.060   "low"
  //   3 x 3  0.117 / 0.095
  //   4 x 4  0.074 / 0.061   "high"
  //   4 x 6  0.065 / 0.035
  // So "low" is 2 slices of 4 steps. A single frame is visibly noisy, which is why "low" is meant to be used with a
  // temporal filter and "high" is the setting to use without one.
  const low = api.settings({ quality: 'low' }), high = api.settings({ quality: 'high' });
  assert.ok(noiseTable(api, low.slices, low.steps, 8) <= 0.08, 'low, averaged over 8 frames');
  assert.ok(noiseTable(api, low.slices, low.steps, 1) <= 0.16, 'low, one frame');
  assert.ok(noiseTable(api, high.slices, high.steps, 8) <= 0.08, 'high, averaged over 8 frames');
  assert.ok(noiseTable(api, high.slices, high.steps, 1) <= 0.09, 'high, one frame');
});

// The two renderers' lighting source, read as text: what the fragment shader
// multiplies by screen occlusion is a claim about the shader, so the test
// reads the shader.
function section(source, from, to) {
  const a = source.indexOf(from), b = source.indexOf(to, a + 1);
  assert.ok(a >= 0 && b > a, `markers not found: ${from} .. ${to}`);
  return source.slice(a, b);
}

// The WebGPU PBR fragment as the renderer builds it: run the real source in a context shaped like the bundle's, then
// take WGSL_PBR_FRAGMENT and let the GTAO chunk rewrite it.
import rendererSourceSet from './scene3d-renderer-source-set.js';
function webgpuFragment(withRewrite = false) {
  const sandbox = { console: { warn() {}, log() {}, error() {} }, Math, JSON, Number, Object, Array, String, Boolean, Float32Array, Uint32Array, Uint8Array, Int32Array, ArrayBuffer, DataView, Promise, Error, Map, Set, parseInt, parseFloat, isFinite, performance: { now: () => 0 },
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, MAP_READ: 4, VERTEX: 8, STORAGE: 16, COPY_SRC: 32, INDIRECT: 64 }, GPUTextureUsage: { RENDER_ATTACHMENT: 1, COPY_SRC: 2, TEXTURE_BINDING: 4, COPY_DST: 8, STORAGE_BINDING: 16 }, GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }, GPUMapMode: { READ: 1, WRITE: 2 } };
  sandbox.window = sandbox; sandbox.globalThis = sandbox; sandbox.__gosx_scene3d_api = {}; sandbox.setTimeout = fn => { fn(); return 0; }; sandbox.clearTimeout = () => {};
  const context = vm.createContext(sandbox);
  vm.runInContext(`function sceneNumber(v, f) { var n = Number(v); return Number.isFinite(n) ? n : f; } function sceneBool(v, f) { return v == null ? f : !!v; } function clamp01(v) { return Math.max(0, Math.min(1, Number(v) || 0)); }
    function normalizeSceneKind(v) { return typeof v === "string" ? v.trim().toLowerCase() : "box"; } function normalizeSceneCameraKind(v, f) { return f; } function sceneRenderCamera(c) { return c; }
    function sceneOrthographicBounds() { return { left: -3, right: 3, top: 3, bottom: -3 }; } function queueInputSignal() {} function sceneProjectPoint() { return null; }`, context);
  const dir = new URL('./bootstrap-src/', import.meta.url);
  for (const name of ['11-scene-math.ts', '17-scene-input.ts']) vm.runInContext(fs.readFileSync(new URL(name, dir), 'utf8'), context);
  vm.runInContext(rendererSourceSet.readSceneRendererBackendSrc('webgpu'), context);
  const base = vm.runInContext('WGSL_PBR_FRAGMENT', context);
  return withRewrite ? { base, rewrite: (code, helpers) => vm.runInContext('wgpuScreenAOSource', context)(code, helpers) } : base;
}
// The PBR fragment after the renderer's own rewrite, with the chunk's helper text.
function rewritten() {
  const { base, rewrite } = webgpuFragment(true), api = load(['gtao', 'gtao-wgpu']);
  return { base, source: rewrite(base, api.webgpu.wgsl.helpers), api };
}

test('the WGSL fragment applies screen occlusion to ambient light and the image light reflections, never to a direct light', () => {
  const { base, source } = rewritten();
  assert.ok(!/screenAO|ScreenAO|Visibility\(/.test(base), 'a scene without GTAO keeps the fragment text it always had');
  assert.notEqual(source, base);
  const direct = section(source, 'for (var i = 0u; i < lightCount; i = i + 1u) {', 'Assetpipe split-sum IBL');
  assert.ok(!/screenAO|ScreenAO|Visibility\(/.test(direct), 'the direct light loop must not read screen occlusion');
  const indirect = section(source, 'Assetpipe split-sum IBL', 'var color = ambient + Lo');
  assert.match(indirect, /ambient = ambient \* gosxAmbientVisibility\(gosxAO, albedo\)/, 'ambient takes the multi-bounce visibility');
  assert.match(indirect, /gosxSpecularRadiance \+= specularEnvironment \* gosxSpecularVisibility\(NoV, gosxAO, roughness\)/, 'the environment reflection takes specular occlusion');
  assert.match(indirect, /let gosxAO = min\(ambientOcclusion, gosxScreenAOSample\(/, 'the smaller of the material and screen occlusion wins');
  for (const line of source.split('\n').filter(l => /\bLo = Lo \+|gosxSpecularRadiance \+= lit\.specular/.test(l))) {
    assert.ok(!/Visibility|screenAO|gosxAO/i.test(line), 'a direct light term reads occlusion: ' + line.trim());
  }
});

test('the equirect slot is read as the occlusion texture only while an image light is bound, so it cannot alias a real environment texture', () => {
  const { source } = rewritten();
  // The equirect environment is read in exactly two places: its own branch (hasEnvMap, taken only when no image light is
  // bound) and the occlusion sampler, which gives up unless an image light is bound.
  const readers = source.split('\n').filter(l => /envMapTex/.test(l) && !/@group/.test(l));
  assert.ok(readers.some(l => /textureSampleLevel\(envMapTex/.test(l)), 'the equirect branch still reads it');
  assert.match(section(source, 'fn gosxScreenAOSample(', 'fn gosxAmbientVisibility('), /if \(env\.screenAO <= 0\.0 \|\| env\.hasIBL == 0u\) \{ return 1\.0; \}/, 'the occlusion read needs an image light and a strength');
  assert.match(source, /if \(env\.hasIBL != 0u\) \{[\s\S]*\} else if \(env\.hasEnvMap != 0u\) \{/, 'the equirect branch is the else of the image light branch');
  const passes = read('../runtime/scene3d/webgpu-passes.ts');
  assert.match(passes, /if \(!url \|\| iblActive\) \{\s*uniformState\.envMapResources\.active = false;/, 'an image light clears the equirect environment');
  assert.match(passes, /if \(uniformState\.screenAOLive && uniformState\.screenAOView\) envMapView = uniformState\.screenAOView;/);
  assert.match(passes, /uniformState\.screenAOLive = !!\(ibl\.active && uniformState\.screenAORequest/, 'screen occlusion is live only with an image light');
  assert.match(read('../runtime/scene3d/webgpu.ts'), /"skipped:" \+ \(uniformState\.screenAORequest \? "no-image-light" : "orthographic"\)/, 'a scene that asks for it without an image light says so on the stage');
});

test('the shipped WebGPU chunk keeps the shader text the rewrite looks for, after the bundler has shortened local names', () => {
  // The bundler renames a built-in shader's locals; it leaves alone the names inside a .replace call's string literals.
  // So each marker must occur twice in the chunk: once in the WGSL, once in the literal that edits it.
  const chunk = read('../js/bootstrap-feature-scene3d-webgpu.js');
  for (const marker of [' ambient = ambient * ambientOcclusion;', 'gosxSpecularRadiance += specularEnvironment * ambientOcclusion;', 'fn gosxPBRColor(in: VertexOutput) -> vec4f {']) {
    assert.ok(chunk.split(marker).length - 1 >= 2, 'the shipped chunk holds "' + marker + '" ' + (chunk.split(marker).length - 1) + ' times; the shader and the edit literal both need it');
  }
  assert.match(chunk, /lightModel: u32,\s*"?,?\s*"?_pad3: u32,/, 'the environment struct still ends with the pad word the strength takes');
});

test('both visibility terms are exactly one at an occlusion of one, so an open pixel keeps its lit result', () => {
  const api = load();
  for (const albedo of [[0.02, 0.02, 0.02], [0.5, 0.5, 0.5], [0.9, 0.7, 0.2], [1, 1, 1]]) {
    for (const v of api.ambientVisibility(1, albedo)) assert.equal(v, 1);
  }
  for (const roughness of [0.04, 0.3, 0.7, 1]) for (const NoV of [0.05, 0.5, 1]) assert.equal(api.specularVisibility(NoV, 1, roughness), 1);
  // And they darken: a dark albedo in a crease keeps little of its ambient light, a bright one more (multi-bounce).
  assert.ok(api.ambientVisibility(0.3, [0.05, 0.05, 0.05])[0] < api.ambientVisibility(0.3, [0.9, 0.9, 0.9])[0]);
  assert.ok(api.specularVisibility(0.4, 0.3, 0.2) < 0.3, 'a glancing reflection is occluded more than the diffuse term');
});

test('the GLSL fragment applies screen occlusion to ambient light and the image light reflections, never to a direct light', () => {
  const source = read('../runtime/scene3d/webgl.ts');
  const direct = section(source, '"    vec3 Lo = vec3(0.0);', 'vec3 specularEnvironment = vec3(0.0);');
  assert.ok(!/screenAO|ScreenOcclusion|gtao/i.test(direct), 'the direct light loop must not read screen occlusion');
  const indirect = source.slice(source.indexOf('vec3 specularEnvironment = vec3(0.0);'));
  assert.match(indirect, /GOSX_SCREEN_AO/, 'the screen occlusion path is behind its own define');
  assert.match(indirect, /ambient \*= [^;]*gosxAmbientVisibility\(/);
  assert.match(indirect, /specularEnvironment \*= [^;]*gosxSpecularVisibility\(/);
  for (const line of source.split('\n').filter(l => /\bLo \+= |gosxSpecularRadiance \+= lit\.specular/.test(l))) {
    assert.ok(!/Visibility|screenAO/i.test(line), 'a direct light term reads occlusion: ' + line.trim());
  }
});

// samplerCount counts the sampler uniforms a GLSL source declares once the
// "#if NAME" / "#if !NAME" blocks are resolved for the defines the source sets.
function samplerCount(source) {
  const defined = name => new RegExp('#define ' + name + ' 1').test(source);
  const stack = [];
  let count = 0;
  for (const line of source.split('\n')) {
    const t = line.trim();
    let m;
    if ((m = /^#if\s+(!?)(GOSX_HDR_IBL|GOSX_SCREEN_AO)\b/.exec(t))) { stack.push(defined(m[2]) === (m[1] !== '!')); continue; }
    if (t.startsWith('#else')) { stack[stack.length - 1] = !stack[stack.length - 1]; continue; }
    if (t.startsWith('#endif')) { stack.pop(); continue; }
    if (stack.some(on => !on)) continue;
    const s = /^uniform\s+(?:(?:highp|mediump|lowp)\s+)?sampler\w*\s+\w+(?:\[(\d+)\])?\s*;/.exec(t);
    if (s) count += s[1] ? Number(s[1]) : 1;
  }
  return count;
}

test('with screen occlusion on, the WebGL PBR program still declares 16 samplers or fewer and gives up the irradiance cube for it', () => {
  const source = read('../runtime/scene3d/webgl.ts') + read('../runtime/scene3d/webgl-brdf.ts');
  // The program text for the define: the sampler block as the renderer assembles it.
  const block = section(source, 'uniform samplerCube u_iblIrradiance;', 'uniform sampler');
  assert.match(source, /#if !GOSX_SCREEN_AO[\s\S]{0,80}uniform samplerCube u_iblIrradiance;/, 'the irradiance cube is declared only without screen occlusion');
  assert.match(source, /#if GOSX_SCREEN_AO[\s\S]{0,200}uniform sampler2D u_screenAO;/, 'the occlusion texture takes its place');
  assert.match(source, /uniform vec3 u_iblSH\[9\];/, 'diffuse image light is nine spherical harmonic coefficients in uniforms');
  assert.ok(block.length > 0);
  const fragment = read('../runtime/scene3d/webgl.ts');
  const start = fragment.indexOf('SCENE_PBR_FRAGMENT_SOURCE');
  assert.ok(start >= 0);
  const withAO = '#define GOSX_HDR_IBL 1\n#define GOSX_SCREEN_AO 1\n' + fragment.slice(start);
  const without = '#define GOSX_HDR_IBL 1\n' + fragment.slice(start);
  assert.ok(samplerCount(withAO) <= 16, 'samplers with screen occlusion: ' + samplerCount(withAO));
  assert.equal(samplerCount(withAO), samplerCount(without), 'the net sampler count does not change');
});

test('with screen occlusion on, the WebGPU PBR fragment binds no more textures than without it, and 16 or fewer', () => {
  const { base, source: rewrittenSource, api } = rewritten();
  const count = text => [...text.matchAll(/@group\((\d)\) @binding\((\d+)\) var (\w+): (texture_\w+)/g)].length;
  const without = count(base), withAO = count(rewrittenSource);
  assert.ok(without >= 12, 'the counter found ' + without + ' texture bindings');
  assert.equal(withAO, without, 'the occlusion texture reuses a slot');
  assert.ok(withAO <= 16, 'the PBR fragment binds ' + withAO + ' textures');
  assert.match(api.webgpu.wgsl.helpers, /textureLoad\(envMapTex/, 'the occlusion texture is read from the equirect slot, binding 13');
  assert.match(base, /@group\(0\) @binding\(13\) var envMapTex: texture_2d<f32>;/, 'binding 13 is a 2D float texture, the type the occlusion texture has');
});

const fib = (i, count) => { const y = 1 - (i + 0.5) / count * 2, r = Math.sqrt(Math.max(0, 1 - y * y)), a = i * 2.399963229728653; return [Math.cos(a) * r, y, Math.sin(a) * r]; };
function shCodes(api, cube, count = 48) {
  const sh = api.projectIrradianceSH(cube, 2048);
  assert.equal(sh.length, 27, 'nine RGB coefficients');
  let worst = 0, peak = 0;
  for (let i = 0; i < count; i++) {
    const n = fib(i, count), ref = cube(n);
    worst = Math.max(worst, Math.abs(api.evaluateIrradianceSH(sh, n)[0] - ref));
    peak = Math.max(peak, ref);
  }
  return worst / peak * 255; // the brightest irradiance on the sphere maps to code 255
}

test('the spherical harmonic projection reproduces an irradiance of order two exactly', () => {
  // Nine coefficients span every function up to order two, so the fit must give it back to a hundredth of a code.
  const order2 = n => 0.4 + 0.3 * n[1] + 0.2 * n[0] * n[2] + 0.15 * (3 * n[1] * n[1] - 1) + 0.1 * n[0];
  assert.ok(shCodes(load(), order2) <= 0.05);
});

test('the spherical harmonic irradiance matches the cube of a sunlit sky within 3 of 255 on a lit sphere', () => {
  const api = load();
  // Bright zenith, dim horizon and a warm sun lobe, as the irradiance cube holds it: the cosine convolution of the radiance.
  const radiance = d => 0.25 + 0.55 * Math.max(0, d[1]) + 1.6 * Math.pow(Math.max(0, d[0] * 0.6 + d[1] * 0.64 + d[2] * 0.48), 24);
  const cube = n => {
    let sum = 0;
    for (let j = 0; j < 6000; j++) { const d = fib(j, 6000), c = d[0] * n[0] + d[1] * n[1] + d[2] * n[2]; if (c > 0) sum += radiance(d) * c; }
    return sum * 4 * Math.PI / 6000 / Math.PI;
  };
  // Order two cannot hold a strong sun lobe exactly: it leaves about 2 codes. The bound is 3 here; the GPU test
  // (TestGTAOOnTheGPU) reads the real cube against the real coefficients and holds the specified 2.
  const codes = shCodes(api, cube);
  assert.ok(codes <= 3, 'worst difference ' + codes.toFixed(2) + ' of 255');
});

test('the depth pass takes every opaque kind and no blended one', () => {
  const api = load();
  const opaque = { mesh: { id: 'wall' }, skinned: { id: 'player', skin: true }, instanced: { id: 'boxes' }, crowd: { id: 'fans' } };
  const lists = {
    meshes: { opaque: [opaque.mesh, opaque.skinned], alpha: [{ id: 'glass' }], additive: [{ id: 'glow' }] },
    instanced: { opaque: [opaque.instanced], alpha: [{ id: 'blobs' }], additive: [] },
    crowds: { opaque: [opaque.crowd], alpha: [{ id: 'ghost-fans' }], additive: [] },
  };
  const plan = api.depthPlan(lists);
  assert.deepEqual([...plan.meshes].map(o => o.id), ['wall', 'player']);
  assert.deepEqual([...plan.instanced].map(o => o.id), ['boxes']);
  assert.deepEqual([...plan.crowds].map(o => o.id), ['fans']);
  const all = [...plan.meshes, ...plan.instanced, ...plan.crowds].map(o => o.id);
  for (const blended of ['glass', 'glow', 'blobs', 'ghost-fans']) assert.ok(!all.includes(blended), blended + ' is blended and must not write occlusion depth');
});

test('both renderers draw the depth pass from the opaque lists, with the unjittered camera, before the main pass', () => {
  const gpu = read('../runtime/scene3d/gtao-wgpu.ts');
  assert.match(gpu, /drawList\.opaque/, 'WebGPU reads the opaque list');
  assert.match(gpu, /unjittered/i, 'the depth pass says which camera it uses');
  const gl = read('../runtime/scene3d/gtao-gl.ts');
  assert.match(gl, /unjittered/i);
  assert.match(gl, /EXT_color_buffer_float/, 'WebGL asks for float render targets');
  assert.match(gl, /RGBA8/, 'and packs occlusion and depth into RGBA8 without them');
});
