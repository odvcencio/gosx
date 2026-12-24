import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { transpileScene3DSource } = require("./scene3d-test-source.ts");

const repoRoot = path.resolve(__dirname, "../..");

function transpileOptionalChunks() {
  return transpileScene3DSource("../runtime/scene3d/optional-chunks.ts");
}

function runGoRoundTripFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-lazy-rt-"));
  const progPath = path.join(tmpDir, "main.go");
  const goSrc = `package main

import (
	"encoding/json"
	"fmt"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/scene"
)

func main() {
	baseProps := scene.Props{
		Width: 800, Height: 600,
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.25},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}},
			scene.DirectionalLight{ID: "sun", Intensity: 1.0, Direction: scene.Vec3(1, 2, 3)},
		),
	}
	disabledProps := baseProps
	disabledProps.Environment.VisBuffer = &scene.VisBufferConfig{Enabled: false}
	disabledProps.Environment.VSM = &scene.VSMConfig{Enabled: false}
	disabledProps.Environment.GI = &scene.GIConfig{Enabled: false}
	disabledProps.Environment.PathTracer = &scene.PathTracerConfig{Enabled: false}
	disabledProps.Environment.TAAU = &scene.TAAUConfig{Enabled: false}
	disabledProps.Environment.HairSSS = &scene.HairSSSConfig{Enabled: false}
	disabledProps.Environment.ElioVFX = &scene.ElioVFXConfig{Enabled: false}
	disabledProps.Environment.ElioSynth = &scene.ElioSynthConfig{Enabled: false}
	disabledProps.Environment.FloatingOrigin = &scene.FloatingOriginConfig{Enabled: false}
	disabledProps.Environment.WorldStream = &scene.WorldStreamConfig{Enabled: false}
	disabledProps.Environment.PipelineIDBCache = &scene.PipelineIDBCacheConfig{Enabled: false}

	lazyFeatureProps := scene.Props{
		Width: 1280, Height: 720,
		Environment: scene.Environment{
			VisBuffer:        &scene.VisBufferConfig{Enabled: true},
			VSM:              &scene.VSMConfig{Enabled: true, VirtualResolution: 8192, PageSize: 128},
			GI:               &scene.GIConfig{Enabled: true, Mode: "hybrid", CascadeCount: 4},
			PathTracer:       &scene.PathTracerConfig{Enabled: true, MaxBounces: 4, SVGF: true},
			TAAU:             &scene.TAAUConfig{Enabled: true, RenderScale: 0.75},
			HairSSS:          &scene.HairSSSConfig{Enabled: true, HairMarschner: true, LTCAreaLights: true},
			ElioVFX:          &scene.ElioVFXConfig{Enabled: true, MaxParticles: 4096},
			ElioSynth:        &scene.ElioSynthConfig{Enabled: true, Resolution: 512},
			FloatingOrigin:   &scene.FloatingOriginConfig{Enabled: true, CellSize: 512},
			WorldStream:      &scene.WorldStreamConfig{Enabled: true, CellSize: 512},
			PipelineIDBCache: &scene.PipelineIDBCacheConfig{Enabled: true, MaxEntries: 64},
			AreaLights: []scene.AreaLight{
				{ID: "key", Shape: scene.AreaLightShapeRect, Width: 2, Height: 1, Intensity: 3, Color: "#ffffff"},
			},
		},
		PostFX: scene.PostFX{Effects: []scene.PostEffect{scene.WBOIT{}}},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}},
		),
	}

	manifest := &buildmanifest.Manifest{}
	manifest.Runtime.BootstrapFeatureScene3D = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.base.js", Hash: "base"}
	manifest.Runtime.BootstrapFeatureScene3DPostFXWebGPU = buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-postfx-webgpu.pf1.js", Hash: "pf1", Integrity: "sha384-postfx"}
	manifest.Runtime.Features = map[string]buildmanifest.HashedAsset{}
	for _, spec := range island.LazyChunkSpecs() {
		manifest.Runtime.Features[spec.FeatureName] = buildmanifest.HashedAsset{
			File:      "bootstrap-feature-" + spec.FeatureName + ".h9.js",
			Hash:      "h9",
			Integrity: "sha384-" + spec.Key,
		}
	}

	renderHTML := func(props json.RawMessage) string {
		r := island.NewRenderer("main")
		if err := r.ApplyBuildManifest(manifest, "/assets"); err != nil {
			panic(err)
		}
		r.RenderEngine(engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: props}, gosx.Text(""))
		return gosx.RenderHTML(r.BootstrapScript())
	}

	baseIR, _ := json.Marshal(baseProps.SceneIR())
	disabledIR, _ := json.Marshal(disabledProps.SceneIR())
	lazyIR, _ := json.Marshal(lazyFeatureProps.SceneIR())

	out, _ := json.Marshal(map[string]any{
		"baseIR":         json.RawMessage(baseIR),
		"disabledIR":     json.RawMessage(disabledIR),
		"lazyIR":     json.RawMessage(lazyIR),
		"baseProps":      json.RawMessage(baseProps.RawPropsJSON()),
		"lazyFeatureProps":  json.RawMessage(lazyFeatureProps.RawPropsJSON()),
		"baseHTML":       renderHTML(baseProps.RawPropsJSON()),
		"disabledHTML":   renderHTML(disabledProps.RawPropsJSON()),
		"lazyHTML":   renderHTML(lazyFeatureProps.RawPropsJSON()),
	})
	fmt.Println(string(out))
}
`;
  fs.writeFileSync(progPath, goSrc, "utf8");
  try {
    const env = Object.assign({}, process.env, { GOWORK: "off" });
    const stdout = execFileSync("go", ["run", progPath], { cwd: repoRoot, env, encoding: "utf8" });
    return JSON.parse(stdout);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseFeatureScriptDataset(html: string) {
  const match = html.match(/<script[^>]*data-gosx-script="feature-scene3d"[^>]*>/);
  assert.ok(match, "expected <script data-gosx-script=\"feature-scene3d\"> tag");
  const tag = match[0];
  const dataset: Record<string, string> = {};
  const attrs: Record<string, string> = {};
  const attrRe = /(data-gosx-scene3d-([a-z0-9-]+)-(url|integrity))="([^"]*)"/g;
  let m;
  while ((m = attrRe.exec(tag)) !== null) {
    const attrName = m[1];
    const key = m[2];
    const suffix = m[3];
    const value = m[4];
    attrs[attrName] = value;
    const camel = "gosxScene3d" + key.split("-").map(p => p.charAt(0).toUpperCase() + p.slice(1)).join("") + suffix.charAt(0).toUpperCase() + suffix.slice(1);
    dataset[camel] = value;
  }
  return { dataset, attrs };
}

type InjectedScript = {
  attrs: Record<string, string>;
  setAttribute(key: string, value: string): void;
  onload(): void;
  onerror(error: { message: string }): void;
};

// LazyChunksAPI is the part of optional-chunks.ts that these tests call.
interface LazyChunksAPI {
  lazyChunkSpecs: { key: string }[];
  detectLazyChunks(scene: object): string[];
  loadLazyChunks(scene: object, options?: { mount: object }): Promise<{ requested: string[]; loaded: string[]; failed: { key: string; error: string }[] }>;
  ensureLazyChunkLoaded(key: string, options?: { resolveChunk(): string; throwOnError: boolean }): Promise<{ status: string; url: string; integrity: string }>;
  getLazyChunkTelemetry(): { dedupHits: number; entries: Record<string, { status: string }> };
}

function createHarness(
  scriptMeta: ReturnType<typeof parseFeatureScriptDataset> | null,
  opts: { onAppend?(script: InjectedScript, win: Record<string, unknown>): void } = {},
) {
  const code = transpileOptionalChunks();
  const window: Context & { __gosx_scene3d_api: LazyChunksAPI } = { __gosx_scene3d_api: {} as LazyChunksAPI, __gosx: { reportIssue(issue: unknown) { reportedIssues.push(issue); } } };
  const reportedIssues: unknown[] = [];
  const appendedScripts: InjectedScript[] = [];
  const dispatchedEvents: FakeCustomEvent[] = [];
  let queryCalls = 0;

  const featureScriptTag = scriptMeta ? {
    dataset: scriptMeta.dataset,
    getAttribute(name: string) { return scriptMeta.attrs[name] || null; },
  } : null;

  const document = {
    querySelector(selector: string) {
      queryCalls++;
      if (selector === 'script[data-gosx-script="feature-scene3d"]') return featureScriptTag;
      return null;
    },
    createElement(tag: string) {
      assert.equal(tag, "script");
      const el: Pick<InjectedScript, "attrs" | "setAttribute"> = {
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = String(v); },
      };
      return el;
    },
    head: {
      appendChild(scriptEl: InjectedScript) {
        appendedScripts.push(scriptEl);
        queueMicrotask(() => {
          if (opts.onAppend) {
            opts.onAppend(scriptEl, window);
          } else {
            const name = scriptEl.attrs["data-gosx-script"] || "";
            const key = name.replace(/^feature-scene3d-/, "");
            const apiMap: Record<string, string> = {
              "visbuffer": "__gosx_scene3d_visbuffer_wgpu_api",
              "vsm": "__gosx_scene3d_vsm_wgpu_api",
              "taau": "__gosx_scene3d_taau_wgpu_api",
              "hair-sss": "__gosx_scene3d_hair_sss_wgpu_api",
              "gpu-bvh": "__gosx_scene3d_bvh_wgpu_api",
              "gi": "__gosx_scene3d_gi_wgpu_api",
              "pathtracer": "__gosx_scene3d_pathtracer_wgpu_api",
              "elio-vfx": "__gosx_scene3d_elio_vfx_api",
              "elio-synth": "__gosx_scene3d_elio_synth_api",
              "world-stream": "__gosx_scene3d_world_stream_api",
              "pipeline-idb-cache": "__gosx_scene3d_pipeline_idb_cache_api",
              "postfx-webgpu": "__gosx_scene3d_postfx_webgpu_api",
            };
            if (apiMap[key]) window[apiMap[key]] = { ready: true, key };
            if (typeof scriptEl.onload === "function") scriptEl.onload();
          }
        });
      },
    },
  };

  class FakeCustomEvent {
    declare type: string;
    declare detail: unknown;
    constructor(type: string, init?: { detail: unknown }) {
      this.type = type;
      this.detail = init && init.detail;
    }
  }

  const context = vm.createContext({
    window,
    document,
    console: { error() {}, warn() {}, log() {} },
    Date, setTimeout, clearTimeout,
    applyScenePostUniformsCommand() {},
    CustomEvent: FakeCustomEvent,
    ensureSceneGatedFeatureLoaded() { return Promise.resolve({}); },
    gosxApplyCurrentScriptNonce(s: InjectedScript) { s.setAttribute("nonce", "test-nonce"); },
  });
  vm.runInContext(code, context);
  return {
    api: window.__gosx_scene3d_api,
    window,
    appendedScripts,
    reportedIssues,
    dispatchedEvents,
    mount: { dispatchEvent(ev: FakeCustomEvent) { dispatchedEvents.push(ev); } },
    getQueryCalls: () => queryCalls,
  };
}

test("chunks.json lazy chunks match optional-chunks.ts specs", () => {
  const chunks = JSON.parse(fs.readFileSync(path.join(repoRoot, "client/js/bootstrap-src/chunks.json"), "utf8"));
  const chunkNames = new Set(chunks.chunks.map((c: { name: string }) => c.name));
  const h = createHarness(null);
  for (const spec of h.api.lazyChunkSpecs) {
    const expectedFile = `bootstrap-feature-scene3d-${spec.key}.js`;
    assert.ok(chunkNames.has(expectedFile), `chunks.json missing ${expectedFile}`);
  }
});

test("default and disabled scenes emit 0 extra bytes and trigger 0 chunk loads", async () => {
  const rt = runGoRoundTripFixture();
  assert.equal(JSON.stringify(rt.baseIR), JSON.stringify(rt.disabledIR), "disabled lazy fields must emit 0 SceneIR bytes");
  assert.equal(rt.baseHTML, rt.disabledHTML, "disabled lazy fields must emit 0 HTML bytes");
  assert.equal(rt.baseHTML.includes("data-gosx-scene3d-visbuffer-url"), false);
  assert.equal(rt.baseHTML.includes("data-gosx-scene3d-gpu-bvh-url"), false);
  assert.equal(rt.baseHTML.includes("data-gosx-scene3d-world-stream-url"), false);
  assert.equal(rt.baseHTML.includes("data-gosx-scene3d-pipeline-idb-cache-url"), false);

  const h = createHarness(null);
  assert.deepEqual(Array.from(h.api.detectLazyChunks(rt.baseProps)), []);
  assert.deepEqual(Array.from(h.api.detectLazyChunks(rt.baseIR)), []);
  assert.deepEqual(Array.from(h.api.detectLazyChunks({ environment: { visBuffer: { enabled: false }, gi: { enabled: false } } })), []);

  const res = await h.api.loadLazyChunks(rt.baseProps);
  assert.deepEqual(JSON.parse(JSON.stringify(res)), { requested: [], loaded: [], failed: [] });
  assert.equal(h.getQueryCalls(), 0, "default scene must perform zero DOM queries");
  assert.equal(h.appendedScripts.length, 0, "default scene must inject zero <script> tags");
});

test("full round-trip Go -> SceneIR -> HTML -> optional-chunks demand loading with SRI & deduplication", async () => {
  const rt = runGoRoundTripFixture();
  const meta = parseFeatureScriptDataset(rt.lazyHTML);
  const h = createHarness(meta);

  const detectedFromIR = h.api.detectLazyChunks(rt.lazyIR);
  const detectedFromProps = h.api.detectLazyChunks(rt.lazyFeatureProps);
  const expectedKeys = [
    "visbuffer",
    "vsm",
    "taau",
    "hair-sss",
    "gpu-bvh",
    "gi",
    "pathtracer",
    "elio-vfx",
    "elio-synth",
    "world-stream",
    "pipeline-idb-cache",
    "postfx-webgpu",
  ];
  assert.deepEqual(Array.from(detectedFromIR), expectedKeys);
  assert.deepEqual(Array.from(detectedFromProps), expectedKeys);

  // Trigger two concurrent loads of the same SceneIR bundle to prove in-flight promise deduplication.
  const p1 = h.api.loadLazyChunks(rt.lazyIR, { mount: h.mount });
  const p2 = h.api.loadLazyChunks(rt.lazyIR, { mount: h.mount });
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.deepEqual(Array.from(r1.failed), []);
  assert.deepEqual(Array.from(r2.failed), []);
  assert.deepEqual(Array.from(r1.requested), expectedKeys);
  assert.equal(h.appendedScripts.length, expectedKeys.length, "deduplication must inject each chunk script once");

  for (const key of expectedKeys) {
    const scriptEl = h.appendedScripts.find(s => s.attrs["data-gosx-script"] === `feature-scene3d-${key}`);
    assert.ok(scriptEl, `missing injected script for ${key}`);
    assert.equal(scriptEl.attrs.crossorigin, "anonymous");
    assert.equal(scriptEl.attrs.referrerpolicy, "no-referrer");
    assert.equal(scriptEl.attrs.nonce, "test-nonce");
    assert.ok(scriptEl.attrs.integrity && scriptEl.attrs.integrity.startsWith("sha384-"), `missing SRI integrity for ${key}`);
    assert.ok(scriptEl.attrs.src.startsWith("/assets/runtime/bootstrap-feature-scene3d-"), `unexpected URL ${scriptEl.attrs.src}`);
  }

  const telemetry = h.api.getLazyChunkTelemetry();
  assert.ok(telemetry.dedupHits >= expectedKeys.length, `expected deduplicated hits >= ${expectedKeys.length}, got ${telemetry.dedupHits}`);
  for (const key of expectedKeys) {
    assert.equal(telemetry.entries[key].status, "loaded");
  }
  assert.ok(h.dispatchedEvents.some(e => e.type === "gosx:scene3d:lazy-chunks-ready"));

  // Subsequent load after APIs are published resolves immediately as already-loaded with zero new scripts.
  const r3 = await h.api.loadLazyChunks(rt.lazyIR);
  assert.deepEqual(Array.from(r3.failed), []);
  assert.equal(h.appendedScripts.length, expectedKeys.length);
  assert.equal(h.api.getLazyChunkTelemetry().entries["visbuffer"].status, "already-loaded");
});

test("optional-chunks reports missing URLs and failed loads cleanly and allows retry", async () => {
  let failOnce = true;
  const h = createHarness({
    dataset: { gosxScene3dVisbufferUrl: "/assets/visbuffer.js", gosxScene3dVisbufferIntegrity: "sha384-vb" },
    attrs: { "data-gosx-scene3d-visbuffer-url": "/assets/visbuffer.js", "data-gosx-scene3d-visbuffer-integrity": "sha384-vb" },
  }, {
    onAppend(scriptEl, win) {
      if (failOnce) {
        failOnce = false;
        scriptEl.onerror({ message: "network timeout" });
        return;
      }
      win.__gosx_scene3d_visbuffer_wgpu_api = { ready: true };
      scriptEl.onload();
    },
  });

  // Unadvertised chunk (vsm) + transient failure (visbuffer).
  const first = await h.api.loadLazyChunks({ visBuffer: { enabled: true }, vsm: { enabled: true } });
  assert.equal(first.loaded.length, 0);
  assert.equal(first.failed.length, 2);
  assert.equal(h.reportedIssues.length, 2);
  assert.equal(h.api.getLazyChunkTelemetry().entries["visbuffer"].status, "failed");
  assert.equal(h.api.getLazyChunkTelemetry().entries["vsm"].status, "missing-url");

  // Retry visbuffer after transient failure recovers cleanly.
  const retry = await h.api.ensureLazyChunkLoaded("visbuffer");
  assert.equal(retry.status, "loaded");
  assert.equal(h.api.getLazyChunkTelemetry().entries["visbuffer"].status, "loaded");
});

// The post chain and the ocean were part of the renderer chunks, which have a
// default address, so a page that writes its own script tags must keep them.
for (const [key, name] of [["webgpu-post", "the WebGPU post chain"], ["webgl-ocean", "the WebGL2 ocean"], ["webgpu-ocean", "the WebGPU ocean"]]) test(`a page that lists no address for ${name} loads it from the default path`, async () => {
  const listed: Record<string, string> = { [`data-gosx-scene3d-${key}-url`]: "/assets/part.js", [`data-gosx-scene3d-${key}-integrity`]: "sha384-part" };
  for (const [name, tag, url, integrity] of [
    ["no tag", null, `/gosx/bootstrap-feature-scene3d-${key}.js`, ""],
    ["tag without the address", { dataset: {}, attrs: {} }, `/gosx/bootstrap-feature-scene3d-${key}.js`, ""],
    ["tag with the address", { dataset: {}, attrs: listed }, "/assets/part.js", "sha384-part"],
  ] as const) {
    const h = createHarness(tag, {
      onAppend(script, win) {
        win[`__gosx_scene3d_${key.replace("-", "_")}_api`] = { ready: true };
        script.onload();
      },
    });
    const api = h.api;
    const result = await api.ensureLazyChunkLoaded(key);
    assert.equal(result.status, "loaded", name);
    assert.equal(result.url, url, name);
    assert.equal(result.integrity, integrity, name);
    assert.equal(h.appendedScripts.length, 1, name);
  }
});

test("XR stays opt-in and exposes the compiled stereo session adapter before a gesture", async () => {
  const { readBuilt } = await import("./built-runtime.mts");
  const h = createHarness(null, {
    onAppend(script: { onload(): void }, window: object) {
      vm.runInNewContext(readBuilt("bootstrap-feature-scene3d-xr.js", "utf8"), { window });
      script.onload();
    },
  });
  const api = h.api;
  assert.ok(!api.detectLazyChunks({}).includes("xr"));
  assert.equal(h.appendedScripts.length, 0);
  const opts = { resolveChunk: () => "/gosx/bootstrap-feature-scene3d-xr.js", throwOnError: true };
  await api.ensureLazyChunkLoaded("xr", opts);
  assert.equal(typeof (h.window as typeof h.window & { __gosx_scene3d_xr_api: { startSession: unknown } }).__gosx_scene3d_xr_api.startSession, "function");
  await api.ensureLazyChunkLoaded("xr", opts);
  assert.equal(h.appendedScripts.length, 1);
});
