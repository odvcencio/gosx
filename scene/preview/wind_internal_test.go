package preview

import (
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// windyPole is a pole of 2 by 0.2 in front of a camera that shows 6 by 4.5, a metre in
// 40 pixels. Its middle stands at (x, 0, 0) and is where the bend starts.
func windyPole(x float64, wind *scene.Wind, sway float64) scene.SceneIR {
	return scene.SceneIR{
		Environment: scene.EnvironmentIR{Wind: wind.SceneIR(), AmbientColor: "#ffffff", AmbientIntensity: 1},
		InstancedMeshes: []scene.InstancedMeshIR{{ID: "pole", Kind: "box", Width: 0.2, Height: 2, Depth: 0.2, Color: "#ffffff", Count: 1,
			Transforms: trsMatrix(x, 0, 0, 0, 0, 0, 1, 1, 1), Wind: &scene.InstancedWindIR{Sway: sway, Height: 1}}},
	}
}

func renderPole(t *testing.T, ir scene.SceneIR, time float64) *Result {
	t.Helper()
	result, err := RenderIR(ir, Options{Width: 240, Height: 180, Time: time, Background: "#000000",
		OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 6), Left: -3, Right: 3, Top: 2.25, Bottom: -2.25, Near: 0.1, Far: 20}})
	if err != nil {
		t.Fatal(err)
	}
	return result
}

// middleOfRow is where the bright pixels of a row have their middle, or NaN.
func middleOfRow(picture *image.RGBA, y int) float64 {
	sum, count := 0.0, 0.0
	for x := range picture.Bounds().Dx() {
		if picture.RGBAAt(x, y).G > 60 {
			sum, count = sum+float64(x)+0.5, count+1
		}
	}
	return sum / count
}

// The bend follows Wind.Sample, which programs use for sails and smoke.
func TestWindBendsAMesh(t *testing.T) {
	wind := &scene.Wind{Direction: 90, Speed: 8, Gust: 0.9, GustScale: 7, GustSpeed: 5, Frequency: 0.7}
	seen := map[int]bool{}
	for _, time := range []float64{0, 0.4, 0.9, 1.7} {
		result := renderPole(t, windyPole(-1, wind, 0.8), time)
		if len(result.Bundle.Diagnostics) != 0 {
			t.Fatalf("the wind is reported: %+v", result.Bundle.Diagnostics)
		}
		flutter := 0.75 + 0.25*math.Sin(2*math.Pi*0.7*time-0.37)
		tip := 0.8 * wind.Sample(-1, 0, time).X * 0.1 * flutter
		// The front face goes straight from its lower corners to the bent upper ones.
		top := 1 - 0.3*tip
		for _, y := range []float64{-0.8, 0, 0.6} {
			row := int(math.Floor(90 - y*40))
			at := 2.25 - (float64(row)+0.5)/40
			want := 120 + 40*(-1+tip*(at+1)/(top+1))
			if got := middleOfRow(result.Image, row); math.Abs(got-want) > 1 {
				t.Errorf("at %g s and a height of %g the pole stands at %.1f, want %.1f", time, y, got, want)
			}
		}
		seen[int(tip*40)] = true
	}
	if len(seen) < 3 {
		t.Errorf("the times of this test give only %d different bends", len(seen))
	}
}

func TestWindLeavesWhatDoesNotSway(t *testing.T) {
	storm := &scene.Wind{Direction: 90, Speed: 20}
	still := renderPole(t, windyPole(0, nil, 0), 0.5)
	for name, ir := range map[string]scene.SceneIR{"no sway": windyPole(0, storm, 0), "no wind": windyPole(0, nil, 1)} {
		if !same(renderPole(t, ir, 0.5), still) {
			t.Errorf("%s: the pole moves", name)
		}
	}
}

// A pole whose rest position is outside the picture still shows the top that bends
// into it.
func TestWindBendsAMeshIntoThePicture(t *testing.T) {
	storm := &scene.Wind{Direction: 90, Speed: 40, Gust: 0.01, Frequency: 0.1}
	if got := renderPole(t, windyPole(-4.9, nil, 0), 0); !math.IsNaN(middleOfRow(got.Image, 60)) {
		t.Fatal("the pole shows without wind")
	}
	bent := renderPole(t, windyPole(-4.9, storm, 1), 0)
	for y := range 180 {
		if !math.IsNaN(middleOfRow(bent.Image, y)) {
			return
		}
	}
	t.Error("the bent top of the pole is missing")
}

func TestScatteredPlantsSwayInTheFrame(t *testing.T) {
	flat := &scene.Terrain{Heightmap: &scene.Heightmap{Columns: 2, Rows: 2, Data: []uint16{0, 0, 0, 0}}, Width: 8}
	result, err := Render(scene.Props{Environment: scene.Environment{Terrain: flat, Wind: &scene.Wind{Speed: 6}},
		Graph: scene.NewGraph(scene.Scatter{Terrain: flat, Seed: 1, Species: []scene.ScatterSpecies{{Density: 1, Wind: 0.7, WindHeight: 2,
			LODs: []scene.ScatterLOD{{Distance: 100, Geometry: scene.BoxGeometry{Width: 0.1, Height: 1, Depth: 0.1}}}}}})}, Options{Width: 32, Height: 24})
	if err != nil {
		t.Fatal(err)
	}
	frame := result.Bundle
	if wind := frame.Environment.Wind; wind == nil || wind.Speed != 6 || wind.DirectionZ != 1 || wind.GustScale != 24 {
		t.Errorf("the frame has the wind %+v", wind)
	}
	if len(frame.InstancedMeshes) == 0 {
		t.Fatal("the frame has no plants")
	}
	for _, mesh := range frame.InstancedMeshes {
		if mesh.Wind == nil || mesh.Wind.Sway != 0.7 || mesh.Wind.Height != 2 {
			t.Errorf("a batch of plants has the sway %+v", mesh.Wind)
		}
	}
}
