package docs

import (
	"math"
	"reflect"
	"testing"

	"m31labs.dev/gosx/examples/gosx-docs/internal/beachgen"
	"m31labs.dev/gosx/scene"
)

var blackglassCameraViews = []string{"shore", "glass", "cliff", "pools", "ship", "beacon", "hollow"}

// The initial program, presentation presets and live updates must build
// identical cameras from the one view-aware helper.
func TestBlackglassBeachCameraPathsIdentical(t *testing.T) {
	pres := BlackglassBeachExperience("shore", beachgen.PeriodGolden).Presentation
	presByID := map[string]scene.IRCamera{}
	for _, v := range pres.Views {
		presByID[v.ID] = v.Camera
	}
	for _, id := range blackglassCameraViews {
		want := blackglassBeachCamera(blackglassBeachViewFor(id))
		if got := BlackglassBeachProgram(id, beachgen.PeriodGolden).Camera; !reflect.DeepEqual(got, want) {
			t.Errorf("%s program camera = %+v, want %+v", id, got, want)
		}
		if got := presByID[id]; !reflect.DeepEqual(got, scene.CameraIR(want)) {
			t.Errorf("%s presentation camera = %+v, want %+v", id, got, want)
		}
		if got := BlackglassBeachViewUpdate(id, beachgen.PeriodGolden, beachgen.PeriodGolden).Camera; !reflect.DeepEqual(got, scene.CameraIR(want)) {
			t.Errorf("%s live camera = %+v, want %+v", id, got, want)
		}
		if want.FOV <= 0 || want.PortraitFOV <= 0 || want.Near <= 0 || want.Far <= want.Near {
			t.Errorf("%s camera frustum invalid: %+v", id, want)
		}
	}
}

func TestBlackglassBeachCameraViewAware(t *testing.T) {
	// Wide portrait for close subjects: pools and the ship's helm.
	for _, id := range []string{"pools", "ship"} {
		if got := blackglassBeachCamera(blackglassBeachViewFor(id)); got.PortraitFOV != 95 {
			t.Errorf("%s PortraitFOV = %v, want 95", id, got.PortraitFOV)
		}
	}
	// Longer lens from the elevated cliff.
	cliff := blackglassBeachCamera(blackglassBeachViewFor("cliff"))
	if cliff.FOV >= 50 || cliff.PortraitFOV >= 70 {
		t.Errorf("cliff lens FOV=%v PortraitFOV=%v, want longer than defaults 50/70", cliff.FOV, cliff.PortraitFOV)
	}
	// Default lens elsewhere.
	for _, id := range []string{"shore", "glass", "beacon", "hollow"} {
		if got := blackglassBeachCamera(blackglassBeachViewFor(id)); got.FOV != 50 || got.PortraitFOV != 70 {
			t.Errorf("%s lens = %v/%v, want 50/70", id, got.FOV, got.PortraitFOV)
		}
	}
}

// Every viewpoint keeps terrain eye clearance in every period (periods do
// not move cameras, so clearance is period-independent by construction).
func TestBlackglassBeachCameraTerrainClearance(t *testing.T) {
	for _, id := range blackglassCameraViews {
		if id == "ship" {
			continue // fixed jetty-deck eye beside the helm, not a terrain eye
		}
		v := blackglassBeachViewFor(id)
		floor := beachgen.TerrainHeight(v.Position.X, v.Position.Z, beachgen.Seed)
		if v.Position.Y < floor+0.5 {
			t.Errorf("%s eye Y=%v below terrain clearance floor %v", id, v.Position.Y, floor+0.5)
		}
	}
	// Pools stay a low, grazing reflection study.
	pools := blackglassBeachViewFor("pools")
	if pools.Target.Y >= pools.Position.Y {
		t.Errorf("pools view not grazing down to the water: pos=%v target=%v", pools.Position, pools.Target)
	}
	if pools.Position.Y > beachgen.TerrainHeight(10.8, 10.6, beachgen.Seed)+1.0 {
		t.Errorf("pools eye Y=%v more than 1m above local terrain", pools.Position.Y)
	}
}

// Default shore pose frames the glass monolith near centre: it looks
// past the monolith toward the open shore, not at the lighthouse.
// (An earlier offset aimed the lighthouse onto a third; that was
// visually reverted, so no lighthouse framing is asserted here.)
func TestBlackglassBeachShoreFramesMonolith(t *testing.T) {
	v := blackglassBeachViewFor("shore")
	ax, az := v.Target.X-v.Position.X, v.Target.Z-v.Position.Z
	bx, bz := float64(beachgen.MonolithX)-v.Position.X, float64(beachgen.MonolithZ)-v.Position.Z
	cos := (ax*bx + az*bz) / (math.Hypot(ax, az) * math.Hypot(bx, bz))
	angle := math.Acos(math.Max(-1, math.Min(1, cos))) * 180 / math.Pi
	if angle > 15 {
		t.Fatalf("shore aim is %.1f deg off the glass monolith, want near centre (<=15)", angle)
	}
}
