package capability

import (
	"os"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/scene3drenderersource"
)

// These tests corroborate every light-related Matrix cell against renderer
// source, the way gpupicking_test.go does for gpu-picking.
//
// The drift guard in drift_test.go only proves that Matrix agrees with two
// hand-written manifests. It cannot catch a manifest that lies about the
// renderer; that exact failure already happened with gpu-picking. So a cell
// added here must name the symbols that make it true, and a cell left false
// must show that the implementation is genuinely absent.

var (
	webgpuRendererPath = scene3drenderersource.BackendLabel("webgpu")
	webglRendererPath  = scene3drenderersource.BackendLabel("webgl")
	sceneGraphPath     = "../scene.go"
)

func readRenderer(t *testing.T, label string) string {
	t.Helper()
	if strings.HasPrefix(label, "scene3d-") {
		return scene3drenderersource.ReadSource(t, label)
	}
	data, err := os.ReadFile(label)
	if err != nil {
		t.Fatalf("read %s: %v", label, err)
	}
	return string(data)
}

// TestEveryLoweredLightKindIsAccountedFor reads the light lowerers in
// scene/scene.go and demands that each Kind it writes into LightIR is either
// exactly rendered on both GPU backends or mapped to a Matrix feature.
//
// This is the guard against the defect this file was written for. The WebGPU
// renderer used to shade only ambient and directional; spot, hemisphere,
// rect-area and light-probe all reached the shader as point lights, with no
// Matrix cell and no diagnostic to say so.
func TestEveryLoweredLightKindIsAccountedFor(t *testing.T) {
	kinds := loweredLightKinds(t)
	if len(kinds) != 7 {
		t.Fatalf("scene.go lowers %d light kinds, want 7: %v", len(kinds), kinds)
	}

	// The kinds both GPU backends shade with the same math. Each one is
	// corroborated by a test below, so an empty feature list is a claim with
	// evidence behind it.
	exact := map[string]bool{
		"ambient":     true,
		"directional": true,
		"point":       true,
		"spot":        true,
		"hemisphere":  true,
	}
	// The kinds that carry a real gap. Each must map to at least one feature.
	gapped := map[string]bool{
		"rect-area":   true,
		"light-probe": true,
	}

	for _, kind := range kinds {
		features := LightKindFeatures(kind)
		switch {
		case exact[kind]:
			if len(features) != 0 {
				t.Errorf("kind %q is exactly rendered but claims features %v", kind, features)
			}
		case gapped[kind]:
			if len(features) == 0 {
				t.Errorf("kind %q has a known gap but LightKindFeatures returns nothing", kind)
			}
			for _, f := range features {
				if _, ok := Matrix[f]; !ok {
					t.Errorf("kind %q maps to feature %q, which has no Matrix row", kind, f)
				}
			}
		default:
			t.Errorf("scene.go lowers light kind %q, which this test does not classify; "+
				"decide whether it renders exactly or needs a Matrix feature", kind)
		}
	}
}

// loweredLightKinds pulls the Kind literal out of every LightIR the graph
// lowerer appends. Reading the source keeps the list honest: add a light type
// to scene.go and this test fails until the capability side says what it costs.
func loweredLightKinds(t *testing.T) []string {
	t.Helper()
	source := readRenderer(t, sceneGraphPath)
	const anchor = "l.lights = append(l.lights, LightIR{"
	var kinds []string
	cursor := 0
	for {
		at := strings.Index(source[cursor:], anchor)
		if at < 0 {
			break
		}
		at += cursor
		cursor = at + len(anchor)
		rest := source[cursor:]
		field := strings.Index(rest, "Kind:")
		if field < 0 {
			t.Fatalf("a LightIR literal at offset %d has no Kind field", at)
		}
		quoted := rest[field:]
		open := strings.Index(quoted, `"`)
		if open < 0 {
			t.Fatalf("the Kind field at offset %d is not a string literal", at)
		}
		closing := strings.Index(quoted[open+1:], `"`)
		if closing < 0 {
			t.Fatalf("the Kind field at offset %d is unterminated", at)
		}
		kinds = append(kinds, quoted[open+1:open+1+closing])
	}
	return kinds
}

// assertLightKindClaimMatchesRenderers demands that the LightKindFeatures answer
// for kind agree with renderer source, in whichever direction.
//
// LightKindFeatures returning an empty list is a claim: "both GPU backends shade
// this kind exactly, so it costs the author nothing". missing holds the evidence
// symbols the renderers do NOT carry. Empty missing means the claim holds, so an
// empty feature list is right and a non-empty one is wrong. Non-empty missing
// means the opposite.
//
// The two spot and hemisphere tests below used to skip when the feature list
// stopped being empty, so adding a feature deleted the check that the renderers
// still match. This reads the renderers first, exactly as the Matrix cell tests
// now do.
func assertLightKindClaimMatchesRenderers(t *testing.T, kind string, missing []string) {
	t.Helper()
	features := LightKindFeatures(kind)
	claimsExact := len(features) == 0
	rendererIsExact := len(missing) == 0

	switch {
	case rendererIsExact && !claimsExact:
		t.Fatalf("both renderers carry every %s term, yet LightKindFeatures(%q) returns %v.\n"+
			"An exactly rendered kind must claim no feature, or the author reads a gap that is not there. "+
			"Either drop the mapping or say which term the renderers lost.", kind, kind, features)
	case !rendererIsExact && claimsExact:
		t.Fatalf("LightKindFeatures(%q) claims no capability gap, but the renderers are missing: %s\n"+
			"A kind that is not shaded exactly on both backends owes the author a Matrix feature, "+
			"or the gap goes unreported.", kind, strings.Join(sortedCopy(missing), ", "))
	}
	// Both agree. Name the direction, so a reader of a passing run knows which
	// half of the contract held.
	t.Logf("%s: renderers exact=%v, LightKindFeatures=%v", kind, rendererIsExact, features)
}

// TestSpotLightImplementedOnBothBackends corroborates the empty feature list
// for spot lights. Both renderers must carry the same three cone terms. If
// either drops out, LightKindFeatures owes spot a feature.
func TestSpotLightImplementedOnBothBackends(t *testing.T) {
	webgpu := readRenderer(t, webgpuRendererPath)
	webgl := readRenderer(t, webglRendererPath)

	missing := missingSymbols(webgpuRendererPath, webgpu,
		"fn spotConeAttenuation(",
		"let outerCos = cos(angle);",
		"let innerCos = cos(angle * (1.0 - penumbra));",
		"clamp((cosAngle - outerCos) / max(innerCos - outerCos, 0.001), 0.0, 1.0)",
		"lightType == 3u",
		`case "spot": return 3;`,
	)
	missing = append(missing, missingSymbols(webglRendererPath, webgl,
		"float outerCos = cos(u_lightAngles[i]);",
		"float innerCos = cos(u_lightAngles[i] * (1.0 - u_lightPenumbras[i]));",
		"clamp((cosAngle - outerCos) / max(innerCos - outerCos, 0.001), 0.0, 1.0)",
	)...)

	assertLightKindClaimMatchesRenderers(t, "spot", missing)
}

// TestHemisphereLightImplementedOnBothBackends corroborates the empty feature
// list for hemisphere lights: both renderers blend sky against ground with the
// same normal-Y term.
func TestHemisphereLightImplementedOnBothBackends(t *testing.T) {
	webgpu := readRenderer(t, webgpuRendererPath)
	webgl := readRenderer(t, webglRendererPath)

	missing := missingSymbols(webgpuRendererPath, webgpu,
		"lightType == 4u",
		"let hBlend = N.y * 0.5 + 0.5;",
		"mix(light.groundPenumbra.rgb, lightColor, hBlend)",
		`case "hemisphere": return 4;`,
	)
	missing = append(missing, missingSymbols(webglRendererPath, webgl,
		"float hBlend = N.y * 0.5 + 0.5;",
		"mix(u_lightGroundColors[i], lightColor, hBlend)",
	)...)

	assertLightKindClaimMatchesRenderers(t, "hemisphere", missing)
}

func TestClusteredLightingEvidence(t *testing.T) {
	evidenceFor(t, FeatureClusteredLighting, BackendWebGPU).
		needs(webgpuRendererPath, readRenderer(t, webgpuRendererPath),
			"fn gosxLightSpan(", "function wgpuUpdateLightGrid(", "gosxClusterLightIndex(ordinal)").
		assertAgrees("WebGPU uploads per-view light lists and reads the original light indices in its PBR shader")
	evidenceFor(t, FeatureClusteredLighting, BackendWebGL).
		refutedBy(webglRendererPath, readRenderer(t, webglRendererPath), "gosxLightSpan", "wgpuUpdateLightGrid").
		assertAgrees("WebGL2 uses the forward renderer and its light budget")
}

// TestRectAreaLightWebGPUEvidence ties the true cell to the shipped renderer.
// The named symbols are the load-bearing parts of the polygon form factor:
//
//   - sceneWebGPURectAreaBasis:    builds the two in-plane edge vectors
//   - areaHalfWidth/areaHalfHeight: the Light struct fields that carry them
//   - rectAreaFormFactor:          the four corners and the visibility test
//   - ltcEdgeVectorFormFactor:     the edge integral, with three.js constants
//   - ltcClippedSphereFormFactor:  the closing term
//   - lightType == 5u:             the shader branch that runs it
//
// The test reads the renderer FIRST and then demands the cell match, in whichever
// direction. It used to skip on a false cell, so flipping this cell to false —
// which would silently stop reporting a real rect-area shape as supported —
// deleted the check instead of failing it.
func TestRectAreaLightWebGPUEvidence(t *testing.T) {
	source := readRenderer(t, webgpuRendererPath)

	evidenceFor(t, FeatureRectAreaLight, BackendWebGPU).
		needs(webgpuRendererPath, source,
			"function sceneWebGPURectAreaBasis(",
			"areaHalfWidth: vec4f,",
			"areaHalfHeight: vec4f,",
			"fn rectAreaFormFactor(",
			"fn ltcEdgeVectorFormFactor(",
			"fn ltcClippedSphereFormFactor(",
			"fn rectAreaLightRadiance(",
			"lightType == 5u",
			`case "rect-area": return 5;`,
			// The three.js edge-integral fit. These constants are what make the
			// diffuse term exact rather than a guess.
			"0.8543985 + (0.4965155 + 0.0145206 * y) * y",
			"3.4175940 + (4.1616724 + y) * y",
		).
		assertAgrees("a rect-area light needs the in-plane basis, the two shape fields, the polygon " +
			"form factor with its edge integral, and the shader branch that runs them")
}

// TestRectAreaLightWebGLIsFalse records why the WebGL cell is false. The WebGL2
// renderer folds kind "rect-area" onto light type 2, the point light, so the
// authored Width and Height never reach a fragment. This test fails if WebGL
// gains a rect-area path, which is the moment the cell must flip.
// The test reads the renderer FIRST and then demands the cell match. It used to
// skip when the cell read true, which is the one case worth catching: a true
// rect-area cell on WebGL2 would report a point-light image as an exact one.
func TestRectAreaLightWebGLIsFalse(t *testing.T) {
	source := readRenderer(t, webglRendererPath)

	// A rect-area path would need the shape uniforms or the linearly transformed
	// cosine (LTC) evaluation. Their absence is the evidence for the false cell,
	// so any of them appearing must flip it.
	evidenceFor(t, FeatureRectAreaLight, BackendWebGL).
		refutedBy(webglRendererPath, source, "u_lightWidths", "u_lightHeights", "LTC_Evaluate").
		assertAgrees("the WebGL2 renderer folds kind \"rect-area\" onto light type 2, the point light, " +
			"so the authored Width and Height never reach a fragment")

	// And pin WHY it is false. The fold onto the point light is the mechanism,
	// so a reader does not have to rediscover it.
	anchor := strings.Index(source, `const scenePBRLegacyLightTypes = new Map(`)
	if anchor < 0 {
		t.Fatalf("the WebGL rect-area branch moved; re-check Matrix[rect-area-light][webgl]")
	}
	tableEnd := strings.Index(source[anchor:], "\n")
	if tableEnd < 0 {
		tableEnd = len(source) - anchor
	}
	tableLine := source[anchor : anchor+tableEnd]
	if strings.Contains(tableLine, `"rect-area"`) {
		t.Errorf("the WebGL rect-area branch no longer maps to the point light: %q\n"+
			"If WebGL2 gained a real rect-area shape, flip the cell, fix the manifest and "+
			"rewrite this test to corroborate the new path.", tableLine)
	}
	fnAnchor := strings.Index(source, `function scenePBRUploadLegacyLight(`)
	if fnAnchor < 0 || !strings.Contains(source[fnAnchor:min(fnAnchor+300, len(source))], `scenePBRLegacyLightTypes.get(kind) ?? 2`) {
		t.Errorf("the WebGL rect-area fallback no longer maps unmapped kinds to point light (code 2)")
	}
}

// TestRectAreaSpecularUnimplementedEverywhere corroborates the false cells.
// three.js shapes a rect-area specular highlight from two fitted lookup
// tables. Neither renderer uploads them, so neither may claim the feature.
// The test fails when a table appears, which is the moment a cell can flip.
func TestRectAreaSpecularUnimplementedEverywhere(t *testing.T) {
	for backend, path := range map[Backend]string{
		BackendWebGPU: webgpuRendererPath,
		BackendWebGL:  webglRendererPath,
	} {
		if Matrix[FeatureRectAreaSpecular][backend] {
			t.Errorf("Matrix[rect-area-specular][%s] is true; add the LTC table evidence to this test", backend)
			continue
		}
		source := readRenderer(t, path)
		for _, table := range []string{"ltc_1", "ltc_2", "LTC_Uv", "ltcTexture"} {
			if strings.Contains(source, table) {
				t.Errorf("%s references %q; an LTC table may exist now, so re-check Matrix[rect-area-specular][%s]",
					path, table, backend)
			}
		}
	}
	// WebGPU substitutes a representative point. Name it, so the gap is a
	// recorded approximation and not an accident.
	source := readRenderer(t, webgpuRendererPath)
	if !strings.Contains(source, "fn rectAreaRepresentativePoint(") {
		t.Error("the WebGPU rect-area specular stand-in disappeared; re-check what it does now")
	}
	if !strings.Contains(source, `code: "rect-area-specular"`) {
		t.Errorf("the renderer must report the rect-area specular gap to the author; "+
			"see sceneWebGPULightIssues in %s", webgpuRendererPath)
	}
}

// TestLightProbeSHUnimplementedEverywhere corroborates the false cells. Neither
// renderer reads LightIR.Coefficients. Both fold a probe into the ambient term,
// which is defensible and equal across backends, but it is not an SH
// evaluation.
func TestLightProbeSHUnimplementedEverywhere(t *testing.T) {
	for backend, path := range map[Backend]string{
		BackendWebGPU: webgpuRendererPath,
		BackendWebGL:  webglRendererPath,
	} {
		if Matrix[FeatureLightProbeSH][backend] {
			t.Errorf("Matrix[light-probe-sh][%s] is true; add the SH evaluation evidence to this test", backend)
			continue
		}
		source := readRenderer(t, path)
		// Reading the coefficients to COUNT them is fine; the WebGPU renderer
		// does that to warn the author. Shading with them would need a
		// spherical-harmonic basis, so look for that instead.
		for _, symbol := range []string{"shBasis", "sphericalHarmonic", "shCoefficients"} {
			if strings.Contains(source, symbol) {
				t.Errorf("%s references %q; SH probe shading may exist now, so re-check Matrix[light-probe-sh][%s]",
					path, symbol, backend)
			}
		}
	}
	// Both backends must fold a probe into ambient, never into point. Point
	// invents a distance falloff a positionless probe cannot have.
	webgpu := readRenderer(t, webgpuRendererPath)
	if !strings.Contains(webgpu, `case "light-probe": return 0;`) {
		t.Errorf("the WebGPU probe must shade as ambient (code 0); see sceneWebGPULightTypeCode in %s",
			webgpuRendererPath)
	}
	webgl := readRenderer(t, webglRendererPath)
	probeAnchor := strings.Index(webgl, `const scenePBRLegacyLightTypes = new Map(`)
	if probeAnchor < 0 {
		t.Fatalf("the WebGL light-probe branch moved; re-check the probe fold")
	}
	probeLineEnd := strings.Index(webgl[probeAnchor:], "\n")
	if probeLineEnd < 0 {
		probeLineEnd = len(webgl) - probeAnchor
	}
	if !strings.Contains(webgl[probeAnchor:probeAnchor+probeLineEnd], `["light-probe", 0]`) {
		t.Error("the WebGL probe no longer folds into ambient; the two backends have diverged")
	}
	if !strings.Contains(webgpu, `code: "light-probe-sh"`) {
		t.Errorf("the renderer must report the ignored coefficients to the author; "+
			"see sceneWebGPULightIssues in %s", webgpuRendererPath)
	}
}

// TestLightFeaturesNeverExcludeWebGPU pins the gate's shape. Every feature in
// DefaultPolicy().Required is WebGPU-true today, so no wire-detectable feature
// can drop WebGPU from Capable; the gate can only degrade it. The new light
// features must not change that, or one RectAreaLight would push every page
// onto WebGL2 — the same failure gpu-picking caused.
func TestLightFeaturesNeverExcludeWebGPU(t *testing.T) {
	features := []Feature{FeatureRectAreaLight, FeatureRectAreaSpecular, FeatureLightProbeSH}
	policy := DefaultPolicy()
	for _, f := range features {
		if policy.Required[f] {
			t.Fatalf("feature %q is required, so an unsupported cell would EXCLUDE a backend; "+
				"a light-shading gap must degrade, not exclude", f)
		}
	}
	caps := Verdict(features, nil, policy)
	capable := map[Backend]bool{}
	for _, b := range caps.Capable {
		capable[b] = true
	}
	if !capable[BackendWebGPU] {
		t.Errorf("the light features must keep WebGPU capable; Capable=%v", caps.Capable)
	}
	if !capable[BackendWebGL] {
		t.Errorf("the light features must keep WebGL capable; Capable=%v", caps.Capable)
	}
	for _, reason := range caps.Reasons {
		if reason.Excludes != "" {
			t.Errorf("no light feature may exclude a backend; got %+v", reason)
		}
	}
	// WebGPU degrades on the two gaps it shares with WebGL, and on nothing
	// else. WebGL degrades on all three, because it has no rect-area shape.
	if got := len(caps.Degraded[BackendWebGPU]); got != 2 {
		t.Errorf("WebGPU must degrade on exactly the two shared gaps; got %v", caps.Degraded[BackendWebGPU])
	}
	if got := len(caps.Degraded[BackendWebGL]); got != 3 {
		t.Errorf("WebGL must degrade on all three light features; got %v", caps.Degraded[BackendWebGL])
	}
}

// TestLightKindFeaturesNormalizesInput keeps the mapping usable from wire data,
// where a kind may arrive with different case or stray whitespace.
func TestLightKindFeaturesNormalizesInput(t *testing.T) {
	for _, kind := range []string{"rect-area", "Rect-Area", "  rect-area  ", "RECT-AREA"} {
		if len(LightKindFeatures(kind)) != 2 {
			t.Errorf("LightKindFeatures(%q) must resolve to the rect-area features", kind)
		}
	}
	for _, kind := range []string{"", "   ", "unknown", "box"} {
		if got := LightKindFeatures(kind); got != nil {
			t.Errorf("LightKindFeatures(%q) = %v, want nil", kind, got)
		}
	}
}

func TestManyLightsEvidence(t *testing.T) {
	evidenceFor(t, FeatureManyLights, BackendWebGPU).
		needs(webgpuRendererPath, readRenderer(t, webgpuRendererPath),
			"var<storage, read> lights: array<Light>;", "arrayLength(&lights)").
		assertAgrees("WebGPU evaluates an unbounded storage buffer of lights")
	webglSrc := readRenderer(t, webglRendererPath)
	if !strings.Contains(webglSrc, "Math.min(lightArray.length, 8)") {
		t.Fatal("expected WebGL2 forward-light cap of 8")
	}
	evidenceFor(t, FeatureManyLights, BackendWebGL).
		refutedBy(webglRendererPath, webglSrc, "clusteredLighting", "lightCluster", "u_lightTex").
		assertAgrees("WebGL2 caps forward lights to 8 uniforms")
}
