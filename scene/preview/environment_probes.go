package preview

import (
	"strconv"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// environmentProbes returns the probes that can light the frame and a note for each
// of the others. Intensity zero turns a probe off, as in the browser.
func environmentProbes(probes []scene.EnvironmentProbe, resolve func(string) string) ([]engine.RenderEnvironmentProbe, []engine.RenderDiagnostic) {
	var out []engine.RenderEnvironmentProbe
	var notes []engine.RenderDiagnostic
	seen := map[string]bool{}
	for i, probe := range probes {
		id := strings.TrimSpace(probe.ID)
		problem := ""
		light, baked := bakedLight(probe.IBL)
		probe.IBL = scene.EnvironmentIBL{}
		if problems := scene.ValidateEnvironmentProbes([]scene.EnvironmentProbe{probe}, scene.EnvironmentIBL{}); len(problems) > 0 {
			problem = strings.ReplaceAll(problems[0], "environment.probes[0]", "environment.probes["+strconv.Itoa(i)+"]")
		} else if seen[id] {
			problem = "another probe has the same ID"
		} else if !baked {
			problem = "its IBL needs radiance, irradiance and BRDF textures with the BRDF model and roughness levels of gosx"
		} else if len(out) == scene.MaxEnvironmentProbes {
			problem = "a scene has room for " + strconv.Itoa(scene.MaxEnvironmentProbes)
		}
		seen[id] = true
		if problem != "" {
			notes = append(notes, engine.RenderDiagnostic{Severity: "warning", Code: "scene.preview.environment_probe_ignored", Target: id,
				Message: "native preview draws without this environment probe: " + problem})
			continue
		}
		next := engine.RenderEnvironmentProbe{
			ID: id, Position: vectorArray(probe.Position), Influence: renderBox(probe.Influence), BlendDistance: probe.BlendDistance,
			IBL: engine.RenderIBL{Radiance: resolve(light.Radiance), Irradiance: resolve(light.Irradiance), BRDFLUT: resolve(light.BRDFLUT)},
		}
		if probe.Projection != nil {
			box := renderBox(*probe.Projection)
			next.Projection = &box
		}
		if probe.Intensity != nil {
			if next.Intensity = *probe.Intensity; next.Intensity == 0 {
				continue
			}
		}
		out = append(out, next)
	}
	return out, notes
}

func renderBox(box scene.ProbeBounds) engine.RenderBox {
	return engine.RenderBox{Min: vectorArray(box.Min), Max: vectorArray(box.Max)}
}

func vectorArray(v scene.Vector3) [3]float64 { return [3]float64{v.X, v.Y, v.Z} }
