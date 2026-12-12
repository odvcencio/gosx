//go:build !js || !wasm

package scene

import (
	"strings"
	"testing"
)

func TestSelenaOpticsAndLoopUpdates(t *testing.T) {
	const source = `material Ripple {
    surface(geo) -> color {
        var slope = vec2f(0.0)
        for (var i = 1i; i <= 3i; i += 1i) {
            let p = geo.uv - vec2f(float(i) * 0.25)
            slope += p * inverseSqrt(dot(p, p) + 0.01)
        }
        let n = normalize(vec3f(slope, 1.0))
        let ray = vec3f(0.0, 0.0, -1.0)
        return abs(refract(ray, faceForward(n, ray, n), 0.75))
    }
}`
	mat, _, err := CompileSelenaMaterial([]byte(source), SelenaMaterialOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range []struct {
		name, shader, face, inv string
	}{
		{"WGSL", mat.FragmentWGSL, "faceForward(", "inverseSqrt("},
		{"GLSL", mat.FragmentGLSL, "faceforward(", "inversesqrt("},
	} {
		for _, call := range []string{target.face, target.inv, "refract("} {
			if !strings.Contains(target.shader, call) {
				t.Errorf("%s fragment missing %q", target.name, call)
			}
		}
	}
}
