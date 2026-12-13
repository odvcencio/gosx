package deformable

import (
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

var studioPresets = []string{
	PresetHeroCape, PresetClothFold, PresetTrampolineDrop,
	PresetJellyDrop, PresetSquishyBar, PresetCrushShell, "unknown-preset",
}

var studioMoods = []string{LightingAtelier, LightingChiaroscuro, LightingCyberSilk}

func studioProps(t *testing.T, preset, lighting string) scene.Props {
	t.Helper()
	cfg := SceneConfigForOptions(DemoOptions{Preset: preset, Lighting: lighting, Iterations: 4})
	props := cfg.Scene
	before := len(props.Graph.Nodes)
	configureStudio(&props, cfg.Preset, NormalizeLightingMood(lighting))
	if len(props.Graph.Nodes) != before {
		t.Fatalf("configureStudio changed node count %d -> %d (no new geometry allowed)", before, len(props.Graph.Nodes))
	}
	return props
}

func studioLight(t *testing.T, props scene.Props, id string) scene.DirectionalLight {
	t.Helper()
	for _, n := range props.Graph.Nodes {
		if l, ok := n.(scene.DirectionalLight); ok && l.ID == id {
			return l
		}
	}
	t.Fatalf("light %q not found", id)
	return scene.DirectionalLight{}
}

func TestStudioFramingFillAndThreeQuarter(t *testing.T) {
	for _, preset := range studioPresets {
		f := studioFramingFor(preset)
		if f.Fill < studioMinFill || f.Fill > studioMaxFill {
			t.Errorf("%s: fill %.2f outside %.2f-%.2f", preset, f.Fill, studioMinFill, studioMaxFill)
		}
		if f.Azimuth < 40 || f.Azimuth > 55 {
			t.Errorf("%s: azimuth %.0f is not a three-quarter view", preset, f.Azimuth)
		}
		d := studioDistance(f.Height, f.Fill, studioVerticalFOV)
		got := f.Height / (2 * d * math.Tan(studioVerticalFOV*math.Pi/360))
		if math.Abs(got-f.Fill) > 1e-9 {
			t.Errorf("%s: distance yields fill %.4f, want %.4f", preset, got, f.Fill)
		}
		if f.Portrait <= studioVerticalFOV {
			t.Errorf("%s: portrait FOV %.0f does not widen to protect sides on mobile", preset, f.Portrait)
		}
	}
}

func TestStudioCameraPlacedOnFramingSphere(t *testing.T) {
	for _, preset := range studioPresets {
		props := studioProps(t, preset, LightingAtelier)
		f := studioFramingFor(preset)
		if props.Camera.Position.Z <= 0 || props.Camera.Position.X <= 0 {
			t.Errorf("%s: camera %v is not front-right three-quarter", preset, props.Camera.Position)
		}
		if props.ControlTarget != f.Target {
			t.Errorf("%s: control target %v, want %v", preset, props.ControlTarget, f.Target)
		}
		az := math.Atan2(props.Camera.Position.X-f.Target.X, props.Camera.Position.Z-f.Target.Z) * 180 / math.Pi
		if math.Abs(az-f.Azimuth) > 0.01 {
			t.Errorf("%s: camera azimuth %.2f, want %.2f", preset, az, f.Azimuth)
		}
		if props.Camera.PortraitFOV <= props.Camera.FOV {
			t.Errorf("%s: portrait FOV %.1f not wider than FOV %.1f", preset, props.Camera.PortraitFOV, props.Camera.FOV)
		}
		// No clipping: subject sits well inside near/far.
		d := math.Hypot(math.Hypot(props.Camera.Position.X, props.Camera.Position.Z),
			props.Camera.Position.Y-f.Target.Y)
		if d-props.Camera.Near < 0.5 || props.Camera.Far-d < 10 {
			t.Errorf("%s: distance %.2f too close to near %.2f / far %.2f", preset, d, props.Camera.Near, props.Camera.Far)
		}
	}
}

func TestStudioSingleShadowKeyAndGrazingRim(t *testing.T) {
	for _, mood := range studioMoods {
		props := studioProps(t, PresetHeroCape, mood)
		shadows := 0
		for _, n := range props.Graph.Nodes {
			if l, ok := n.(scene.DirectionalLight); ok && l.CastShadow {
				shadows++
				if l.ID != studioKeyID {
					t.Errorf("%s: non-key light %q casts shadow", mood, l.ID)
				}
			}
		}
		if shadows != 1 {
			t.Errorf("%s: %d shadow-casting lights, want exactly 1", mood, shadows)
		}
		rim := studioLight(t, props, studioRimID)
		ln := math.Sqrt(rim.Direction.X*rim.Direction.X + rim.Direction.Y*rim.Direction.Y + rim.Direction.Z*rim.Direction.Z)
		if math.Abs(ln-1) > 1e-9 {
			t.Errorf("%s: rim direction not normalized (%v)", mood, rim.Direction)
		}
		if math.Abs(rim.Direction.Y) > 0.30 {
			t.Errorf("%s: rim direction %v is not grazing (too steep)", mood, rim.Direction)
		}
	}
}

func TestStudioFloorMeltsIntoSky(t *testing.T) {
	for _, mood := range studioMoods {
		props := studioProps(t, PresetHeroCape, mood)
		want := studioMoodFor(mood)
		var floor *scene.Mesh
		for _, n := range props.Graph.Nodes {
			if m, ok := n.(scene.Mesh); ok && m.ID == studioFloorID {
				mm := m
				floor = &mm
			}
		}
		if floor == nil {
			t.Fatalf("%s: floor mesh missing", mood)
		}
		mat, ok := floor.Material.(scene.StandardMaterial)
		if !ok || mat.Color != want.Floor {
			t.Errorf("%s: floor material %+v, want colour %s", mood, floor.Material, want.Floor)
		}
		if props.Environment.Sky == nil || props.Environment.Sky.HorizonColor != want.Floor {
			t.Errorf("%s: sky horizon must equal floor colour %s", mood, want.Floor)
		}
		if props.Background != want.Floor {
			t.Errorf("%s: background %q, want floor colour %q", mood, props.Background, want.Floor)
		}
		if props.Environment.GroundColor == "" || props.Environment.GroundIntensity <= 0 {
			t.Errorf("%s: bounce fill (ground term) not configured: %+v", mood, props.Environment)
		}
		if floor.CastShadow {
			t.Errorf("%s: floor disc must not cast shadow", mood)
		}
	}
}

func TestStudioMoodsAreDistinct(t *testing.T) {
	seen := map[string]string{}
	for _, mood := range studioMoods {
		m := studioMoodFor(mood)
		for name, sig := range map[string]string{
			"floor": m.Floor, "key": m.KeyColor, "rim": m.RimColor, "skyTop": m.SkyTop,
		} {
			if prev, dup := seen[name+"="+sig]; dup {
				t.Errorf("%s: %s colour %s repeats %s", mood, name, sig, prev)
			}
			seen[name+"="+sig] = mood
		}
		props := studioProps(t, PresetHeroCape, mood)
		if got := studioLight(t, props, studioKeyID).Color; got != m.KeyColor {
			t.Errorf("%s: key colour %q, want %q", mood, got, m.KeyColor)
		}
		if got := studioLight(t, props, studioRimID).Color; got != m.RimColor {
			t.Errorf("%s: rim colour %q, want %q", mood, got, m.RimColor)
		}
	}
}

func TestStudioIBLAndLightingTuning(t *testing.T) {
	ibl := studioIBL()
	if ibl.Radiance.IsZero() || ibl.Radiance.URI == "" {
		t.Errorf("IBL radiance descriptor invalid: %+v", ibl.Radiance)
	}
	if ibl.Irradiance.IsZero() || ibl.Irradiance.URI == "" {
		t.Errorf("IBL irradiance descriptor invalid: %+v", ibl.Irradiance)
	}
	for _, mood := range studioMoods {
		props := studioProps(t, PresetHeroCape, mood)
		if props.Environment.IBL.Radiance.IsZero() || props.Environment.IBL.Irradiance.IsZero() {
			t.Errorf("%s: props IBL missing radiance/irradiance: %+v", mood, props.Environment.IBL)
		}
		if math.Abs(props.Environment.EnvIntensity-0.7) > 0.05 {
			t.Errorf("%s: EnvIntensity %.3f, want ~0.7", mood, props.Environment.EnvIntensity)
		}
		key := studioLight(t, props, studioKeyID)
		if key.ShadowBias != 0.00045 || key.ShadowSoftness != 0.19 {
			t.Errorf("%s: key shadow bias/softness %.5f/%.2f, want 0.00045/0.19", mood, key.ShadowBias, key.ShadowSoftness)
		}
	}
	props := studioProps(t, PresetHeroCape, LightingAtelier)
	if got := studioLight(t, props, studioKeyID).Intensity; math.Abs(got-1.45) > 0.05 {
		t.Errorf("atelier key %.2f, want ~1.45", got)
	}
	if got := studioLight(t, props, studioRimID).Intensity; math.Abs(got-0.60) > 0.05 {
		t.Errorf("atelier rim %.2f, want ~0.60", got)
	}
	f := studioFramingFor(PresetHeroCape)
	if f.Target.Y != 1.15 || f.Azimuth != 40 || f.ElevDeg != 14 {
		t.Errorf("hero framing target/az/el %v/%.0f/%.0f, want Y=1.15 40deg 14deg", f.Target, f.Azimuth, f.ElevDeg)
	}
	for i, n := range props.Graph.Nodes {
		if m, ok := n.(scene.Mesh); ok && m.ID == studioFloorID {
			_ = i
			cyl, ok := m.Geometry.(scene.CylinderGeometry)
			if !ok || cyl.RadiusTop != 16 || cyl.RadiusBottom != 16 {
				t.Errorf("floor geometry %+v, want cylinder radius 16", m.Geometry)
			}
			if m.Position.Y != -0.08 {
				t.Errorf("floor Y %.3f changed, want -0.08", m.Position.Y)
			}
			if m.CastShadow || !m.ReceiveShadow {
				t.Errorf("floor cast/receive %v/%v, want false/true", m.CastShadow, m.ReceiveShadow)
			}
		}
	}
}

func TestConfigureStudioNilAndDefaults(t *testing.T) {
	configureStudio(nil, PresetHeroCape, LightingAtelier) // must not panic
	props := studioProps(t, PresetHeroCape, "bogus-mood")
	if got := studioLight(t, props, studioKeyID).Color; got != studioMoodFor(LightingAtelier).KeyColor {
		t.Errorf("unknown mood fell back to %q, want daylight key %q", got, studioMoodFor(LightingAtelier).KeyColor)
	}
}
