package runtimebundle

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

var scene3DFrontierWGSLFiles = []string{
	"taau-wgpu.ts",
	"dof-wgpu.ts",
	"webgpu-bloom.ts",
	"sw-raster-wgpu.mts",
	"visbuffer-tile-classify.mts",
	"cluster-hierarchy-wgpu.mts",
	"cluster-material-tiles-wgpu.mts",
	"cluster-shadow-pages-wgpu.mts",
	"radiance-cascades-wgpu.mts",
	"optics-tonemap-wgpu.mts",
	"vsm-wgpu.ts",
	"volumetrics-wgpu.ts",
	"hair-sss-wgpu.ts",
	"splat-wgsl.ts",
	"splat-sort-wgsl.ts",
	"splat-relight-wgsl.ts",
	"visbuffer-wgpu.ts",
	"gi-wgpu.ts",
	"pathtracer-wgpu.ts",
	"neural-radiance-cache-wgpu.ts",
	"studio-ibl-wgpu.mts",
	"planar-reflector-wgpu.mts",
	"selena-effect-wgpu.mts",
	"foliage-wgpu.mts",
	"water-wakes-wgpu.mts",
	"gpu-driven-subgroups.mts",
}

var scene3DWGSLModulePattern = regexp.MustCompile(`(?m)@(compute|vertex|fragment)\b`)

type scene3DWGSLModule struct {
	File   string `json:"file"`
	Name   string `json:"name"`
	Source string `json:"source"`
}

type scene3DWGSLExtraction struct {
	Modules []scene3DWGSLModule `json:"modules"`
	Errors  []string            `json:"errors"`
}

func TestScene3DFrontierWGSLNagaCertification(t *testing.T) {
	naga := scene3DNagaPath(t)
	root := scene3DRepositoryRoot(t)
	modules := extractScene3DFrontierWGSL(t, root)
	if len(modules) == 0 {
		t.Fatal("WGSL extraction found no standalone Scene3D frontier modules")
	}

	seenFiles := make(map[string]bool, len(scene3DFrontierWGSLFiles))
	seenModules := make(map[string]bool)
	for i, module := range modules {
		if !scene3DWGSLModulePattern.MatchString(module.Source) {
			continue
		}
		seenFiles[module.File] = true
		key := module.File + "\x00" + module.Source
		if seenModules[key] {
			continue
		}
		seenModules[key] = true

		shaderPath := filepath.Join(t.TempDir(), fmt.Sprintf("scene3d-frontier-%04d.wgsl", i))
		if err := os.WriteFile(shaderPath, []byte(module.Source), 0o600); err != nil {
			t.Fatalf("write extracted WGSL for %s %s: %v", module.File, module.Name, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		output, err := exec.CommandContext(ctx, naga, shaderPath).CombinedOutput()
		timedOut := ctx.Err() == context.DeadlineExceeded
		cancel()
		if err != nil {
			if timedOut {
				t.Errorf("%s shader %s: naga timed out after 45s", module.File, module.Name)
			} else {
				diagnostic := strings.TrimSpace(string(output))
				if strings.Contains(diagnostic, "the `subgroups` enable-extension is not yet supported") {
					t.Logf("%s shader %s: skipped Naga check (Naga lacks `enable subgroups;`, wgpu#5555)", module.File, module.Name)
					continue
				}
				t.Errorf("%s shader %s: naga validation failed: %v\n%s", module.File, module.Name, err, diagnostic)
			}
		}
	}
	for _, file := range scene3DFrontierWGSLFiles {
		if !seenFiles[file] {
			t.Errorf("WGSL extraction found no standalone module in %s", file)
		}
	}
}

func scene3DNagaPath(t *testing.T) string {
	t.Helper()
	if path, err := exec.LookPath("naga"); err == nil {
		return path
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidate := filepath.Join(home, ".cargo", "bin", "naga")
		if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate
		}
	}
	t.Skip("naga was not found on PATH or at $HOME/.cargo/bin/naga")
	return ""
}

func scene3DRepositoryRoot(t *testing.T) string {
	t.Helper()
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatalf("get working directory: %v", err)
	}
	for dir := cwd; ; dir = filepath.Dir(dir) {
		if _, err := os.Stat(filepath.Join(dir, "client", "runtime", "scene3d")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("could not locate repository root from %s", cwd)
		}
	}
}

func extractScene3DFrontierWGSL(t *testing.T, root string) []scene3DWGSLModule {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("WGSL extraction requires Node.js: %v", err)
	}
	paths := make([]string, 0, len(scene3DFrontierWGSLFiles))
	for _, file := range scene3DFrontierWGSLFiles {
		paths = append(paths, filepath.Join(root, "client", "runtime", "scene3d", file))
	}
	args := append([]string{"-e", scene3DWGSLExtractionScript, root}, paths...)
	command := exec.Command(node, args...)
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("extract WGSL with the runtime TypeScript compiler: %v\n%s", err, strings.TrimSpace(string(output)))
	}
	var result scene3DWGSLExtraction
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("decode WGSL extraction output: %v\n%s", err, strings.TrimSpace(string(output)))
	}
	for _, message := range result.Errors {
		t.Errorf("WGSL extraction: %s", message)
	}
	return result.Modules
}

const scene3DWGSLExtractionScript = `
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const root = process.argv[1];
const files = process.argv.slice(2);
const tsPath = require.resolve("typescript", { paths: [path.join(root, "client", "runtime"), root] });
const ts = require(tsPath);
const modules = [];
const errors = [];
const add = (file, name, source) => {
  if (typeof source === "string" && /@(compute|vertex|fragment)\b/.test(source)) {
    modules.push({ file: path.basename(file), name, source });
  }
};

function captureShaderDeclarations(source, file) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const insertions = [];
  function visit(node) {
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && /wgsl/i.test(declaration.name.text)) {
          const name = declaration.name.text;
          insertions.push({
            at: node.end,
            code: "\n;globalThis.__scene3DNagaAdd(" + JSON.stringify(path.basename(file)) + ", " +
              JSON.stringify(name) + ", typeof " + name + " === 'string' ? " + name + " : null);\n"
          });
        }
      }
    }
    if (path.basename(file) === "visbuffer-wgpu.ts" && ts.isFunctionDeclaration(node) && node.name) {
      const name = node.name.text;
      const calls = name === "wgpuVisBufferRasterWGSL"
        ? [["false, false", "(" + name + " standard)"], ["false, true", "(" + name + " compact)"]]
        : name === "wgpuVisBufferShadeCS"
          ? [["", name]]
          : name === "visBufferVSMEvalCS"
            ? [[JSON.stringify("struct VSMUniforms { dims: vec4u, pageTableDims: vec4u, invViewProj: mat4x4f, };\nconst VSM_VALID_BIT : u32 = 0x80000000u;\nconst VSM_DIRTY_BIT : u32 = 0x40000000u;\nfn vsmComputePageIndex(vsm: VSMUniforms, cascade: u32, worldPos: vec3f) -> u32 { return 0u; }\nfn vsmSampleShadow(entry: u32, poolTex: texture_depth_2d, poolSamp: sampler_comparison, vsm: VSMUniforms, cascade: u32, worldPos: vec3f) -> f32 { return 1.0; }") , name]]
            : [];
      for (const [args, label] of calls) {
        insertions.push({
          at: node.end,
          code: "\n;globalThis.__scene3DNagaAdd(" + JSON.stringify(path.basename(file)) + ", " +
            JSON.stringify(label) + ", " + name + "(" + args + "));\n"
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  for (const insertion of insertions.sort((a, b) => b.at - a.at)) {
    source = source.slice(0, insertion.at) + insertion.code + source.slice(insertion.at);
  }
  return source;
}

function browserContext(filename) {
  const noop = function() {};
  const element = new Proxy({
    style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop, removeEventListener: noop, appendChild: noop, removeChild: noop,
    getContext: () => null, getBoundingClientRect: () => ({ width: 1, height: 1, left: 0, top: 0 }),
    setAttribute: noop, getAttribute: () => null, focus: noop, blur: noop, width: 1, height: 1
  }, { get(target, key) { return key in target ? target[key] : noop; }, set(target, key, value) { target[key] = value; return true; } });
  const document = new Proxy({ hidden: false, visibilityState: "visible", createElement: () => element,
    createElementNS: () => element, querySelector: () => element, querySelectorAll: () => [],
    getElementById: () => element, addEventListener: noop, removeEventListener: noop, body: element,
    documentElement: element }, { get(target, key) { return key in target ? target[key] : noop; } });
  const ctx = vm.createContext({
    console: { log: noop, warn: noop, error: noop, info: noop, debug: noop },
    setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    navigator: { gpu: undefined, userAgent: "naga-cert" }, document,
    performance: { now: () => 0 }, location: { href: "" },
    GPUBufferUsage: new Proxy({}, { get: () => 0 }), GPUTextureUsage: new Proxy({}, { get: () => 0 }),
    GPUShaderStage: new Proxy({}, { get: () => 0 }), GPUMapMode: new Proxy({}, { get: () => 0 }),
    GPUColorWrite: new Proxy({}, { get: () => 0 }),
    WGSL_GELU_TANH: [
      "fn gosxGeluTanh(x: f32) -> f32 {",
      "  let xc = clamp(x, -10.0, 10.0);",
      "  let x3 = xc * xc * xc;",
      "  return 0.5 * x * (1.0 + tanh(0.7978845608028654 * (xc + 0.044715 * x3)));",
      "}",
      "fn gosxSigmoid(x: f32) -> f32 { return 1.0 / (1.0 + exp(-clamp(x, -20.0, 20.0))); }",
      "fn gosxSoftplus(x: f32) -> f32 { return log(1.0 + exp(clamp(x, -20.0, 20.0))); }"
    ].join("\n"),
    __gosx_scene3d_neural_mll_api: {},
    __scene3DNagaAdd: (name, shaderName, code) => add(name, shaderName, code),
    exports: {}, module: { exports: {} }, require: () => ({})
  });
  ctx.globalThis = ctx;
  ctx.window = ctx;
  ctx.self = ctx;
  return ctx;
}

for (const file of files) {
  let source = fs.readFileSync(file, "utf8");
  source = captureShaderDeclarations(source, file);
  const basename = path.basename(file);
  const transpiled = ts.transpileModule(source, {
    fileName: file.endsWith(".mts") ? file + ".ts" : file,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  });
  const errorsFound = (transpiled.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error);
  if (errorsFound.length) {
    errors.push(path.basename(file) + ": TypeScript transpilation failed: " +
      errorsFound.map(d => ts.flattenDiagnosticMessageText(d.messageText, " ")).join("; "));
    continue;
  }
  const context = browserContext(file);
  const evaluate = (name) => {
    const helperFile = path.join(path.dirname(file), name);
    const helper = ts.transpileModule(fs.readFileSync(helperFile, "utf8"), {
      fileName: name.endsWith(".mts") ? helperFile + ".ts" : helperFile,
      compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
    });
    vm.runInContext(helper.outputText, context, { filename: helperFile, timeout: 15000 });
  };
  try {
    // These files take part of their shaders from another file's API.
    const helperName = { "splat-relight-wgsl.ts": "ml-shader-wgpu.ts", "gi-wgpu.ts": "gpu-bvh-wgpu.ts", "pathtracer-wgpu.ts": "gpu-bvh-wgpu.ts", "cluster-hierarchy-wgpu.mts": "gpu-scene-wgpu.ts",
      "cluster-material-tiles-wgpu.mts": "gpu-scene-wgpu.ts" }[basename];
    if (helperName) evaluate(helperName);
    vm.runInContext(transpiled.outputText, context, { filename: file, timeout: 15000 });
  } catch (error) {
    errors.push(basename + ": evaluating shader declarations failed: " + String(error.stack || error));
    continue;
  }
  const exported = context.exports;
  if (basename === "radiance-cascades-wgpu.mts" && exported) {
    const interval = { cascade: 0, sampleCount: 4, angularStart: 0, angularEnd: Math.PI * 2,
      angularStep: Math.PI / 2, rayNear: 0, rayFar: 1, probeSpacing: 1 };
    add(basename, "buildRadianceCascadeTraceWGSL", exported.buildRadianceCascadeTraceWGSL(interval, [0.08, 0.12, 0.2]));
    add(basename, "buildRadianceCascadeMergeWGSL(false)", exported.buildRadianceCascadeMergeWGSL(false, [0.08, 0.12, 0.2]));
    add(basename, "buildRadianceCascadeMergeWGSL(true)", exported.buildRadianceCascadeMergeWGSL(true, [0.08, 0.12, 0.2]));
  } else if (basename === "visbuffer-tile-classify.mts" && exported) {
    const sceneStructs = "struct GPUSceneViewUniforms { offsets: vec4u, };\nstruct GPUMeshletDesc { materialId: u32, };";
    add(basename, "visBufferTileClassifyWGSL", exported.visBufferTileClassifyWGSL(sceneStructs));
    add(basename, "visBufferTileDispatchArgsWGSL", exported.visBufferTileDispatchArgsWGSL());
  } else if (basename === "cluster-hierarchy-wgpu.mts" && exported) {
    const scene = context.__gosx_scene3d_gpu_scene_wgpu_api;
    add(basename, "hierarchyWalkWGSL", exported.hierarchyWalkWGSL(scene.WGSL_GPU_SCENE_STRUCTS, scene.emitWGSL()));
    add(basename, "hierarchyStepWGSL", exported.hierarchyStepWGSL());
  } else if (basename === "cluster-material-tiles-wgpu.mts" && exported) {
    // The shader of an asset with maps has parts from three files.
    const scene = context.__gosx_scene3d_gpu_scene_wgpu_api, tileList = exported.tileListWGSL;
    context.require = () => exported;
    context.exports = {};
    evaluate("cluster-material-wgpu.mts");
    scene.mapSnippets = context.exports.mapSnippets;
    evaluate("visbuffer-wgpu.ts");
    for (const samples of [1, 4]) {
      add(basename, "tileListWGSL(" + samples + ")", tileList(scene.WGSL_GPU_SCENE_STRUCTS, samples));
      for (const tiles of [false, true]) {
        add(basename, "wgpuVisBufferShadeCS(maps, samples=" + samples + ", tiles=" + tiles + ")",
          context.__gosx_scene3d_visbuffer_wgpu_api.wgpuVisBufferShadeCS({ samples, maps: true, tiles }));
      }
    }
  } else if (basename === "optics-tonemap-wgpu.mts" && exported) {
    for (const mapper of ["agx", "pbr-neutral"]) {
      for (const gamut of ["display-p3", "srgb"]) {
        add(basename, "createOpticsTonemapWGSL(" + mapper + ", " + gamut + ")", exported.createOpticsTonemapWGSL({ mapper, gamut }));
      }
    }
  } else if (basename === "sw-raster-wgpu.mts" && exported) {
    for (const f16 of [false, true]) {
      for (const subgroups of [false, true]) {
        add(basename, "generateSWRasterWGSL(f16=" + f16 + ", subgroups=" + subgroups + ")", exported.generateSWRasterWGSL({ f16, subgroups }));
      }
    }
  } else if (basename === "gpu-driven-subgroups.mts" && exported) {
    for (const subgroups of [false, true]) {
      for (const useHiZ of [false, true]) {
        add(basename, "generateCullLODIndirectWGSL(subgroups=" + subgroups + ", useHiZ=" + useHiZ + ")",
          exported.generateCullLODIndirectWGSL({ subgroups, lodCount: 4, useHiZ }));
      }
      add(basename, "generateRadixSortWGSL(subgroups=" + subgroups + ")",
        exported.generateRadixSortWGSL({ subgroups }));
      add(basename, "generateClusterLightTileWGSL(subgroups=" + subgroups + ")",
        exported.generateClusterLightTileWGSL({ subgroups }));
    }
  }
}
process.stdout.write(JSON.stringify({ modules, errors }));
`
