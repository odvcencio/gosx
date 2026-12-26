package preview

import (
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// lightEnvironment fills in the light that the browser runtime gives a scene that
// sets none, by the rules of sceneResolveLightingEnvironment there. A scene that
// sets lights or any light in its environment gets exactly that light, and only a
// scene without either gets a sky.
func lightEnvironment(env scene.EnvironmentIR, hasLights bool) engine.RenderEnvironment {
	out := renderEnvironment(env)
	out.NoDefaultLight = true
	if hasLights || setsLight(env) || env.LightModel != "" || env.AutoExposure != nil || physicalSky(out.World) {
		return out
	}
	// The browser states these colors in sRGB for its physical light model:
	// #fff6ef, #eef5ff and #ffdbbe. The renderer takes linear ones.
	out.AmbientColor, out.AmbientIntensity = "#ffebdc", 0.14
	out.SkyColor, out.SkyIntensity = "#dae9ff", 1.15
	out.GroundColor, out.GroundIntensity = "#ffb583", 0.2
	return out
}

func physicalSky(world *engine.RenderWorld) bool {
	return world != nil && world.Sky != nil && world.Sky.Mode == "physical"
}

func setsLight(env scene.EnvironmentIR) bool {
	return strings.TrimSpace(env.AmbientColor+env.SkyColor+env.GroundColor+env.FogColor+env.EnvMap+env.ToneMapping) != "" ||
		env.AmbientIntensity != 0 || env.SkyIntensity != 0 || env.GroundIntensity != 0 || env.FogDensity != 0 ||
		env.EnvIntensity != 0 && env.EnvIntensity != 1 || env.EnvRotation != 0 || env.Exposure != 0 ||
		!env.IBL.IsZero() || len(env.Probes) > 0 || env.VolumetricFog != nil || len(env.AreaLights) > 0
}

// unlitDiagnostic warns about a scene whose surfaces wait for light and get none.
// The browser draws them black too, but says nothing about it.
func unlitDiagnostic(frame *engine.RenderBundle) (engine.RenderDiagnostic, bool) {
	env := &frame.Environment
	if len(frame.Lights) > 0 || env.AmbientIntensity != 0 || env.SkyIntensity != 0 || env.GroundIntensity != 0 ||
		env.EnvMap != "" || env.World != nil && (len(env.World.Probes) > 0 || env.World.IBL != (engine.RenderIBL{})) || physicalSky(env.World) {
		return engine.RenderDiagnostic{}, false
	}
	for _, mesh := range frame.InstancedMeshes {
		if mesh.MaterialIndex < 0 || mesh.MaterialIndex >= len(frame.Materials) {
			continue
		}
		material := &frame.Materials[mesh.MaterialIndex]
		if material.Unlit || material.Emissive != 0 || strings.EqualFold(strings.TrimSpace(material.Kind), "flat") {
			continue
		}
		return engine.RenderDiagnostic{Severity: "warning", Code: "scene.preview.no_light", Backend: "headless", Target: mesh.ID,
			Message: "no light reaches this scene, so its surfaces are black here and in the browser; add a light or set Environment.AmbientIntensity"}, true
	}
	return engine.RenderDiagnostic{}, false
}
