package deformable

import (
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

func heroMesh(t *testing.T, cfg PresetConfig, id string) scene.Mesh {
	t.Helper()
	for _, n := range cfg.Scene.Graph.Nodes {
		if m, ok := n.(scene.Mesh); ok && m.ID == id {
			return m
		}
	}
	t.Fatalf("mesh %q not found", id)
	return scene.Mesh{}
}

func TestHeroSphereInitialClearance(t *testing.T) {
	cfg := SceneConfigForOptions(DemoOptions{Preset: PresetHeroCape})
	sphere := heroMesh(t, cfg, "collision-sphere-mesh")
	if sphere.Position != scene.Vec3(0.15, 1.08, 0.72) {
		t.Fatalf("sphere rest position = %+v, want (0.15 1.08 0.72)", sphere.Position)
	}
	geometry, ok := sphere.Geometry.(scene.SphereGeometry)
	if !ok || geometry.Radius != 0.42 {
		t.Fatalf("sphere geometry = %#v, want radius 0.42", sphere.Geometry)
	}
	cape := heroMesh(t, cfg, PresetHeroCape)
	buf, ok := cape.Geometry.(scene.BufferGeometry)
	if !ok {
		t.Fatalf("cape geometry = %T, want BufferGeometry", cape.Geometry)
	}
	minDist := math.Inf(1)
	for i := 0; i+2 < len(buf.Positions); i += 3 {
		dx := buf.Positions[i] + cape.Position.X - sphere.Position.X
		dy := buf.Positions[i+1] + cape.Position.Y - sphere.Position.Y
		dz := buf.Positions[i+2] + cape.Position.Z - sphere.Position.Z
		minDist = math.Min(minDist, math.Sqrt(dx*dx+dy*dy+dz*dz))
	}
	if clearance := minDist - geometry.Radius; clearance <= 0 {
		t.Fatalf("initial clearance = %v, want > 0 (nearest %v)", clearance, minDist)
	}
	if arm := heroMesh(t, cfg, "hero-capsule-mesh"); arm.Spin.Z == 0 {
		t.Fatal("brass arm spin must be preserved")
	}
}

func TestHeroContactMotionLoopAndRelease(t *testing.T) {
	cfg := SceneConfigForOptions(DemoOptions{Preset: PresetHeroCape})
	var clip *scene.AnimationClip
	for i := range cfg.Scene.Graph.Nodes {
		if c, ok := cfg.Scene.Graph.Nodes[i].(scene.AnimationClip); ok && c.Name == "cloth-contact" {
			clip = &c
		}
	}
	if clip == nil || clip.Duration != 5 || len(clip.Channels) != 1 {
		t.Fatalf("cloth-contact clip = %+v", clip)
	}
	ch := clip.Channels[0]
	if len(ch.Times) != 21 || len(ch.Values) != 3*len(ch.Times) {
		t.Fatalf("keys = %d times, %d values", len(ch.Times), len(ch.Values))
	}
	if ch.Times[0] != 0 || ch.Times[len(ch.Times)-1] != 5 {
		t.Fatalf("loop bounds = %v..%v, want 0..5", ch.Times[0], ch.Times[len(ch.Times)-1])
	}
	for i, tm := range ch.Times {
		if i > 0 && tm <= ch.Times[i-1] {
			t.Fatalf("times not increasing at %d: %v", i, ch.Times)
		}
		for _, v := range ch.Values[i*3 : i*3+3] {
			if math.IsNaN(v) || math.IsInf(v, 0) {
				t.Fatalf("non-finite value at key %d", i)
			}
		}
	}
	// Stable loop: first and last offsets are exactly the rest offset.
	for k := 0; k < 3; k++ {
		if ch.Values[k] != 0 || ch.Values[len(ch.Values)-3+k] != 0 {
			t.Fatalf("loop offset key %d = %v/%v, want 0", k, ch.Values[k], ch.Values[len(ch.Values)-3+k])
		}
	}
	// Far pose at t=2.0 (index 8): z=0.72-1.22=-0.50, y=1.08+0.15.
	far := ch.Values[8*3 : 8*3+3]
	if far[0] != 0 || math.Abs(far[1]-0.15) > 1e-12 || math.Abs(far[2]+1.22) > 1e-12 {
		t.Fatalf("far offset = %v, want [0 0.15 -1.22]", far)
	}
	// Release is smooth and monotonic back to zero.
	for i := 13; i < len(ch.Times); i++ {
		if ch.Values[i*3+2] < ch.Values[(i-1)*3+2] {
			t.Fatalf("release not monotonic at t=%v: %v", ch.Times[i], ch.Values)
		}
	}
}

func TestCapeGeometryNormals(t *testing.T) {
	geom, pins := buildClothCapeGeometry(15, 18)
	if len(geom.Normals) != len(geom.Positions) {
		t.Fatalf("normals %d, positions %d", len(geom.Normals), len(geom.Positions))
	}
	distinct := map[[3]float64]bool{}
	for i := 0; i+2 < len(geom.Normals); i += 3 {
		n := geom.Normals[i : i+3]
		length := math.Sqrt(n[0]*n[0] + n[1]*n[1] + n[2]*n[2])
		if math.IsNaN(length) || math.IsInf(length, 0) || math.Abs(length-1) > 1e-9 {
			t.Fatalf("normal %d length = %v, want unit finite", i/3, length)
		}
		distinct[[3]float64{n[0], n[1], n[2]}] = true
	}
	if len(distinct) < 2 {
		t.Fatal("normals are constant; sculpted geometry normals expected")
	}
	if len(pins) == 0 || len(geom.UVs) != 2*len(geom.Positions)/3 {
		t.Fatalf("pins=%v uvs=%d positions=%d", pins, len(geom.UVs), len(geom.Positions))
	}
}

func TestEnvironmentWindClothOnly(t *testing.T) {
	hero := SceneConfigForOptions(DemoOptions{Preset: PresetHeroCape, HasWind: true, Wind: 0.85})
	if hero.Scene.Environment.Wind == nil || hero.Scene.Environment.Wind.Speed <= 0 || hero.Scene.Environment.Wind.Speed > 4 {
		t.Fatalf("hero wind = %+v, want modest breeze", hero.Scene.Environment.Wind)
	}
	defaultHero := SceneConfigForOptions(DemoOptions{Preset: PresetHeroCape})
	if defaultHero.Scene.Environment.Wind != nil {
		t.Fatalf("default hero wind = %+v, want nil", defaultHero.Scene.Environment.Wind)
	}
	noWind := SceneConfigForOptions(DemoOptions{Preset: PresetHeroCape, HasWind: true, Wind: 0})
	if noWind.Scene.Environment.Wind != nil {
		t.Fatalf("hero wind with Wind=0 = %+v, want nil", noWind.Scene.Environment.Wind)
	}
	for _, preset := range []string{PresetJellyDrop, PresetSquishyBar, PresetCrushShell, PresetTrampolineDrop} {
		cfg := SceneConfigForOptions(DemoOptions{Preset: preset, HasWind: true, Wind: 1})
		if cfg.Scene.Environment.Wind != nil {
			t.Fatalf("%s wind = %+v, want nil (no wind on solids/other presets)", preset, cfg.Scene.Environment.Wind)
		}
	}
}
