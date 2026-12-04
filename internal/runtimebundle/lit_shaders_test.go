package runtimebundle

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeLitSnippet(t *testing.T, root, name, text string) {
	t.Helper()
	path := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestLitShaderAssemblyPreservesBytesAndResolvesFlags(t *testing.T) {
	root := t.TempDir()
	writeLitSnippet(t, root, "main.wgsl", "\n// unchanged  spacing\n//#include parts/vertex.wgsl\n//#if SKINNED\n//#if SKINNED\n  skinned\n//#else\n  unreachable\n//#endif\n//#else\n  rigid\n//#if SKINNED\n//#extern BROWSER_ONLY\n//#include absent.wgsl\n//#else\n  nested rigid\n//#endif\n//#endif\nlast byte")
	writeLitSnippet(t, root, "parts/vertex.wgsl", "//#include common.wgsl\n  vertex\n")
	writeLitSnippet(t, root, "parts/common.wgsl", "\n  common\n")
	for _, skinned := range []bool{false, true} {
		variant := "  rigid\n  nested rigid\n"
		if skinned {
			variant = "  skinned\n"
		}
		want := "\n// unchanged  spacing\n\n  common\n  vertex\n" + variant + "last byte"
		got, err := assembleLitShader(root, "main.wgsl", map[string]bool{"SKINNED": skinned})
		if err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Errorf("SKINNED=%v: got %q, want %q", skinned, got, want)
		}
	}
	// Repeated includes are legal; only the active include stack is cyclic.
	writeLitSnippet(t, root, "repeat.wgsl", "//#include parts/common.wgsl\n//#include parts/common.wgsl\n")
	if got, err := assembleLitShader(root, "repeat.wgsl", nil); err != nil || got != "\n  common\n\n  common\n" {
		t.Fatalf("repeated includes: %q, %v", got, err)
	}
}

func TestLitShaderAssemblyRejectsInvalidDirectives(t *testing.T) {
	for _, tc := range []struct{ name, source, want string }{
		{"empty", "//#\n", "empty directive"},
		{"unknown", "//#ifdef SKINNED\n", "unknown directive"},
		{"flag", "//#if TYPO\n//#endif\n", "known lit shader flag"},
		{"missing flag", "//#if\n", "known lit shader flag"},
		{"flag expression", "//#if SKINNED || TYPO\n", "known lit shader flag"},
		{"unclosed", "//#if SKINNED\n", "missing //#endif"},
		{"else", "//#else\n", "unexpected //#else"},
		{"endif", "//#endif\n", "unexpected //#endif"},
		{"else argument", "//#if SKINNED\n//#else SKINNED\n", "unexpected //#else"},
		{"endif argument", "//#if SKINNED\n//#endif SKINNED\n", "unexpected //#endif"},
		{"duplicate else", "//#if SKINNED\n//#else\n//#else\n", "unexpected //#else"},
		{"include argument", "//#include\n", "expected //#include"},
		{"include extra argument", "//#include a.wgsl extra\n", "expected //#include"},
		{"missing include", "//#include missing.wgsl\n", "missing.wgsl"},
		{"escape", "//#include ../outside.wgsl\n", "inside lit/"},
		{"absolute", "//#include /outside.wgsl\n", "relative"},
		{"wrong extension", "//#include shader.ts\n", "inside lit/"},
		{"cycle", "//#include main.wgsl\n", "include cycle"},
		{"included conditional", "//#include unclosed.wgsl\n//#endif\n", "missing //#endif"},
		{"extern", "//#extern WGSL_FRAME_STRUCTS\n", "browser-only extern WGSL_FRAME_STRUCTS"},
		{"missing extern", "//#extern\n", "expected //#extern"},
		{"invalid extern", "//#extern WGSL-FRAME\n", "expected //#extern"},
		{"inactive typo", "//#if SKINNED\n//#if TYPO\n//#endif\n//#endif\n", "known lit shader flag"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			writeLitSnippet(t, root, "main.wgsl", tc.source)
			writeLitSnippet(t, root, "unclosed.wgsl", "//#if SKINNED\n")
			if _, err := assembleLitShader(root, "main.wgsl", nil); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want error containing %q", err, tc.want)
			} else if !strings.Contains(err.Error(), "main.wgsl:") {
				t.Errorf("missing source location: %v", err)
			}
		})
	}
	if _, err := assembleLitShader(t.TempDir(), "main.wgsl", map[string]bool{"TYPO": false}); err == nil {
		t.Fatal("accepted an unknown variant flag")
	}
}

func TestLitShaderCheckRejectsStaleArtifactsAndSource(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "client/js")
	snippets := filepath.Join(root, "client/runtime/scene3d/lit")
	if err := os.MkdirAll(filepath.Join(root, "render/bundle"), 0o755); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(shippedClientJS(t), "../runtime/scene3d/lit"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		data, err := os.ReadFile(filepath.Join(shippedClientJS(t), "../runtime/scene3d/lit", entry.Name()))
		if err != nil {
			t.Fatal(err)
		}
		writeLitSnippet(t, snippets, entry.Name(), string(data))
	}
	useOutputs(t, chunk("lit.js", litShaderBrowserSource))
	if err := generateLitShaders(dir, false); err != nil {
		t.Fatal(err)
	}
	if err := generateLitShaders(dir, true); err != nil {
		t.Fatal(err)
	}
	for _, shader := range nativeLitShaders {
		t.Run(shader.file, func(t *testing.T) {
			path := filepath.Join(root, "render/bundle", shader.file)
			original, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(original), "//#") {
				t.Fatal("unresolved shader directive")
			}
			for _, missing := range []bool{false, true} {
				if missing {
					err = os.Remove(path)
				} else {
					err = os.WriteFile(path, []byte("stale"), 0o644)
				}
				if err != nil {
					t.Fatal(err)
				}
				if err := generateLitShaders(dir, true); err == nil || !strings.Contains(err.Error(), path) {
					t.Fatalf("--check accepted stale/missing artifact: %v", err)
				}
				data, err := os.ReadFile(path)
				if missing && !os.IsNotExist(err) || !missing && (err != nil || string(data) != "stale") {
					t.Fatal("--check changed the artifact")
				}
				if err := os.WriteFile(path, original, 0o644); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
	// A transitive include must invalidate both the skinned pipeline and the
	// separately embedded helper used by SkinningSource().
	path := filepath.Join(snippets, "skinning.wgsl")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(data, []byte("// changed include\n")...), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := generateLitShaders(dir, true); err == nil {
		t.Fatal("--check accepted changed include")
	}
	if err := generateLitShaders(dir, false); err != nil {
		t.Fatal(err)
	}
	if err := generateLitShaders(dir, true); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"lit-skinned.wgsl", "skinning.wgsl"} {
		data, err := os.ReadFile(filepath.Join(root, "render/bundle", name))
		if err != nil || !strings.Contains(string(data), "// changed include\n") {
			t.Errorf("%s did not follow the include: %v", name, err)
		}
	}
}

func TestRealOutputsRequestNativeLitShaders(t *testing.T) {
	for _, entry := range outputs {
		for _, source := range entry.sources {
			if source.rel == litShaderBrowserSource {
				if err := generateLitShaders(shippedClientJS(t), true); err != nil {
					t.Fatal(err)
				}
				return
			}
		}
	}
	t.Fatalf("no output requests %s, so native lit artifacts would neither generate nor check", litShaderBrowserSource)
}
