package shadergraph

import (
	"strings"
	"testing"
)

func TestOverrideEmitAndStageConstantsDeterministic(t *testing.T) {
	specs := []OverrideSpec{
		F32Override("ROUGHNESS_SCALE", 1.0, StageFragment).WithValue(1.25),
		BoolOverride("USE_DETAIL", false, StageBoth).WithID(7),
		U32Override("STEP_COUNT", 4, StageVertex),
	}
	fragDecls, err := EmitWGSLOverrides(specs, StageFragment)
	if err != nil {
		t.Fatal(err)
	}
	wantFrag := "override ROUGHNESS_SCALE: f32 = 1.0;\n@id(7) override USE_DETAIL: bool = false;\n"
	if fragDecls != wantFrag {
		t.Fatalf("fragDecls = %q, want %q", fragDecls, wantFrag)
	}

	vertDecls, err := EmitWGSLOverrides(specs, StageVertex)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(vertDecls, "override STEP_COUNT: u32 = 4u;") || !strings.Contains(vertDecls, "@id(7) override USE_DETAIL: bool = false;") {
		t.Fatalf("unexpected vertDecls = %q", vertDecls)
	}

	fragConsts, err := StageConstants(specs, StageFragment, map[string]any{"USE_DETAIL": true})
	if err != nil {
		t.Fatal(err)
	}
	if fragConsts["ROUGHNESS_SCALE"] != 1.25 {
		t.Fatalf("ROUGHNESS_SCALE = %v, want 1.25", fragConsts["ROUGHNESS_SCALE"])
	}
	if fragConsts["7"] != 1 {
		t.Fatalf("@id(7) USE_DETAIL = %v, want 1", fragConsts["7"])
	}
}

func TestOverrideValidationRejectsInvalidAndDuplicate(t *testing.T) {
	if err := ValidateOverrideSpecs([]OverrideSpec{{Name: "1bad", Type: OverrideF32}}); err == nil {
		t.Fatal("expected invalid identifier error")
	}
	if err := ValidateOverrideSpecs([]OverrideSpec{
		U32Override("A", 1, StageFragment).WithID(2),
		U32Override("B", 2, StageVertex).WithID(2),
	}); err == nil {
		t.Fatal("expected duplicate @id error")
	}
}

func TestComposeWGSLAndGLSLStructuredMarkersAndLegacyFallback(t *testing.T) {
	structuredWGSL := strings.Join([]string{
		MarkerFragOverrides,
		MarkerFragDecls,
		"fn gosxPBRColor(in: VertexOutput) -> vec4f {",
		MarkerFragDerivatives,
		MarkerFragMaterialBegin,
		"    var albedo = material.albedo;",
		MarkerFragMaterialEnd,
		"    if (material.unlit != 0u) { return vec4f(albedo, 1.0); }",
		MarkerFragNormalBegin,
		"    var N = normalize(in.normal);",
		MarkerFragNormalEnd,
		MarkerFragSurfaceOverride,
		"    let V = normalize(frame.cameraPos - in.worldPos);",
		"    return vec4f(albedo, 1.0);",
		"}",
	}, "\n")

	composed, err := ComposeWGSLFragment(structuredWGSL, HookComposition{
		Overrides:       "override USE_TINT: bool = true;",
		Decls:           "fn selenaSurface() -> f32 { return 1.0; }",
		Derivatives:     "    let dx = dpdx(in.worldPos);",
		MaterialBlock:   "    var albedo = vec3f(0.5);",
		NormalBlock:     "    var N = vec3f(0.0, 1.0, 0.0);",
		SurfaceOverride: "    albedo = albedo * 0.9;",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"override USE_TINT: bool = true;",
		"fn selenaSurface() -> f32",
		"let dx = dpdx(in.worldPos);",
		"var albedo = vec3f(0.5);",
		"var N = vec3f(0.0, 1.0, 0.0);",
		"albedo = albedo * 0.9;",
	} {
		if !strings.Contains(composed, want) {
			t.Fatalf("composed WGSL missing %q:\n%s", want, composed)
		}
	}
	if strings.Contains(composed, "@selena:") {
		t.Fatalf("composed WGSL left unconsumed markers:\n%s", composed)
	}

	legacyGLSL := strings.Join([]string{
		"void main() {",
		"    vec3 albedo = u_albedo;",
		"    float roughness = u_roughness;",
		"    if (u_unlit) { return; }",
		"    vec3 N = normalize(v_normal);",
		"    vec3 V = normalize(u_cameraPosition - v_worldPosition);",
		"}",
	}, "\n")
	composedGLSL, err := ComposeGLSLFragment(legacyGLSL, HookComposition{
		Decls:         "SelenaSurface selenaSurface() {}",
		MaterialBlock: "    vec3 albedo = gosxS.baseColor;",
		NormalBlock:   "    vec3 N = normalize(gosxS.normal);",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(composedGLSL, "SelenaSurface selenaSurface()") || !strings.Contains(composedGLSL, "vec3 albedo = gosxS.baseColor;") || !strings.Contains(composedGLSL, "vec3 N = normalize(gosxS.normal);") {
		t.Fatalf("legacy GLSL fallback composition failed:\n%s", composedGLSL)
	}
}

func TestComposeGLSLFragmentRejectsUnsupportedHooks(t *testing.T) {
	for _, tc := range []struct {
		name string
		comp HookComposition
		want string
	}{
		{
			name: "derivatives",
			comp: HookComposition{Derivatives: "vec3 dx = dFdx(v_worldPosition);"},
			want: "shadergraph: GLSL fragment derivatives hook is unsupported",
		},
		{
			name: "surface override",
			comp: HookComposition{SurfaceOverride: "albedo *= 0.9;"},
			want: "shadergraph: GLSL fragment surface-override hook is unsupported",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ComposeGLSLFragment("void main() {}", tc.comp)
			if got != "" || err == nil || err.Error() != tc.want {
				t.Fatalf("ComposeGLSLFragment() = (%q, %v), want an empty result and error %q", got, err, tc.want)
			}
		})
	}
}

func TestOverrideSpecsRejectReservedNamesAndOutOfRangeDefaults(t *testing.T) {
	if _, err := EmitWGSLOverrides([]OverrideSpec{BoolOverride("fn", true, StageFragment)}, StageFragment); err == nil {
		t.Fatal("emitter accepted WGSL keyword fn as override name")
	}
	big := OverrideSpec{Name: "STEP_COUNT", Type: OverrideU32, Default: 4294967296, Stage: StageFragment}
	if _, err := EmitWGSLOverrides([]OverrideSpec{big}, StageFragment); err == nil {
		t.Fatal("emitter accepted u32 default 4294967296")
	}
	maxU32 := U32Override("STEP_COUNT", 4294967295, StageFragment)
	out, err := EmitWGSLOverrides([]OverrideSpec{maxU32}, StageFragment)
	if err != nil {
		t.Fatalf("emitter rejected max u32 default: %v", err)
	}
	if want := "override STEP_COUNT: u32 = 4294967295u;\n"; out != want {
		t.Fatalf("emitted %q, want %q", out, want)
	}
	if _, err := StageConstants([]OverrideSpec{maxU32}, StageFragment, map[string]any{"STEP_COUNT": 4294967296.0}); err == nil {
		t.Fatal("StageConstants accepted out-of-range u32 constant")
	}
	if _, err := StageConstants([]OverrideSpec{maxU32}, StageFragment, map[string]any{"STEP_COUNT": 4294967295.0}); err != nil {
		t.Fatalf("StageConstants rejected max u32 constant: %v", err)
	}
}
