package scene

import (
	_ "embed"
	"fmt"
	"strings"

	"m31labs.dev/selena/bindings"
)

// Renderer-owned, linear-light textures accepted as Selena texture uniform
// values. They share the scene Environment.IBL validation, loading and lifetime;
// they are never fetched as URLs. Cube declarations are required for radiance
// and irradiance, texture2d for the BRDF LUT. An unavailable environment binds
// a dimension-correct placeholder and reports environmentInfo.x == 0.
const (
	SelenaEnvironmentRadiance   = "gosx:environment:radiance"
	SelenaEnvironmentIrradiance = "gosx:environment:irradiance"
	SelenaEnvironmentBRDFLUT    = "gosx:environment:brdf-lut"
)

// SelenaEnvironmentSource provides opt-in reflection, irradiance and split-sum
// helpers. Prepend it before parsing/linking application materials. Declare
// context { environmentInfo : vec4 } for the live renderer contract:
// (available, intensity, rotationRadians, radianceMaxLOD). The context cannot be
// shadowed by a material parameter/default. Helpers preserve an explicit linear
// ambient fallback until all IBL products are validated and ready.
//
//go:embed selena_environment.sel
var SelenaEnvironmentSource string

// validateSelenaDataTextureRef checks a texture param bound to a data texture
// ("gosx:data:<key>"). Only a 2D texture can hold host-written texels, and a
// malformed key would never match a write, so both fail at material creation.
func validateSelenaDataTextureRef(texture bindings.Texture, ref string) error {
	key, ok := strings.CutPrefix(strings.TrimSpace(ref), DataTextureRefPrefix)
	if !ok {
		return nil
	}
	if err := ValidateDataTextureKey(key); err != nil {
		return fmt.Errorf("Selena texture %s: %w", texture.Name, err)
	}
	if texture.Dimension != "2d" {
		return fmt.Errorf("Selena texture %s: %s requires a 2d texture, got %s", texture.Name, ref, texture.Dimension)
	}
	if texture.Format != "" {
		if _, err := ParseTextureFormat(texture.Format); err != nil {
			return fmt.Errorf("Selena texture %s: %w", texture.Name, err)
		}
	}
	return nil
}

// and intermediate representation need not be retained in a shipped bundle.
// This avoids compiling shader source at startup or reimplementing backend
// selection and host binding layout in applications.
func validateSelenaEnvironmentRefs(layout bindings.Layout, opts SelenaMaterialOptions) error {
	for _, texture := range layout.Textures {
		ref, _ := opts.Uniforms[texture.Name].(string)
		if _, _, isElio, err := ValidateElioResourceRef(ref); isElio {
			if err != nil {
				return fmt.Errorf("Selena texture %s: %w", texture.Name, err)
			}
			continue
		}
		if !strings.HasPrefix(ref, "gosx:environment:") {
			continue
		}
		want := "cube"
		switch ref {
		case SelenaEnvironmentRadiance, SelenaEnvironmentIrradiance:
		case SelenaEnvironmentBRDFLUT:
			want = "2d"
		default:
			return fmt.Errorf("unknown Selena environment resource %q", ref)
		}
		if texture.Dimension != want {
			return fmt.Errorf("Selena texture %s: %s requires %s, got %s", texture.Name, ref, want, texture.Dimension)
		}
	}
	return nil
}
