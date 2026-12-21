import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

interface TypeScriptModule {
  readonly ScriptTarget: { readonly ES2022: number };
  readonly ModuleKind: { readonly None: number };
  transpileModule(
    source: string,
    options: { readonly compilerOptions: { readonly target: number; readonly module: number } },
  ): { readonly outputText: string };
}

interface DualLobeConfig {
  readonly numSamples?: number;
  readonly narrowWeight?: number;
  readonly wideWeight?: number;
}

interface DualLobeKernel {
  readonly sampleCount: number;
  readonly narrowWeight: number;
  readonly wideWeight: number;
  readonly narrowKernel: Float32Array;
  readonly wideKernel: Float32Array;
}

interface HairIntegrationDescriptor {
  readonly version: number;
  readonly visBuffer: {
    readonly depthInput: string;
    readonly normalRoughnessInput: string;
    readonly diffuseAlbedoInput: string;
    readonly hairSSSMask: string;
    readonly diffuseOutput: string;
  };
  readonly forward: {
    readonly positionAttribute: string;
    readonly tangentAttribute: string;
    readonly viewDirection: string;
    readonly lightDirection: string;
    readonly hairMaterial: string;
  };
  readonly hooks: {
    readonly dualLobeSSS: string;
    readonly dualLobeKernel: string;
    readonly marschnerHair: string;
  };
}

interface HairRuntimeAPI {
  readonly WGSL_SSS_DUAL_LOBE_HOOKS: string;
  readonly WGSL_MARSCHNER_HAIR_WGSL: string;
  readonly HAIR_SSS_INTEGRATION_DESCRIPTOR: HairIntegrationDescriptor;
  computeSeparableDualLobeSSSKernel(config?: DualLobeConfig): DualLobeKernel;
}

interface TestWindow {
  __gosx_scene3d_hair_sss_wgpu_api?: HairRuntimeAPI;
}

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDirectory, "..", "..");
const runtimeRequire = createRequire(path.join(repoRoot, "client", "runtime", "package.json"));
const typescript = runtimeRequire("typescript") as TypeScriptModule;

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function extractWGSLFunction(wgsl: string, name: string): string {
  const marker = `fn ${name}(`;
  const start = wgsl.indexOf(marker);
  assert.notEqual(start, -1, `missing WGSL function ${name}`);
  const openBrace = wgsl.indexOf("{", start);
  assert.notEqual(openBrace, -1, `missing body for WGSL function ${name}`);
  let depth = 0;
  for (let index = openBrace; index < wgsl.length; index++) {
    if (wgsl[index] === "{") depth++;
    if (wgsl[index] === "}" && --depth === 0) return wgsl.slice(start, index + 1);
  }
  throw new Error(`unbalanced WGSL function ${name}`);
}

function extractWGSLTemplate(source: string, name: string): string {
  const template = source.match(new RegExp("const " + name + "\\s*=\\s*`([\\s\\S]*?)`;"));
  assert.ok(template, `${name} template is missing`);
  return template![1]!;
}

function loadHairAPI(): HairRuntimeAPI {
  const source = readRepoFile("client/runtime/scene3d/hair-sss-wgpu.ts");
  const compiled = typescript.transpileModule(source, {
    compilerOptions: {
      target: typescript.ScriptTarget.ES2022,
      module: typescript.ModuleKind.None,
    },
  }).outputText;
  const testWindow: TestWindow = {};
  vm.runInNewContext(compiled, { window: testWindow }, { filename: "hair-sss-wgpu.ts" });
  assert.ok(testWindow.__gosx_scene3d_hair_sss_wgpu_api, "hair SSS runtime API was not installed");
  return testWindow.__gosx_scene3d_hair_sss_wgpu_api!;
}

test("Turquin/Kulla-Conty compensation is available without changing legacy direct GGX", () => {
  const brdfSource = readRepoFile("client/runtime/scene3d/webgpu-brdf.ts");
  const wgsl = extractWGSLTemplate(brdfSource, "WGSL_BRDF");
  const multiscatter = extractWGSLTemplate(brdfSource, "WGSL_PBR_BRDF_MULTISCATTER");
  const compensation = extractWGSLFunction(multiscatter, "gosxKullaContyCompensation");
  assert.match(compensation, /let Ems = 1\.0 - dfg\.x - dfg\.y;/);
  assert.match(compensation, /let Favg = F0 \+ \(vec3f\(1\.0\) - F0\) \/ 21\.0;/);
  assert.match(compensation, /Ems \* FssEss \* Favg \/ \(vec3f\(1\.0\) - Ems \* Favg\)/);
  assert.match(extractWGSLFunction(multiscatter, "gosxEnergyCompensatedGGX"), /FssEss \+ gosxKullaContyCompensation/);
  assert.match(extractWGSLFunction(wgsl, "gosxMultiscatter"), /let Ems = 1\.0 - dfg\.x - dfg\.y;/);

  const legacyDirect = extractWGSLFunction(wgsl, "gosxDirectBRDF");
  assert.match(legacyDirect, /distributionGGX\(N, H, roughness\)/);
  assert.doesNotMatch(legacyDirect, /gosxKullaContyCompensation|gosxMultiscatter/);
});

test("thin-film helper returns spectral RGB while keeping the original shader entry point", () => {
  const brdfSource = readRepoFile("client/runtime/scene3d/webgpu-brdf.ts");
  const wgsl = extractWGSLTemplate(brdfSource, "WGSL_BRDF");
  const multiscatter = extractWGSLTemplate(brdfSource, "WGSL_PBR_BRDF_MULTISCATTER");
  assert.match(extractWGSLFunction(wgsl, "gosxEvalSensitivity"), /xyzToRgb \* xyz/);
  assert.match(extractWGSLFunction(multiscatter, "gosxThinFilmSpectral"), /gosxEvalSensitivity/);
  assert.match(extractWGSLFunction(wgsl, "gosxThinFilm"), /gosxEvalSensitivity/);
  assert.match(wgsl, /fn gosxThinFilm\(outsideIOR: f32, eta2: f32, thinFilmThickness: f32, baseF0: vec3f, cosTheta1: f32\) -> vec3f/);
});

test("dual-lobe SSS kernels and VisBuffer/forward Marschner hooks are exposed", () => {
  const api = loadHairAPI();
  const kernel = api.computeSeparableDualLobeSSSKernel({ numSamples: 9, narrowWeight: 3, wideWeight: 2 });
  assert.equal(kernel.sampleCount, 9);
  assert.equal(kernel.narrowWeight, 0.6);
  assert.equal(kernel.wideWeight, 0.4);
  assert.equal(kernel.narrowKernel.length, 15 * 4);
  assert.equal(kernel.wideKernel.length, 15 * 4);
  assert.notDeepEqual(Array.from(kernel.narrowKernel), Array.from(kernel.wideKernel));
  const narrowRedSum = Array.from({ length: kernel.sampleCount }, (_, index) => kernel.narrowKernel[index * 4]!)
    .reduce((sum, weight) => sum + weight, 0);
  assert.ok(Math.abs(narrowRedSum - 1) < 1e-5, `narrow kernel should conserve energy, got ${narrowRedSum}`);

  const descriptor = api.HAIR_SSS_INTEGRATION_DESCRIPTOR;
  assert.equal(descriptor.version, 1);
  assert.equal(descriptor.visBuffer.depthInput, "depth");
  assert.equal(descriptor.visBuffer.normalRoughnessInput, "normalRoughness");
  assert.equal(descriptor.visBuffer.hairSSSMask, "normalRoughness.a");
  assert.equal(descriptor.forward.tangentAttribute, "tangent");
  assert.equal(descriptor.forward.hairMaterial, "HairMaterialParams");
  assert.equal(descriptor.hooks.dualLobeSSS, "gosxDualLobeSSS");
  assert.equal(descriptor.hooks.dualLobeKernel, "computeSeparableDualLobeSSSKernel");
  assert.equal(descriptor.hooks.marschnerHair, "marschnerHairBSDF");
  assert.match(api.WGSL_SSS_DUAL_LOBE_HOOKS, /mix\(baseColor, blurred, clamp\(mask, 0\.0, 1\.0\)\)/);
  assert.match(api.WGSL_MARSCHNER_HAIR_WGSL, /fn marschnerHairBSDF\(/);
  assert.match(api.WGSL_MARSCHNER_HAIR_WGSL, /fn hairDeepOpacityShadow\(/);
});

test("dual-lobe weights remain normalized for empty inputs", () => {
  const kernel = loadHairAPI().computeSeparableDualLobeSSSKernel({ narrowWeight: 0, wideWeight: 0 });
  assert.equal(kernel.narrowWeight, 1);
  assert.equal(kernel.wideWeight, 0);
  assert.equal(kernel.narrowWeight + kernel.wideWeight, 1);
});

