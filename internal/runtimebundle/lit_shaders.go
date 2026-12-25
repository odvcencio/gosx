package runtimebundle

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Lit snippets are plain WGSL with whole-line directives:
//
//	//#include relative/path.wgsl
//	//#if SKINNED
//	//#else
//	//#endif
//	//#extern TYPESCRIPT_CONSTANT
//
// Includes preserve bytes, including leading/trailing newlines. Flags come
// from this closed table and disappear at build time. Externs name browser-only
// TypeScript constants: an active extern is an error in a native artifact.
// Do not compact these shaders: browser variants depend on names and lines.
var litShaderFlagNames = map[string]bool{"SKINNED": true}

var litShaderExternName = regexp.MustCompile(`^[A-Za-z_][A-Za-z_0-9]*$`)

const litShaderBrowserSource = "../runtime/scene3d/webgpu-lit-shaders.ts"

var nativeLitShaders = []struct {
	source, file string
	flags        map[string]bool
}{
	{"native-lit.wgsl", "lit.wgsl", nil},
	{"native-lit.wgsl", "lit-skinned.wgsl", map[string]bool{"SKINNED": true}},
	{"shadow-depth.wgsl", "shadow.wgsl", nil},
	{"skinning.wgsl", "skinning.wgsl", nil},
}

func generateLitShaders(dir string, check bool) error {
	// Like the post/kernel generators, skip synthetic output tables that do
	// not request this renderer. The real table must keep this source listed.
	requested := false
	for _, entry := range outputs {
		for _, source := range entry.sources {
			requested = requested || source.rel == litShaderBrowserSource
		}
	}
	if !requested {
		return nil
	}
	root := filepath.Join(dir, "../runtime/scene3d/lit")
	for _, shader := range nativeLitShaders {
		text, err := assembleLitShader(root, shader.source, shader.flags)
		if err != nil {
			return fmt.Errorf("%s: %w", shader.file, err)
		}
		// No generated header: the complete file must match the old literal.
		path := filepath.Join(dir, "../../render/bundle", shader.file)
		if err := writeShaderArtifact(path, text, "lit shader", check); err != nil {
			return err
		}
	}
	return nil
}

func assembleLitShader(root, source string, flags map[string]bool) (string, error) {
	for flag := range flags {
		if !litShaderFlagNames[flag] {
			return "", fmt.Errorf("unknown lit shader flag %q", flag)
		}
	}
	visiting := map[string]bool{}
	var assemble func(string) (string, error)
	assemble = func(source string) (string, error) {
		source = filepath.Clean(source)
		if !filepath.IsLocal(source) || filepath.Ext(source) != ".wgsl" {
			return "", fmt.Errorf("include must name a WGSL file inside lit/: %q", source)
		}
		if visiting[source] {
			return "", fmt.Errorf("include cycle at %s", source)
		}
		visiting[source] = true
		defer delete(visiting, source)
		data, err := os.ReadFile(filepath.Join(root, source))
		if err != nil {
			return "", err
		}
		type conditional struct {
			parent, enabled, elseSeen bool
		}
		var stack []conditional
		active := true
		var out strings.Builder
		for lineNumber, line := range strings.SplitAfter(string(data), "\n") {
			directive, ok := strings.CutPrefix(strings.TrimSpace(line), "//#")
			if !ok {
				if active {
					out.WriteString(line)
				}
				continue
			}
			fail := func(message string) (string, error) {
				return "", fmt.Errorf("%s:%d: %s", source, lineNumber+1, message)
			}
			parts := strings.Fields(directive)
			if len(parts) == 0 {
				return fail("empty directive")
			}
			switch parts[0] {
			case "if":
				if len(parts) != 2 || !litShaderFlagNames[parts[1]] {
					return fail("expected //#if with a known lit shader flag")
				}
				stack = append(stack, conditional{parent: active, enabled: flags[parts[1]]})
				active = active && flags[parts[1]]
			case "else":
				if len(parts) != 1 || len(stack) == 0 || stack[len(stack)-1].elseSeen {
					return fail("unexpected //#else")
				}
				frame := &stack[len(stack)-1]
				frame.elseSeen = true
				active = frame.parent && !frame.enabled
			case "endif":
				if len(parts) != 1 || len(stack) == 0 {
					return fail("unexpected //#endif")
				}
				active = stack[len(stack)-1].parent
				stack = stack[:len(stack)-1]
			case "include":
				if len(parts) != 2 {
					return fail("expected //#include relative/path.wgsl")
				}
				if active {
					if filepath.IsAbs(parts[1]) {
						return fail("include must be relative to its snippet")
					}
					text, err := assemble(filepath.Join(filepath.Dir(source), parts[1]))
					if err != nil {
						return fail(err.Error())
					}
					out.WriteString(text)
				}
			case "extern":
				if len(parts) != 2 || !litShaderExternName.MatchString(parts[1]) {
					return fail("expected //#extern TYPESCRIPT_CONSTANT")
				}
				if active {
					return fail("browser-only extern " + parts[1] + " in native shader")
				}
			default:
				return fail("unknown directive //#" + parts[0])
			}
		}
		if len(stack) != 0 {
			return "", fmt.Errorf("%s: missing //#endif", source)
		}
		return out.String(), nil
	}
	return assemble(source)
}
