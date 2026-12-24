package preview

import (
	"slices"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// TestDefaultLightFollowsTheBrowser pins the rules of
// sceneResolveLightingEnvironment in the browser runtime.
func TestDefaultLightFollowsTheBrowser(t *testing.T) {
	night := &scene.Sky{Mode: "physical"}
	for name, c := range map[string]struct {
		environment          scene.EnvironmentIR
		lamp                 bool
		ambient, sky, ground float64
	}{
		"nothing set, a lamp":        {lamp: true},
		"nothing set":                {ambient: 0.14, sky: 1.15, ground: 0.2},
		"own ambient light":          {environment: scene.EnvironmentIR{AmbientIntensity: 0.4}, ambient: 0.4},
		"own ambient light, a lamp":  {environment: scene.EnvironmentIR{AmbientIntensity: 0.4}, lamp: true, ambient: 0.4},
		"a color alone":              {environment: scene.EnvironmentIR{SkyColor: "#ffffff"}},
		"own sky light":              {environment: scene.EnvironmentIR{SkyIntensity: 2}, sky: 2},
		"tone mapping, a lamp":       {environment: scene.EnvironmentIR{ToneMapping: "aces"}, lamp: true},
		"environment light 1":        {environment: scene.EnvironmentIR{EnvIntensity: 1}, lamp: true},
		"environment light 2":        {environment: scene.EnvironmentIR{EnvIntensity: 2}, lamp: true},
		"an area light":              {environment: scene.EnvironmentIR{AreaLights: []scene.AreaLight{{}}}},
		"a physical sky":             {environment: scene.EnvironmentIR{Sky: night}},
		"a physical sky and a lamp":  {environment: scene.EnvironmentIR{Sky: night}, lamp: true},
		"a light model and no light": {environment: scene.EnvironmentIR{LightModel: "physical"}},
	} {
		got := lightEnvironment(c.environment, c.lamp)
		if !got.NoDefaultLight || got.AmbientIntensity != c.ambient || got.SkyIntensity != c.sky || got.GroundIntensity != c.ground {
			t.Errorf("%s: ambient %g, sky %g, ground %g, want %g, %g, %g", name, got.AmbientIntensity, got.SkyIntensity, got.GroundIntensity, c.ambient, c.sky, c.ground)
		}
	}
}

// TestOwnAmbientLightIsAllTheLight reads a white wall that only ambient light
// reaches. The renderer used to add a sky, a ground and a lamp of its own.
func TestOwnAmbientLightIsAllTheLight(t *testing.T) {
	wall := func(environment scene.EnvironmentIR) uint8 {
		result, err := RenderIR(scene.SceneIR{Environment: environment,
			Objects: []scene.ObjectIR{{ID: "wall", Kind: "box", Width: 8, Height: 8, Depth: 0.1, Color: "#ffffff", MaterialKind: "standard", Roughness: 1}}},
			Options{Width: 16, Height: 16, DisablePostFX: true, Background: "#000000"})
		if err != nil {
			t.Fatal(err)
		}
		return result.Image.RGBAAt(8, 8).G
	}
	dark, dim, bright := wall(scene.EnvironmentIR{AmbientColor: "#ffffff"}), wall(scene.EnvironmentIR{AmbientIntensity: 0.05}), wall(scene.EnvironmentIR{AmbientIntensity: 0.4})
	if dark != 0 || dim == 0 || bright < dim+40 {
		t.Errorf("a white wall is %d without light, %d in faint light and %d in more", dark, dim, bright)
	}
}

// TestSceneWithoutLightSaysSo pins the hint that a black picture comes with.
func TestSceneWithoutLightSaysSo(t *testing.T) {
	curve := scene.EnvironmentIR{ToneMapping: "aces"}
	lamp := []scene.LightIR{{Kind: "point", Intensity: 1}}
	for name, c := range map[string]struct {
		environment scene.EnvironmentIR
		lights      []scene.LightIR
		material    string
		want        bool
	}{
		"a tone curve alone":          {environment: curve, material: "standard", want: true},
		"a sky color alone":           {environment: scene.EnvironmentIR{SkyColor: "#ffffff"}, material: "standard", want: true},
		"nothing set":                 {material: "standard"},
		"a lamp":                      {environment: curve, lights: lamp, material: "standard"},
		"ambient light":               {environment: scene.EnvironmentIR{AmbientIntensity: 0.2}, material: "standard"},
		"a physical sky":              {environment: scene.EnvironmentIR{Sky: &scene.Sky{Mode: "physical"}}, material: "standard"},
		"a color that needs no light": {environment: curve, material: "flat"},
	} {
		frame := BundleIR(scene.SceneIR{Environment: c.environment, Lights: c.lights,
			Objects: []scene.ObjectIR{{ID: "box", Kind: "box", Size: 1, MaterialKind: c.material}}}, Options{})
		got := slices.ContainsFunc(frame.Diagnostics, func(d engine.RenderDiagnostic) bool { return d.Code == "scene.preview.no_light" })
		if got != c.want {
			t.Errorf("%s: hint %v, want %v", name, got, c.want)
		}
	}
}
