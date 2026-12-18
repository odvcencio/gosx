package vm

import (
	"strings"
	"sync"
)

// MaterialProfile registers a render-material preset for the shared engine VM.
// It lets embedders add material kinds without editing the engine VM switch.
type MaterialProfile struct {
	Opacity                float64
	HasOpacity             bool
	Wireframe              bool
	HasWireframe           bool
	BlendMode              string
	HasBlendMode           bool
	Emissive               float64
	HasEmissive            bool
	Roughness              float64
	HasRoughness           bool
	Metalness              float64
	HasMetalness           bool
	Clearcoat              float64
	HasClearcoat           bool
	Sheen                  float64
	HasSheen               bool
	Transmission           float64
	HasTransmission        bool
	DiffuseTransmission    float64
	HasDiffuseTransmission bool
	Iridescence            float64
	HasIridescence         bool
	Anisotropy             float64
	HasAnisotropy          bool
	NormalMap              string
	HasNormalMap           bool
	RoughnessMap           string
	HasRoughnessMap        bool
	MetalnessMap           string
	HasMetalnessMap        bool
	EmissiveMap            string
	HasEmissiveMap         bool
	ShaderData             []float64
}

var (
	materialProfilesMu sync.RWMutex
	materialProfiles   map[string]MaterialProfile
)

// RegisterMaterialProfile installs or replaces a material profile and returns a
// cleanup function that restores the previous profile for that kind.
func RegisterMaterialProfile(kind string, profile MaterialProfile) func() {
	key := materialProfileKey(kind)
	if key == "" {
		return func() {}
	}
	profile.ShaderData = cloneMaterialShaderData(profile.ShaderData)

	materialProfilesMu.Lock()
	if materialProfiles == nil {
		materialProfiles = make(map[string]MaterialProfile)
	}
	previous, hadPrevious := materialProfiles[key]
	materialProfiles[key] = profile
	materialProfilesMu.Unlock()

	return func() {
		materialProfilesMu.Lock()
		if hadPrevious {
			materialProfiles[key] = previous
		} else {
			delete(materialProfiles, key)
		}
		materialProfilesMu.Unlock()
	}
}

func materialProfileKey(kind string) string {
	key := strings.ToLower(strings.TrimSpace(kind))
	if key == "" {
		return ""
	}
	for _, r := range key {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			continue
		}
		return ""
	}
	return key
}

func materialProfileForKind(kind string) (MaterialProfile, bool) {
	key := materialProfileKey(kind)
	if key == "" {
		return MaterialProfile{}, false
	}
	materialProfilesMu.RLock()
	profile, ok := materialProfiles[key]
	materialProfilesMu.RUnlock()
	if !ok {
		return MaterialProfile{}, false
	}
	profile.ShaderData = cloneMaterialShaderData(profile.ShaderData)
	return profile, true
}

func cloneMaterialShaderData(values []float64) []float64 {
	if len(values) < 3 {
		return nil
	}
	out := make([]float64, 3)
	copy(out, values[:3])
	return out
}
