package capability

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/scene3drenderersource"
)

// webglWaterShadowPath and webgpuWaterShadowPath name the two renderers that
// own the water shadow passes. webglRendererPath and webgpuRendererPath come
// from lights_test.go, and readRenderer reads either one or the extracted
// webgpu-water runtime source.
var (
	webglWaterShadowPath  = webglRendererPath
	webgpuWaterShadowPath = webgpuRendererPath
	webgpuWaterChunkPath  = scene3drenderersource.ProtectedSourceLabel("../runtime/scene3d/webgpu-water")
)

// TestWaterObjectMeshShadowPassOnBothBackends corroborates the
// water-object-mesh-shadow-pass row against renderer source: a mesh shadow binds
// the caster's vertex buffer, while the sphere, cube and compound shadows draw
// one full-screen triangle.
func TestWaterObjectMeshShadowPassOnBothBackends(t *testing.T) {
	webgl := readRenderer(t, webglWaterShadowPath)
	webgpu := readRenderer(t, webgpuWaterShadowPath) + "\n" + readRenderer(t, webgpuWaterChunkPath)

	for backend, want := range map[Backend][]string{
		BackendWebGPU: {"renderWaterObjectMeshShadowPass", "WGPU_PBR_VERTEX_LAYOUT"},
		BackendWebGL:  {"gl.useProgram(meshShadowProgram)", "gl.bindVertexArray(meshUpload.vao)"},
	} {
		if !Matrix[FeatureWaterObjectMeshShadowPass][backend] {
			t.Errorf("Matrix must keep the %v mesh-shadow cell true", backend)
		}
		source := webgpu
		if backend == BackendWebGL {
			source = webgl
		}
		for _, symbol := range want {
			if !strings.Contains(source, symbol) {
				t.Errorf("%v renderer sources must contain %q", backend, symbol)
			}
		}
	}
	caps := Verdict([]Feature{FeatureWaterObjectMeshShadowPass}, nil, DefaultPolicy())
	if len(caps.Degraded[BackendWebGL]) != 0 || len(caps.Degraded[BackendWebGPU]) != 0 {
		t.Errorf("neither backend may be degraded by the mesh-shadow pass; Degraded=%v", caps.Degraded)
	}
}

// TestWaterSimAndTexturePassStayTrueOnWebGL guards the two other water cells,.
//
// createSceneWaterSimWebGL exists, the caustics program exists, and the object
// texture and material paths carry many references.
func TestWaterSimAndTexturePassStayTrueOnWebGL(t *testing.T) {
	webgl := readRenderer(t, webglWaterShadowPath)

	if !Matrix[FeatureWaterSim][BackendWebGL] {
		t.Error("water-simulation must stay true on WebGL2: createSceneWaterSimWebGL implements it")
	}
	if !Matrix[FeatureWaterObjectTexturePass][BackendWebGL] {
		t.Error("water-object-texture-pass must stay true on WebGL2")
	}
	for _, symbol := range []string{
		"createSceneWaterSimWebGL",
		"createSceneWaterRendererWebGL",
		"causticsProgram",
	} {
		if !strings.Contains(webgl, symbol) {
			t.Errorf("16-scene-webgl.js must contain %q; the two true water cells rest on it", symbol)
		}
	}

	// Both remain required. They exclude rather than degrade, because a scene
	// that asks for a water simulation and gets none is not a degraded image of
	// that scene; it is a different scene.
	pol := DefaultPolicy()
	if !pol.Required[FeatureWaterSim] || !pol.Required[FeatureWaterObjectTexturePass] {
		t.Error("water-simulation and water-object-texture-pass must stay required")
	}
}

// TestIBLTruthMatchesRuntimeConsumers pins split-sum IBL on both backends.
func TestIBLTruthMatchesRuntimeConsumers(t *testing.T) {
	if !Matrix[FeatureIBL][BackendWebGPU] {
		t.Error("the ibl cell for webgpu must be true: syncEnvironmentIBL consumes the prefiltered " +
			"products unconditionally, with no texture-unit budget to negotiate")
	}
	if !Matrix[FeatureIBL][BackendWebGL] {
		t.Error("WebGL2 IBL fits the core minimum with depth-array shadows")
	}

	webgl := readRenderer(t, webglWaterShadowPath)
	webgpu := readRenderer(t, webgpuWaterShadowPath)

	// Real split-sum consumption exists on both backends. These are positive
	// evidence, not a reason to flip the unconditional capability cell.
	for _, marker := range []string{
		"u_iblIrradiance",
		"u_iblRadiance",
		"u_iblBRDFLUT",
		"textureLod(u_iblRadiance",
		"vec3 FssEss = F0 * dfg.x + vec3(F90) * dfg.y;",
		"api.linear(api.parse(buffer))",
	} {
		if !strings.Contains(webgl, marker) {
			t.Errorf("expected real WebGL2 IBL marker %q in 16-scene-webgl.js", marker)
		}
	}

	hdrSrc := readRenderer(t, "../../client/js/bootstrap-src/16b-scene-hdr.ts")
	if !strings.Contains(hdrSrc, "function scenePBRLinearHDRPixels(parsed)") {
		t.Errorf("expected shared helper %q in ../../client/js/bootstrap-src/16b-scene-hdr.ts", "function scenePBRLinearHDRPixels(parsed)")
	}
	for _, marker := range []string{
		"iblIrradiance: texture_cube_array<f32>",
		"iblRadiance: texture_cube_array<f32>",
		"iblBRDFLUT: texture_2d<f32>",
		"textureSampleLevel(iblRadiance",
		"let FssEss = F0 * dfg.x + vec3f(F90) * dfg.y;",
	} {
		if !strings.Contains(webgpu, marker) {
			t.Errorf("expected real WebGPU IBL marker %q in 16a-scene-webgpu.js", marker)
		}
	}

	// Base IBL fits the core minimum; detail HDR requires one more sampler.
	for _, marker := range []string{
		"function scenePBRHDRIBLTextureMinimum(detail: any) { return detail ? 17 : 16; }",
		"maxUnits >= scenePBRHDRIBLTextureMinimum(detail)",
		`"fragment-texture-units<" + scenePBRHDRIBLTextureMinimum(Boolean(uniforms.detail))`,
	} {
		if !strings.Contains(webgl, marker) {
			t.Errorf("expected staged WebGL2 IBL resource gate %q", marker)
		}
	}

	// ibl stays droppable. A scene with an environment map still renders without
	// it; the author sees the gap under Degraded.
	if DefaultPolicy().Required[FeatureIBL] {
		t.Error("ibl must not be required: a scene without IBL still renders, so it degrades")
	}
}
