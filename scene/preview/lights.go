package preview

import (
	"cmp"
	"fmt"
	"math"
	"strconv"
	"strings"

	"m31labs.dev/gosx/det"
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

// areaLights turns Environment.AreaLights into lights of the renderer, with the
// sizes and defaults of packAreaLights in client/runtime/scene3d/hair-sss-wgpu.ts.
// The renderer has no disk: like the browser, it lights as the square of equal area.
func areaLights(env scene.EnvironmentIR) ([]engine.RenderLight, []engine.RenderDiagnostic) {
	if c := env.HairSSS; c != nil && !c.LTCAreaLights && (c.HairMarschner || c.Subsurface) {
		return nil, nil // the author chose other effects of this group
	}
	var out []engine.RenderLight
	var notes []engine.RenderDiagnostic
	for _, light := range env.AreaLights {
		if light.Intensity < 0 {
			continue
		}
		size := func(v float64) float64 {
			if v != 0 {
				return math.Max(v, 0.02)
			}
			return float64(2 * math.Max(cmp.Or(light.Radius, 0.25), 0.02))
		}
		facing := light.Direction
		if light.Normal != (scene.Vector3{}) {
			facing = light.Normal
		}
		if facing == (scene.Vector3{}) {
			facing.Y = -1
		}
		tangent := light.Tangent
		if tangent == (scene.Vector3{}) {
			tangent.X = 1
		}
		width, height := size(light.Width), size(light.Height)
		kind := "rect-area"
		switch strings.ToLower(strings.TrimSpace(string(light.Shape))) {
		case "", "rect", "rect-area":
		case "disk", "disc":
			if light.Radius != 0 {
				width, height = size(0), size(0)
			}
			width = float64(math.Max(width, height) * 0.8862269)
			height = width
		case "tube", "line", "capsule":
			kind = "tube-area"
			height = size(0) / 2
			if light.Radius == 0 && light.Height != 0 {
				height = size(light.Height)
			}
			if light.Tangent == (scene.Vector3{}) && math.Abs(facing.X) > 0.99*det.Hypot(det.Hypot(facing.X, facing.Y), facing.Z) {
				tangent = scene.Vector3{Z: 1}
			}
		default:
			notes = append(notes, unsupported("area-light-shape", light.ID, "no renderer knows this shape, so the light is drawn as a rectangle"))
		}
		color, strength, ok := linearColor(light.Color)
		if !ok {
			notes = append(notes, unsupported("area-light-color", light.ID, fmt.Sprintf("the native renderer reads hex and rgb() colors, not %q, so this light is white", light.Color)))
		}
		out = append(out, engine.RenderLight{
			ID: light.ID, Kind: kind, Color: color, Intensity: float64(cmp.Or(light.Intensity, 1) * strength),
			X: light.Position.X, Y: light.Position.Y, Z: light.Position.Z,
			DirectionX: facing.X, DirectionY: facing.Y, DirectionZ: facing.Z,
			Tangent: [3]float64{tangent.X, tangent.Y, tangent.Z}, Width: width, Height: height, TwoSided: light.TwoSided,
			CastShadow: light.CastShadow, ShadowSize: 1024, ShadowSoftness: 0.5,
		})
	}
	return out, notes
}

// linearColor turns a CSS color into linear light, as the browser does for these
// lights only: the renderer takes the color of a light as it stands. The result
// is a hex color with one channel at full, which keeps dark colors exact, and the
// strength to multiply it with.
func linearColor(css string) (hex string, strength float64, ok bool) {
	css = strings.ToLower(strings.TrimSpace(css))
	if css == "" {
		return "#ffffff", 1, true
	}
	var channels [3]float64
	if list, found := strings.CutPrefix(strings.Replace(css, "rgba(", "rgb(", 1), "rgb("); found {
		parts := strings.FieldsFunc(strings.TrimSuffix(list, ")"), func(r rune) bool { return r == ',' || r == ' ' || r == '/' })
		if len(parts) < 3 {
			return "#ffffff", 1, false
		}
		for i := range channels {
			value, err := strconv.ParseFloat(parts[i], 64)
			if err != nil || math.IsNaN(value) {
				return "#ffffff", 1, false
			}
			channels[i] = math.Min(math.Max(value, 0), 255) / 255
		}
	} else {
		digits, found := strings.CutPrefix(css, "#")
		if _, err := strconv.ParseUint(digits, 16, 64); !found || err != nil || len(digits) != 3 && len(digits) != 4 && len(digits) != 6 && len(digits) != 8 {
			return "#ffffff", 1, false
		}
		channels[0], channels[1], channels[2], _ = parseColor(css)
	}
	for i, v := range channels {
		channels[i] = det.Pow(v, 2.2)
	}
	strength = max(channels[0], channels[1], channels[2])
	if strength == 0 {
		return "#000000", 1, true
	}
	byteOf := func(v float64) int { return int(math.Round(float64(v / strength * 255))) }
	return fmt.Sprintf("#%02x%02x%02x", byteOf(channels[0]), byteOf(channels[1]), byteOf(channels[2])), strength, true
}
