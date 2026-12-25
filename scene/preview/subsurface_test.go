package preview

import (
	"image"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
)

// skin draws a white half next to a black one, on one flat surface.
func skin(t *testing.T, config *scene.HairSSSConfig, material scene.StandardMaterial) *image.RGBA {
	t.Helper()
	half := func(id, color string, x float64) scene.Mesh {
		m := material
		m.Color, m.Roughness = color, 1
		return scene.Mesh{ID: id, Material: m, Position: scene.Vec3(x, 0, 0), Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 0.2}}
	}
	result, err := Render(scene.Props{
		Background:  "#406080",
		Camera:      scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 3), FOV: 45},
		Environment: scene.Environment{HairSSS: config},
		Graph: scene.NewGraph(half("white", "#ffffff", -0.5), half("black", "#000000", 0.5),
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vec3(0, 0, -1)}),
	}, Options{Width: 96, Height: 96})
	if err != nil {
		t.Fatal(err)
	}
	return result.Image
}

// TestLightSpreadsUnderSkin looks at the black half beside the edge, which is between
// pixel 47 and 48. Red light goes farthest under skin.
func TestLightSpreadsUnderSkin(t *testing.T) {
	waxy := scene.StandardMaterial{Subsurface: 1}
	on := &scene.HairSSSConfig{Enabled: true, Subsurface: true, ScatterRadius: 6}
	plain, spread := skin(t, nil, waxy), skin(t, on, waxy)
	before, after := plain.RGBAAt(50, 48), spread.RGBAAt(50, 48)
	t.Logf("black beside white goes from %v to %v", before, after)
	if after.R < before.R+6 || after.R < after.G+6 || after.G < after.B {
		t.Errorf("black beside white goes from %v to %v, want a red glow", before, after)
	}
	if a, b := plain.RGBAAt(45, 48), spread.RGBAAt(45, 48); b.R >= a.R {
		t.Errorf("white beside black goes from %v to %v, want less red", a, b)
	}
	for _, at := range []image.Point{{4, 4}, {90, 48}} { // the background
		if a, b := plain.RGBAAt(at.X, at.Y), spread.RGBAAt(at.X, at.Y); a != b {
			t.Errorf("the background at %v goes from %v to %v", at, a, b)
		}
	}
	if wide := skin(t, &scene.HairSSSConfig{Enabled: true, Subsurface: true, ScatterRadius: 18}, waxy).RGBAAt(56, 48); wide.R < spread.RGBAAt(56, 48).R+3 {
		t.Errorf("a wider radius shows %v eight pixels from the edge and the usual one %v", wide, spread.RGBAAt(56, 48))
	}
	// With no effect named, all of them run.
	if all := skin(t, &scene.HairSSSConfig{Enabled: true, ScatterRadius: 6}, waxy).RGBAAt(50, 48); all != after {
		t.Errorf("a config without a named effect shows %v, want %v", all, after)
	}
}

func TestLightStaysPutWithoutSubsurface(t *testing.T) {
	waxy := scene.StandardMaterial{Subsurface: 1}
	for name, tc := range map[string]struct {
		config   *scene.HairSSSConfig
		material scene.StandardMaterial
	}{
		"not enabled":         {&scene.HairSSSConfig{Subsurface: true, ScatterRadius: 6}, waxy},
		"another effect only": {&scene.HairSSSConfig{Enabled: true, LTCAreaLights: true, ScatterRadius: 6}, waxy},
		"material without":    {&scene.HairSSSConfig{Enabled: true, Subsurface: true, ScatterRadius: 6}, scene.StandardMaterial{}},
	} {
		want, got := skin(t, nil, tc.material), skin(t, tc.config, tc.material)
		for i := range want.Pix {
			if d := int(want.Pix[i]) - int(got.Pix[i]); d < -1 || d > 1 {
				t.Errorf("%s: a value changes by %d", name, -d)
				break
			}
		}
	}
}

// TestFlatColorsDoNotSpread gives an unlit material a strength, which only the scene
// document can do.
func TestFlatColorsDoNotSpread(t *testing.T) {
	picture := func(hair string) *image.RGBA {
		doc := `{"schema":"gosx.scene3d.ir.v1","environment":{` + hair + `},"objects":[
			{"id":"a","kind":"cube","size":1,"x":-0.5,"color":"#ffffff","materialKind":"flat","subsurface":1},
			{"id":"b","kind":"cube","size":1,"x":0.5,"color":"#000000","materialKind":"flat","subsurface":1}]}`
		result, err := RenderJSON([]byte(doc), Options{Width: 64, Height: 64})
		if err != nil {
			t.Fatal(err)
		}
		return result.Image
	}
	want, got := picture(""), picture(`"hairSSS":{"enabled":true,"subsurface":true,"scatterRadius":12}`)
	// The outer edges are smoothed in light instead of in display colors then.
	for x := 26; x < 38; x++ {
		if a, b := want.RGBAAt(x, 32), got.RGBAAt(x, 32); a != b {
			t.Errorf("pixel %d goes from %v to %v", x, a, b)
		}
	}
}

// TestHairStrandsAreReported covers the part of HairSSS that has no native counterpart.
func TestHairStrandsAreReported(t *testing.T) {
	strands := []scene.HairStrand{{Points: []scene.Vector3{{}, {Y: 1}}}}
	for _, tc := range []struct {
		config scene.HairSSSConfig
		want   bool
	}{
		{scene.HairSSSConfig{Enabled: true, Strands: strands}, true},
		{scene.HairSSSConfig{Enabled: true, HairMarschner: true, Strands: strands}, true},
		{scene.HairSSSConfig{Enabled: true, Subsurface: true, Strands: strands}, false},
		{scene.HairSSSConfig{Enabled: true, HairMarschner: true}, false},
		{scene.HairSSSConfig{Strands: strands}, false},
	} {
		note, _ := environmentDiagnostic(scene.EnvironmentIR{HairSSS: &tc.config})
		if got := strings.Contains(note.Message, "hairSSS.strands"); got != tc.want {
			t.Errorf("reported %v, want %v (%s)", got, tc.want, note.Message)
		}
	}
}
