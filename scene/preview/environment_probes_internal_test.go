package preview

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
)

// greenRoom is a probe around the whole scene that lights it green.
func greenRoom(t *testing.T) scene.EnvironmentProbe {
	t.Helper()
	return scene.EnvironmentProbe{ID: "room", Position: scene.Vec3(0, 1, 0), BlendDistance: 0.1, IBL: bakedGreen(t),
		Influence: scene.ProbeBounds{Min: scene.Vec3(-9, -9, -9), Max: scene.Vec3(9, 9, 9)}}
}

func TestEnvironmentProbesReachTheFrame(t *testing.T) {
	off, dim := 0.0, 0.5
	room := greenRoom(t)
	room.Projection = &scene.ProbeBounds{Min: scene.Vec3(-1, 0, -1), Max: scene.Vec3(1, 2, 1)}
	room.Intensity = &dim
	dark := greenRoom(t)
	dark.ID, dark.Intensity = "dark", &off
	got, notes := environmentProbes([]scene.EnvironmentProbe{room, dark}, func(url string) string { return url })
	if len(notes) != 0 || len(got) != 1 {
		t.Fatalf("%d probes with the notes %+v, want the first one only", len(got), notes)
	}
	probe := got[0]
	if probe.ID != "room" || probe.Position != [3]float64{0, 1, 0} || probe.Influence.Min[0] != -9 || probe.Influence.Max[2] != 9 ||
		probe.Projection == nil || probe.Projection.Max != [3]float64{1, 2, 1} || probe.BlendDistance != 0.1 || probe.Intensity != 0.5 ||
		probe.IBL.Radiance != room.IBL.Radiance.URI || probe.IBL.Irradiance != room.IBL.Irradiance.URI || probe.IBL.BRDFLUT != room.IBL.BRDFLUT.URI {
		t.Errorf("the frame gets %+v", probe)
	}
}

func TestUnusableEnvironmentProbesAreReported(t *testing.T) {
	good := greenRoom(t)
	for want, change := range map[string]func(*scene.EnvironmentProbe){
		"probes[1].id":         func(p *scene.EnvironmentProbe) { p.ID = " " },
		"same ID":              func(p *scene.EnvironmentProbe) { p.ID = good.ID },
		"probes[1].influence":  func(p *scene.EnvironmentProbe) { p.Influence.Max = p.Influence.Min },
		"probes[1].projection": func(p *scene.EnvironmentProbe) { p.Position.X = 20 },
		"blend distance":       func(p *scene.EnvironmentProbe) { p.BlendDistance = -1 },
		"BRDF model":           func(p *scene.EnvironmentProbe) { p.IBL.BRDFModel = "charlie" },
	} {
		bad := good
		bad.ID = "bad"
		change(&bad)
		got, notes := environmentProbes([]scene.EnvironmentProbe{good, bad}, func(url string) string { return url })
		if len(got) != 1 || len(notes) != 1 || !strings.Contains(notes[0].Message, want) {
			t.Errorf("%s: %d probes with the notes %+v", want, len(got), notes)
		}
	}
	var many []scene.EnvironmentProbe
	for _, id := range strings.Fields("a b c d e") {
		good.ID = id
		many = append(many, good)
	}
	if got, notes := environmentProbes(many, func(url string) string { return url }); len(got) != 4 || len(notes) != 1 || notes[0].Target != "e" {
		t.Errorf("of five probes %d are drawn, with the notes %+v", len(got), notes)
	}
}
