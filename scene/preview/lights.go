package preview

import (
	"math"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// lightsWithDefaults returns the lights as the renderer takes them, and a
// diagnostic for each light that no renderer knows.
func lightsWithDefaults(authored []scene.LightIR) ([]scene.LightIR, []engine.RenderDiagnostic) {
	var lights []scene.LightIR
	var out []engine.RenderDiagnostic
	for _, light := range authored {
		light, known := lightWithDefaults(light)
		if !known {
			out = append(out, unsupported("light", light.ID, "no renderer knows this kind of light, so it adds nothing"))
			continue
		}
		lights = append(lights, light)
	}
	return lights, out
}

// lightWithDefaults fills in the fields that the author left out, as
// normalizeSceneLight in the browser runtime does. It reports false for a kind
// that no renderer knows. A light without a decay keeps 0, because the outline of
// a wireframe has its own default.
func lightWithDefaults(light scene.LightIR) (scene.LightIR, bool) {
	intensity := 1.0
	switch strings.ToLower(strings.TrimSpace(light.Kind)) {
	case "ambient":
		light.Kind, intensity = "ambient", 0.28
	case "directional", "sun":
		light.Kind = "directional"
	case "point":
		light.Kind, intensity = "point", 1.1
	case "spot", "spotlight":
		light.Kind = "spot"
		if light.Angle <= 0 {
			light.Angle = math.Pi / 6
		}
	case "hemisphere", "hemi", "hemispherelight":
		light.Kind = "hemisphere"
	case "rect-area", "rect", "area", "rectarea", "rectarealight", "rect-area-light":
		light.Kind, intensity = "rect-area", 1.4
	case "light-probe", "probe", "lightprobe":
		light.Kind, intensity = "light-probe", 0.25
	default:
		return light, false
	}
	if light.Intensity == 0 {
		light.Intensity = intensity
	}
	light.Intensity = math.Max(light.Intensity, scene.Zero)
	if light.Color == "" {
		light.Color = "#f3fbff"
	}
	if light.DirectionX == 0 && light.DirectionY == 0 && light.DirectionZ == 0 {
		switch light.Kind {
		case "directional":
			light.DirectionX, light.DirectionY, light.DirectionZ = 0.35, -1, -0.4
		case "spot", "rect-area":
			light.DirectionY = -1
		}
	}
	return light, true
}
