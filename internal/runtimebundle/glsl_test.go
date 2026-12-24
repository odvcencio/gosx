package runtimebundle

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"
)

func applyShaderEdits(code string, edits []shaderEdit) string {
	sort.Slice(edits, func(i, j int) bool { return edits[i].start > edits[j].start })
	for _, edit := range edits {
		code = code[:edit.start] + edit.text + code[edit.end:]
	}
	return code
}

func TestShaderLocalsPreserveInterfacesNumbersAndSwizzles(t *testing.T) {
	source := `uniform float globalValue;
vec4 sampleValue;
float shade(float inputValue) {
 float exponent = 1e-12, other = 2.5e+3;
 vec3 color = vec3(inputValue, exponent, other);
 // color.exponent is documentation, not code.
 return color.r + globalValue + sampleValue.a;
}`
	packed := applyShaderEdits(source, shaderLocalEdits(source, nil))
	if packed == source || len(packed) >= len(source) {
		t.Fatalf("shader did not shrink: %s", packed)
	}
	for _, text := range []string{"uniform float globalValue;", "vec4 sampleValue;", "float shade(", "1e-12", "2.5e+3", ".r", "globalValue", "sampleValue.a", "// color.exponent is documentation, not code."} {
		if !strings.Contains(packed, text) {
			t.Errorf("lost %q: %s", text, packed)
		}
	}
	if strings.Contains(packed, "float inputValue") || strings.Contains(packed, "float exponent") || strings.Contains(packed, ", other =") {
		t.Errorf("locals were not renamed: %s", packed)
	}
	if strings.Count(source, "\n") != strings.Count(packed, "\n") {
		t.Fatal("line map changed")
	}
}

func TestShaderLocalsRetainGlobalsAndPinnedHookNames(t *testing.T) {
	source := `float depth;
float first(float parameter) { float localValue = parameter; return localValue + depth; }
float second(float parameter) { float depth = parameter; return depth; }
void main() { vec3 color = vec3(first(1.)); color = color.rgb; }`
	packed := applyShaderEdits(source, shaderLocalEdits(source, map[string]bool{"color": true}))
	for _, text := range []string{"float depth;", "first(", "second(", "return depth;", "vec3 color =", "color.rgb"} {
		if !strings.Contains(packed, text) {
			t.Errorf("lost %q: %s", text, packed)
		}
	}
}

func TestBuiltinShaderPackingRetainsJavaScriptAndReplacementContracts(t *testing.T) {
	source := "const userShader = `float arbitrary(float userValue) { return userValue; }`;\n" +
		"const SCENE_TEST_SOURCE = [\"uniform vec3 u_color;\", \"void main() {\", \"float privateValue = 1e-6;\", \"float protectedValue = privateValue;\", \"}\"].join(\"\\n\");\n" +
		"const SCENE_TEMPLATE_SOURCE = `uniform float u_test;\n${shaderHeader}\nfloat shade(float incoming) { float privateValue = incoming; return privateValue; }`;\n" +
		"SCENE_TEST_SOURCE.replace(\"protectedValue\", \"runtimeHook\");\n"
	packed := packBuiltinGLSL(source)
	if packed == source {
		t.Fatal("built-in shader was not packed")
	}
	for _, text := range []string{"const userShader = `float arbitrary(float userValue) { return userValue; }`;", "uniform vec3 u_color;", "float protectedValue", "1e-6", "${shaderHeader}", "replace(\"protectedValue\", \"runtimeHook\")"} {
		if !strings.Contains(packed, text) {
			t.Errorf("lost %q: %s", text, packed)
		}
	}
	if strings.Count(source, "\n") != strings.Count(packed, "\n") {
		t.Fatal("line map changed")
	}
}

func TestCompactionPreservesTemplateShaderMarkersAndWhitespace(t *testing.T) {
	source := "// outside comment\nconst shader = `#version 300 es\n//GOSX_SKY_PHYSICAL\n\n\n  vec3 color;   \n`;\n// outside comment\n"
	got := compactSource(source)
	want := "const shader = `#version 300 es\n//GOSX_SKY_PHYSICAL\n\n\n  vec3 color;   \n`;\n"
	if got.code != want {
		t.Fatalf("literal changed: %q, want %q", got.code, want)
	}
	for i, line := range got.lineMap {
		if line != i+1 {
			t.Fatalf("line %d maps to %d", i, line)
		}
	}
}

func TestBuiltinShaderPackingPreservesIndentedReplacementTargets(t *testing.T) {
	source := "const SCENE_TEST_SOURCE = [\"void main() {\", \"    vec3 V = normalize(u_cameraPosition - v_worldPosition);\", \"    float payloadValue = V.x;\", \"    float localValue = payloadValue;\", \"}\"].join(\"\\n\");\n" +
		"SCENE_TEST_SOURCE.replace(\"    vec3 V = normalize(u_cameraPosition - v_worldPosition);\", `detailApply(payloadValue);`);\n"
	packed := packBuiltinGLSL(source)
	if !strings.Contains(packed, "\"    vec3 V = normalize(u_cameraPosition - v_worldPosition);") {
		t.Fatalf("indented shader hook changed: %s", packed)
	}
	if !strings.Contains(packed, "float payloadValue") {
		t.Fatal("replacement expression lost its source binding")
	}
	if strings.Contains(packed, "float localValue") {
		t.Fatal("unprotected shader locals were not packed")
	}
}

func TestBuiltinShaderPackingPreservesNamesInRegExpReplacements(t *testing.T) {
	source := "const SCENE_TEST_SOURCE = [\"void main() {\", \"    float searchedName = 1.0;\", \"    float localName = searchedName;\", \"}\"].join(\"\\n\");\n" +
		"SCENE_TEST_SOURCE.replace(/\\bfloat\\s+searchedName ?= ?1\\.0?;/, \"detail();\");\n"
	packed := packBuiltinGLSL(source)
	if !strings.Contains(packed, "float searchedName=1.0;") {
		t.Fatalf("packing renamed a local that a RegExp searches for: %s", packed)
	}
	if strings.Contains(packed, "float localName") {
		t.Fatal("unprotected shader locals were not packed")
	}
}

func TestBuiltinShaderPackingSkipsWGSLBodyInterpolation(t *testing.T) {
	const unsafe = "const WGSL_TEST = `  fn f(longValue: f32) -> f32 { return ${expr}; }`;"
	const safe = "const WGSL_OTHER = `${header}\n  fn g(longValue: f32) -> f32 { return longValue; }`;"
	packed := packBuiltinWGSL(unsafe + "\n" + safe)
	if !strings.HasPrefix(packed, unsafe+"\n") || strings.Contains(packed, "g(longValue") || !strings.Contains(packed, "${header}") {
		t.Fatalf("expected only the shader with module-level interpolation to be packed: %s", packed)
	}
}

func TestWGSLPackingKeepsInterfacesHooksAndJavaScript(t *testing.T) {
	source := "const userShader = `fn shade(userValue: f32) -> f32 { return userValue; }`;\n" +
		"const WGSL_PBR_FRAGMENT = [\"struct Input { position: vec4f, };\", \"@fragment fn main(vertexInput: Input) -> @location(0) vec4f {\", \"    let _a = 1.0;\", \"    let scaledPosition = vertexInput.position * _a;\", \"    let protectedValue = scaledPosition;\", \"    return protectedValue;\", \"}\"].join(\"\\n\");\n" +
		"WGSL_PBR_FRAGMENT.replace(\"    let protectedValue = scaledPosition;\", \"    let protectedValue = scaledPosition * 2.0;\");\n" +
		"const SCENE_WATER_TEST_SOURCE = [\"fn shade(inputValue: f32) -> f32 {\", \"    var localValue = inputValue + 1e-6;\", \"    return localValue;\", \"}\"].join(\"\\n\");\n"
	packed := packBuiltinWGSL(source)
	for _, text := range []string{
		"const userShader = `fn shade(userValue: f32) -> f32 { return userValue; }`;",
		"struct Input{position:vec4f,};", "@fragment fn main(", "@location(0)vec4f", ".position*_a", "let _a=1.0;",
		"    let protectedValue = scaledPosition;", "    let protectedValue = scaledPosition * 2.0;", "1e-6",
	} {
		if !strings.Contains(packed, text) {
			t.Errorf("lost %q: %s", text, packed)
		}
	}
	for _, text := range []string{"vertexInput", "inputValue", "localValue"} {
		if strings.Contains(packed, text) {
			t.Errorf("local %s was not packed: %s", text, packed)
		}
	}
	if strings.Count(packed, "\n") != strings.Count(source, "\n") {
		t.Fatal("line map changed")
	}
}

func TestWGSLPackingPreservesAttributeLabelsThatMatchParameters(t *testing.T) {
	source := "const WGSL_SHADOW_VERTEX = `@vertex fn vertexMain(@location(0) position: vec3f) -> @builtin(position) vec4f { return vec4f(position, 1.0); }`;\n" +
		"const WGSL_FRAGMENT = `@fragment fn fragmentMain(@builtin(front_facing) front_facing: bool, @location(0) @interpolate(flat) flat: f32) -> @location(0) vec4f { return select(vec4f(flat), vec4f(1.0), front_facing); }`;\n"
	packed := packBuiltinWGSL(source)
	for _, label := range []string{"@builtin(position)", "@builtin(front_facing)", "@interpolate(flat)", "@location(0)"} {
		if !strings.Contains(packed, label) {
			t.Errorf("interface attribute %q changed: %s", label, packed)
		}
	}
	for _, parameter := range []string{"position: vec3f", "front_facing: bool", "flat: f32", "vec4f(position", "vec4f(flat"} {
		if strings.Contains(packed, parameter) {
			t.Errorf("function binding %q was not packed: %s", parameter, packed)
		}
	}
}

// The spectral ocean chunk rewrites WGSL_SCENE_OCEAN by text, in a different chunk from the one that carries it.
// Packing must leave that source exactly as authored: no renamed locals, no stripped indentation.
func TestWGSLPackingLeavesTextPatchedShadersAsAuthored(t *testing.T) {
	source := "const WGSL_SCENE_OCEAN = [\"@vertex fn vertexMain(id: u32) -> f32 {\", \"  let level = 1.0;\", \"  var p = vec3f(1.0, level, 2.0);\", \"  return level;\", \"}\"].join(\"\\n\");\n" +
		"const WGSL_PBR_FRAGMENT = [\"fn shade(inputValue: f32) -> f32 {\", \"    var localValue = inputValue + 1e-6;\", \"    return localValue;\", \"}\"].join(\"\\n\");\n"
	packed := packBuiltinWGSL(source)
	for _, text := range []string{"  let level = 1.0;", "  var p = vec3f(1.0, level, 2.0);", "  return level;"} {
		if !strings.Contains(packed, text) {
			t.Errorf("text-patched ocean shader changed: lost %q in %s", text, packed)
		}
	}
	if strings.Contains(packed, "localValue") {
		t.Errorf("other built-in shaders must still be packed: %s", packed)
	}
}

// The spectral ocean chunk rewrites the WebGL2 ocean shaders by text too; the GLSL sources must ship as authored.
func TestGLSLPackingLeavesTextPatchedShadersAsAuthored(t *testing.T) {
	source := "const SCENE_OCEAN_VERTEX_GLSL = [\"void main() {\", \"  float level = 1.0;\", \"  vec3 p = vec3(1.0, level, 2.0);\", \"}\"].join(\"\\n\");\n" +
		"const SCENE_OCEAN_FRAGMENT_GLSL = [\"void main() {\", \"  float level = 1.0;\", \"  vec3 p = vec3(level);\", \"}\"].join(\"\\n\");\n"
	packed := packBuiltinGLSL(source)
	for _, text := range []string{"  float level = 1.0;", "  vec3 p = vec3(1.0, level, 2.0);", "  vec3 p = vec3(level);"} {
		if !strings.Contains(packed, text) {
			t.Errorf("text-patched ocean shader changed: lost %q in %s", text, packed)
		}
	}
}

func TestBuiltinShaderPackingIgnoresEscapedWhitespaceReplacementNeedles(t *testing.T) {
	source := "const WGSL_TEST_SHADER = `\n    let targetLine = 1.0;\n    var localValue = targetLine + 2.0;\n`;\n" +
		"SelenaInsertAtMarker(WGSL_TEST_SHADER, \"mark\", hook + \"\\n\", \"    let targetLine = 1.0;\");\n"
	packed := packBuiltinWGSL(source)
	if !strings.Contains(packed, "\n    let targetLine = 1.0;\n") {
		t.Fatalf("expected real indented target to remain protected: %q", packed)
	}
	if strings.Contains(packed, "\n    var ") {
		t.Fatalf("escaped newline replacement needle defeated indentation stripping: %q", packed)
	}
}

func TestPackBuiltinShadersFoldsMultilineArraysPreservingLines(t *testing.T) {
	pure := "const WGSL_ARRAY_FOLD = [\n  \"fn sampleOne() -> f32 {\",\n  \"  return 1.0;\",\n  \"}\",\n].join(\"\\n\");\n"
	gotPure := packBuiltinWGSL(pure)
	if strings.Contains(gotPure, ".join(") {
		t.Fatalf("expected pure multiline array to fold .join: %q", gotPure)
	}
	if !strings.Contains(gotPure, "fn sampleOne()->f32") {
		t.Fatalf("lost function body: %q", gotPure)
	}
	if strings.Count(gotPure, "\n") != strings.Count(pure, "\n") {
		t.Fatalf("newline count changed: got %d want %d", strings.Count(gotPure, "\n"), strings.Count(pure, "\n"))
	}

	mixed := "const WGSL_MIXED_FOLD = [\n  HEADER,\n  \"let x = 1.0;\",\n  \"let y = 2.0;\",\n  FOOTER,\n].join(\"\\n\");\n"
	gotMixed := packBuiltinWGSL(mixed)
	if !strings.Contains(gotMixed, "HEADER") || !strings.Contains(gotMixed, "FOOTER") || !strings.Contains(gotMixed, `.join("\n")`) {
		t.Fatalf("expected mixed array to preserve HEADER/FOOTER/.join: %q", gotMixed)
	}
	if !strings.Contains(gotMixed, "`let x=1.0;\nlet y=2.0;`") {
		t.Fatalf("expected inner string pair to fold into template literal: %q", gotMixed)
	}
	if strings.Count(gotMixed, "\n") != strings.Count(mixed, "\n") {
		t.Fatalf("mixed newline count changed: got %d want %d", strings.Count(gotMixed, "\n"), strings.Count(mixed, "\n"))
	}

	unsafe := "const WGSL_UNSAFE_FOLD = [\n  \"let a = 1; // `ok`\",\n  \"let b = `${x}`;\",\n  \"let c = 1\\\\2;\",\n  \"let d = 2.0;\",\n].join(\"\\n\");\n"
	gotUnsafe := packBuiltinWGSL(unsafe)
	if !strings.Contains(gotUnsafe, `.join("\n")`) || !strings.Contains(gotUnsafe, "`ok`") || !strings.Contains(gotUnsafe, "${x}") {
		t.Fatalf("expected unsafe elements to remain unfolded: %q", gotUnsafe)
	}
	if strings.Count(gotUnsafe, "\n") != strings.Count(unsafe, "\n") {
		t.Fatalf("unsafe newline count changed: got %d want %d", strings.Count(gotUnsafe, "\n"), strings.Count(unsafe, "\n"))
	}
}

func TestShaderLocalEditsPreserveOutAndInoutParameterQualifiers(t *testing.T) {
	source := "const SCENE_TEST_BRDF_GLSL = `\nvec3 gosxDirectBRDF(float transmission, GosxLayer layer, out vec3 specular, inout float energy) {\n  specular = vec3(energy + transmission);\n  return specular;\n}\n`;\n"
	packed := packBuiltinGLSL(source)
	if !strings.Contains(packed, "out vec3") || !strings.Contains(packed, "inout float") {
		t.Fatalf("expected out/inout qualifiers preserved, got: %s", packed)
	}
}

func TestWGSLPackingProtectsInjectedArrayFragments(t *testing.T) {
	// A fragment from a separate source file can read values in its
	// enclosing light loop. The packer cannot rewrite that other file.
	for _, fragment := range []string{"WGSL_RELIEF_SHADOW", "selectShadowCode(options)", "...shadowLines"} {
		input := "const WGSL_PBR_FRAGMENT = [\"fn f(lightType: u32) -> f32 {\", \"var attenuation = 1.0;\", " + fragment + ", \"return attenuation;\", \"}\"].join(\"\\n\");"
		if got := packBuiltinWGSL(input); got != input {
			t.Fatalf("shader references an external fragment but its locals changed: %s", got)
		}
	}
	safe := "const WGSL_TEST = [MODULE_CONSTANTS, \"fn g(longValue: f32) -> f32 { return longValue; }\"].join(\"\\n\");"
	if got := packBuiltinWGSL(safe); strings.Contains(got, "g(longValue") || !strings.Contains(got, "MODULE_CONSTANTS") {
		t.Fatalf("a module-level include should still allow packing: %s", got)
	}
}

func TestGLSLPackingPreservesLocalsReadByExternalFragments(t *testing.T) {
	// POM shadows live in a separate module and read the light loop's locals.
	for _, fragment := range []string{"GLSL_RELIEF_SHADOW", "shadowCode(options)", "...shadowLines"} {
		source := "const SCENE_PBR_FRAGMENT_SOURCE = [\"void main() {\", \"int lightType = 1;\", \"float attenuation = 1.0;\", " + fragment + ", \"}\"].join(\"\\n\");"
		if got := packBuiltinGLSL(source); got != source {
			t.Fatalf("light loop locals changed for %s: %s", fragment, got)
		}
	}
	const body = "const GLSL_LIGHT = `float f(float intensity) { return ${light}; }`;"
	const header = "const GLSL_OTHER = `${common}\nfloat g(float intensity) { return intensity; }`;"
	packed := packBuiltinGLSL(body + "\n" + header)
	if !strings.HasPrefix(packed, body+"\n") || strings.Contains(packed, "g(float intensity)") || !strings.Contains(packed, "${common}") {
		t.Fatalf("only module-level includes allow local renaming: %s", packed)
	}
}

// A one-character argument of some JavaScript replace, such as a RegExp flag,
// is no shader patch target: comment lines that contain it still go.
func TestPackedGLSLDropsCommentsDespiteShortReplaceArguments(t *testing.T) {
	source := "const flags = name.replace(pattern, \"g\");\n" +
		"const patched = GLSL_OTHER.replace(\"// keep this line\", \"\");\n" +
		"const GLSL_A = `\n// integrate the edges\n// keep this line\nuniform float amount;\n`;\n"
	packed := packBuiltinGLSL(source)
	if strings.Contains(packed, "integrate the edges") {
		t.Errorf("comment kept: %s", packed)
	}
	if !strings.Contains(packed, "\n// keep this line\n") {
		t.Errorf("a patch target was removed: %s", packed)
	}
}

// Generated kernel sets hold their shaders in properties, not in named
// constants. Their names stay as generated; only the indentation goes.
func TestPackedKernelPropertiesLoseOnlyIndentation(t *testing.T) {
	source := "const set = { step: { wgsl: `fn main() {\n    let value = 1.0;\n\n\tif (value > 0.0) {\n      return;\n    }\n}`, glsl: `#version 300 es\n  void main() {}` }, note: `  keep\n    this`, wgslPatch: `a\n  ${b}` };\n"
	want := "const set = { step: { wgsl: `fn main() {\nlet value = 1.0;\n\nif (value > 0.0) {\nreturn;\n}\n}`, glsl: `#version 300 es\nvoid main() {}` }, note: `  keep\n    this`, wgslPatch: `a\n  ${b}` };\n"
	if got := packBuiltinWGSL(source); got != want {
		t.Fatalf("packed kernel set:\n%s\nwant:\n%s", got, want)
	}
}

func TestPackedShadersLoseOnlySpacesThatMeanNothing(t *testing.T) {
	for _, c := range []struct{ name, in, want string }{
		{"operators and brackets", "a = b * ( c + d ) ;", "a=b*(c+d);"},
		{"words", "return x; else discard;", "return x;else discard;"},
		{"two operators", "a - -b / *p + +c;", "a- -b/ *p+ +c;"},
		{"a generic before an assignment", "array<vec2f, 4> = t;", "array<vec2f,4> =t;"},
		{"a number that ends in e", "0x1e - 3 + 2.0;", "0x1e -3+2.0;"},
		{"a macro", "#define F (x + 1)", "#define F (x + 1)"},
		{"a macro after other text", "int a; #define F (x + 1)", "int a; #define F (x + 1)"},
		{"a substitution", "a + ${b} - c;", "a+ ${b} -c;"},
		{"a comment in a line", "a = b; // c = d", "a=b;// c = d"},
		{"a text that code replaces", "color = base * 2.0; tone = base * 3.0;", "color = base * 2.0;tone=base*3.0;"},
	} {
		source := "const GLSL_T = `\n" + c.in + "\n`;\nconst patched = GLSL_T.replace(\"color = base * 2.0;\", \"\");\n"
		want := "const GLSL_T = `\n" + c.want + "\n`;\nconst patched = GLSL_T.replace(\"color = base * 2.0;\", \"\");\n"
		if got := packBuiltinGLSL(source); got != want {
			t.Errorf("%s: got %q, want %q", c.name, strings.Split(got, "\n")[1], c.want)
		}
	}
}

// The marks are those of a regular expression with the names as alternatives:
// in the sources of a bundle with many shaders, and where names touch, repeat
// or stop short.
func TestCodeMarksMatchARegularExpression(t *testing.T) {
	clientJS := shippedClientJS(t)
	var shipped strings.Builder
	for _, out := range outputs {
		if out.name != "bootstrap-feature-scene3d-gi.js" {
			continue
		}
		for _, src := range out.sources {
			code, err := os.ReadFile(filepath.Join(clientJS, filepath.FromSlash(src.rel)))
			if err != nil {
				t.Fatal(err)
			}
			shipped.Write(code)
		}
	}
	for _, names := range [][]string{quoteMark, shaderNameMark, packMark} {
		var alternatives []string
		var touching strings.Builder
		for _, a := range names {
			alternatives = append(alternatives, regexp.QuoteMeta(a))
			for _, b := range names {
				touching.WriteString(a + b + b + " " + a + b[:len(b)-1] + "\n" + b[1:] + a)
			}
		}
		pattern := regexp.MustCompile(strings.Join(alternatives, "|"))
		for _, code := range []string{"", "no marks", names[0], touching.String(), shipped.String()} {
			var want codeMarks
			for _, match := range pattern.FindAllStringIndex(code, -1) {
				want = append(want, match[0])
			}
			if code == shipped.String() && len(want) == 0 {
				t.Errorf("no %q in the bundle's sources", names)
			}
			if got := findCodeMarks(names, code); !slices.Equal(got, want) {
				t.Errorf("%q in %.40q: %d marks, want %d", names, code, len(got), len(want))
			}
		}
	}
}
