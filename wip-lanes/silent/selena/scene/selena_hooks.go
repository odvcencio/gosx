package scene

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// The places SelenaSurfaceV3Options.Hooks can add code to.
var selenaSurfaceHookNames = []string{
	"fragOverrides", "fragDecls", "fragDerivatives", "fragMaterialBegin", "fragMaterialEnd",
	"fragNormalBegin", "fragNormalEnd", "fragSurfaceOverride",
	"vertOverrides", "vertDecls", "vertDisplace",
}

var (
	selenaSurfaceFuncWGSL = regexp.MustCompile(`fn\s+selenaSurface\s*\(\s*(\w+)\s*:\s*SelenaSurfaceGeo\s*\)\s*->\s*(\w+)`)
	selenaSurfaceFuncGLSL = regexp.MustCompile(`(\w+)\s+selenaSurface\s*\(\s*SelenaSurfaceGeo\s+(\w+)\s*\)`)
	// A write to the record's transmission, or a record built whole.
	selenaSurfaceTransmissionWrite = regexp.MustCompile(`\.transmission\s*[-+*/]?=[^=]|=\s*SelenaSurface\s*\(`)
)

// selenaSurfaceHooksTransmit reports whether hook code may give the record a
// transmission, which the compiled surface alone does not show.
func selenaSurfaceHooksTransmit(hooks map[string]string) bool {
	//gosx:allow map-range any match answers the same in every order
	for key, code := range hooks {
		if strings.HasPrefix(key, "frag") && selenaSurfaceTransmissionWrite.MatchString(code) {
			return true
		}
	}
	return false
}

// applySelenaSurfaceHooks writes the authored hook code into the shaders, and
// reports whether that gave the material a vertex displacement.
func applySelenaSurfaceHooks(mat *CustomMaterial, hooks map[string]string) (bool, error) {
	//gosx:allow map-range the names are sorted before they are reported
	for key := range hooks {
		name := strings.TrimSuffix(strings.TrimSuffix(key, ".glsl"), ".wgsl")
		if !slices.Contains(selenaSurfaceHookNames, name) {
			return false, fmt.Errorf("unknown Selena surface hook %q; the hooks are %s, each with an optional .glsl or .wgsl ending",
				key, strings.Join(selenaSurfaceHookNames, ", "))
		}
	}
	displaced := false
	for _, language := range [...]string{"glsl", "wgsl"} {
		code := func(names ...string) string {
			var out strings.Builder
			for _, name := range names {
				for _, key := range [...]string{name, name + "." + language} {
					if text := strings.TrimSpace(hooks[key]); text != "" {
						out.WriteString(text + "\n")
					}
				}
			}
			return out.String()
		}
		fragment, vertex := &mat.FragmentGLSL, &mat.VertexGLSL
		if language == "wgsl" {
			fragment, vertex = &mat.FragmentWGSL, &mat.VertexWGSL
		}
		if err := wrapSelenaSurface(fragment, language, code); err != nil {
			return false, err
		}
		decls, body := code("vertOverrides", "vertDecls"), code("vertDisplace")
		if decls == "" && body == "" {
			continue
		}
		if strings.TrimSpace(*vertex) != "" {
			if body != "" {
				return false, fmt.Errorf("the hook vertDisplace and a displacement hook are both given; put the code in one of them")
			}
			*vertex = decls + *vertex
			continue
		}
		if language == "glsl" {
			*vertex = decls + "vec3 selenaDisplace(vec3 gosxPos, vec3 gosxNorm, vec2 gosxUV, float time) {\n" + body + "return gosxPos;\n}\n"
		} else {
			*vertex = decls + "fn selenaDisplace(gosxIn: vec3<f32>, gosxNorm: vec3<f32>, gosxUV: vec2<f32>, time: f32) -> vec3<f32> {\nvar gosxPos = gosxIn;\n" + body + "return gosxPos;\n}\n"
		}
		displaced = true
	}
	return displaced, nil
}

// wrapSelenaSurface puts hook code around the compiled surface function: before
// it runs, code sees and may change geo; after it, code may change the record s.
func wrapSelenaSurface(source *string, language string, code func(...string) string) error {
	decls := code("fragOverrides", "fragDecls")
	before := code("fragDerivatives", "fragMaterialBegin")
	after := code("fragMaterialEnd", "fragNormalBegin", "fragNormalEnd", "fragSurfaceOverride")
	if decls+before+after == "" {
		return nil
	}
	pattern := selenaSurfaceFuncGLSL
	if language == "wgsl" {
		pattern = selenaSurfaceFuncWGSL
	}
	at := pattern.FindStringSubmatchIndex(*source)
	if at == nil {
		return fmt.Errorf("the %s surface hook has no selenaSurface function to add code to", language)
	}
	head := (*source)[at[0]:at[1]]
	renamed := strings.Replace(head, "selenaSurface", "gosxPlainSurface", 1)
	var wrapper string
	if language == "wgsl" {
		record := (*source)[at[4]:at[5]]
		wrapper = fmt.Sprintf("\nfn selenaSurface(gosxGeo: SelenaSurfaceGeo) -> %s {\nvar geo = gosxGeo;\n%svar s = gosxPlainSurface(geo);\n%sreturn s;\n}\n", record, before, after)
	} else {
		record := (*source)[at[2]:at[3]]
		wrapper = fmt.Sprintf("\n%s selenaSurface(SelenaSurfaceGeo gosxGeo) {\nSelenaSurfaceGeo geo = gosxGeo;\n%s%s s = gosxPlainSurface(geo);\n%sreturn s;\n}\n", record, before, record, after)
	}
	*source = (*source)[:at[0]] + decls + renamed + (*source)[at[1]:] + wrapper
	return nil
}
