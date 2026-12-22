package bundle

import (
	"fmt"
	"regexp"
	"strings"
	"testing"
)

// The generated tone-map lookups (tonemap_modes.go and the WebGPU table) come
// from compose-present.sel, so they cannot drift from the shader. The WebGL2
// renderer still carries two hand-written name-to-number tables and the GLSL
// branches they feed. These tests keep those copies tied to the generated Go
// lookup.

// webglToneMapSite names one WebGL2 table and the authored names it must map
// the way toneMapModeCode does.
type webglToneMapSite struct {
	function string
	names    []string
}

var webglToneMapSites = []webglToneMapSite{
	{
		function: "scenePostToneMapMode", // WebGL2 post chain
		names:    []string{"linear", "none", "aces", "reinhard", "filmic", "gt", "agx", "", "not-a-mode"},
	},
	{
		// WebGL2 material shader, used when a page runs no post chain. It has
		// no "gt" entry and no GT branch, so "gt" falls back to ACES there.
		// That gap predates the generated tables; it is left out here rather
		// than hidden behind a looser check.
		function: "sceneToneMapMode",
		names:    []string{"linear", "none", "aces", "reinhard", "filmic", "", "not-a-mode"},
	},
}

func TestWebGL2ToneMapTablesMatchGeneratedLookup(t *testing.T) {
	webgl := readJSWebGLRenderer(t)
	for _, site := range webglToneMapSites {
		table := jsToneMapModeTableIn(t, jsWebGLRendererFile, webgl, site.function)
		for _, problem := range checkWebGLToneMapTable(site, table) {
			t.Error(problem)
		}
	}
}

func checkWebGLToneMapTable(site webglToneMapSite, table map[string]int) []string {
	var problems []string
	for _, name := range site.names {
		got, ok := table[name]
		if !ok {
			got = table[""]
		}
		if want := int(toneMapModeCode(name)); got != want {
			problems = append(problems, fmt.Sprintf(
				"tone-map name %q: toneMapModeCode (generated from compose-present.sel) returns %d, %s %s returns %d; one authored Environment.ToneMapping string must reach the same operator on every backend",
				name, want, jsWebGLRendererFile, site.function, got))
		}
	}
	return problems
}

// TestWebGL2ToneMapGuardDetectsMutation proves the table check can fail.
func TestWebGL2ToneMapGuardDetectsMutation(t *testing.T) {
	site := webglToneMapSites[0]
	webgl := readJSWebGLRenderer(t)
	table := jsToneMapModeTableIn(t, jsWebGLRendererFile, webgl, site.function)
	table["filmic"] = 1
	if len(checkWebGLToneMapTable(site, table)) == 0 {
		t.Fatal("remapping filmic to ACES did not trip the WebGL2 tone-map table check")
	}
}

// toneMapModeCode trims and lowercases the authored name, so each WebGL2 table
// must too; the table reader below cannot see a missing trim.
func TestWebGL2ToneMapTablesNormalizeTheAuthoredName(t *testing.T) {
	webgl := readJSWebGLRenderer(t)
	for _, site := range webglToneMapSites {
		body := jsFunctionBody(t, jsWebGLRendererFile, webgl, site.function)
		for _, call := range []string{".trim()", ".toLowerCase()"} {
			if !strings.Contains(body, call) {
				t.Errorf("%s %s does not call %s, so a name with a stray space or a capital reaches a different operator than toneMapModeCode picks",
					jsWebGLRendererFile, site.function, call)
			}
		}
	}
}

// Each WebGL2 shader needs a branch for every mode its table emits, except the
// one mode its else implements.
var webglToneMapShaders = []struct {
	constant string
	fedBy    string
	modes    []int
	fallsTo  string
}{
	{constant: "SCENE_PBR_FRAGMENT_SOURCE", fedBy: "sceneToneMapMode", modes: []int{1, 2, 3}, fallsTo: "mode 0, which applies no curve"},
	{constant: "SCENE_POST_TONEMAPPING_SOURCE", fedBy: "scenePostToneMapMode", modes: []int{0, 2, 3, 5, 6}, fallsTo: "mode 1, which applies ACES"},
}

func TestWebGL2ShadersImplementEveryModeTheirTablesEmit(t *testing.T) {
	webgl := readJSWebGLRenderer(t)
	for _, shader := range webglToneMapShaders {
		body := jsConstArrayBody(t, jsWebGLRendererFile, webgl, shader.constant)
		for _, mode := range shader.modes {
			needle := fmt.Sprintf("u_toneMapMode == %d", mode)
			if !strings.Contains(body, needle) {
				t.Errorf("%s in %s has no %q branch, but %s can emit %d; the mode falls through to %s",
					shader.constant, jsWebGLRendererFile, needle, shader.fedBy, mode, shader.fallsTo)
			}
		}
	}
}

// jsConstArrayBody returns the text of a `const NAME = [ ... ].join(` array.
func jsConstArrayBody(t *testing.T, where, file, name string) string {
	t.Helper()
	needle := "const " + name + " = ["
	start := strings.Index(file, needle)
	if start < 0 {
		t.Fatalf("shader constant %s not found in %s as `const %s = [`; update this guard with the rename", name, where, name)
	}
	end := strings.Index(file[start:], `].join(`)
	if end < 0 {
		t.Fatalf("shader constant %s in %s has no `].join(` terminator", name, where)
	}
	return file[start : start+end]
}

// jsToneMapModeTableIn reads a function made of `if (... "name" ...) return N;`
// lines and one final `return N;`. The empty-string key holds that default.
func jsToneMapModeTableIn(t *testing.T, where, file, function string) map[string]int {
	t.Helper()
	body := jsFunctionBody(t, where, file, function)
	table := map[string]int{}
	conditional := regexp.MustCompile(`if \(([^)]*)\) return (\d+);`)
	name := regexp.MustCompile(`"([a-zA-Z-]*)"`)
	for _, match := range conditional.FindAllStringSubmatch(body, -1) {
		var code int
		if _, err := fmt.Sscanf(match[2], "%d", &code); err != nil {
			t.Fatalf("%s %s returns %q, which is not a number", where, function, match[2])
		}
		names := name.FindAllStringSubmatch(match[1], -1)
		if len(names) == 0 {
			t.Fatalf("%s %s has a branch this guard cannot read: %q", where, function, match[0])
		}
		for _, n := range names {
			table[n[1]] = code
		}
	}
	if len(table) == 0 {
		t.Fatalf("%s %s maps no name; the guard read the wrong function or its shape changed", where, function)
	}
	tail := regexp.MustCompile(`\n\s*return (\d+);`).FindAllStringSubmatch(body, -1)
	if len(tail) == 0 {
		t.Fatalf("%s %s has no default return", where, function)
	}
	var fallback int
	if _, err := fmt.Sscanf(tail[len(tail)-1][1], "%d", &fallback); err != nil {
		t.Fatalf("%s %s default return %q is not a number", where, function, tail[len(tail)-1][1])
	}
	table[""] = fallback
	return table
}
