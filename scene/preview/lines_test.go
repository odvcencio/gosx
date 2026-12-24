package preview

import (
	"math"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
)

// lineScene looks along Z at a frame of 100 by 100 pixels that is two units wide,
// so a unit is 50 pixels.
func lineScene(object scene.ObjectIR) scene.SceneIR {
	object.Kind, object.Color, object.MaterialKind = "lines", "#ffffff", "line-basic"
	return scene.SceneIR{Objects: []scene.ObjectIR{object}, Environment: scene.EnvironmentIR{AmbientIntensity: 1}}
}

func renderLines(t *testing.T, ir scene.SceneIR) *Result {
	t.Helper()
	result, err := RenderIR(ir, Options{Width: 100, Height: 100, DisablePostFX: true, DisableShadows: true, Background: "#000000",
		OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 5), Left: -1, Right: 1, Top: 1, Bottom: -1, Near: 0.1, Far: 50}})
	if err != nil {
		t.Fatal(err)
	}
	return result
}

// litPixels counts the pixels of a column or row that a line covers.
func litPixels(result *Result, vertical bool, at int) (count, runs int) {
	on := false
	for i := range 100 {
		x, y := i, at
		if vertical {
			x, y = at, i
		}
		lit := result.Image.RGBAAt(x, y).G > 100
		if lit {
			count++
			if !on {
				runs++
			}
		}
		on = lit
	}
	return count, runs
}

func acrossLine() scene.ObjectIR {
	return scene.ObjectIR{ID: "path", Points: []scene.Vector3{scene.Vec3(-0.8, 0, 0), scene.Vec3(0.8, 0, 0)}, LineSegments: [][2]int{{0, 1}}}
}

// TestLineWidthIsInPixels draws a line of 80 pixels and counts its height. A
// width up to one is a hairline.
func TestLineWidthIsInPixels(t *testing.T) {
	for width, want := range map[float64]int{0: 1, 1: 1, 2: 2, 7: 7, 12: 12} {
		object := acrossLine()
		object.LineWidth = width
		result := renderLines(t, lineScene(object))
		if got, _ := litPixels(result, true, 50); got != want {
			t.Errorf("width %g covers %d pixels, want %d", width, got, want)
		}
		if got, _ := litPixels(result, false, 50); got < 79 || got > 81 {
			t.Errorf("width %g: the line is %d pixels long, want 80", width, got)
		}
		if len(result.Bundle.Diagnostics) != 0 {
			t.Errorf("width %g is reported: %+v", width, result.Bundle.Diagnostics)
		}
	}
}

// TestDashesFollowTheirSizes counts the dashes on 80 pixels. A dash is 2.5 widths
// long and a gap as long as a dash when the record does not say.
func TestDashesFollowTheirSizes(t *testing.T) {
	dashed := true
	for _, c := range []struct{ width, dash, gap, lit, runs float64 }{
		{2, 10, 10, 40, 4}, {2, 15, 5, 60, 4}, {2, 10, 0, 40, 4}, {4, 0, 0, 40, 4}, {0, 5, 15, 20, 4},
	} {
		object := acrossLine()
		object.LineWidth, object.LineDash, object.DashSize, object.GapSize = c.width, &dashed, c.dash, c.gap
		lit, runs := litPixels(renderLines(t, lineScene(object)), false, 49)
		if math.Abs(float64(lit)-c.lit) > 4 || runs != int(c.runs) {
			t.Errorf("%+v: %d lit pixels in %d dashes", c, lit, runs)
		}
	}
}

// TestLinesPathFollowsTheBrowser pins the rules of sceneLineSegments.
func TestLinesPathFollowsTheBrowser(t *testing.T) {
	points := []scene.Vector3{scene.Vec3(-1, 0, 0), scene.Vec3(1, 0, 0), scene.Vec3(0, 2, 0)}
	for name, c := range map[string]struct {
		points []scene.Vector3
		pairs  [][2]int
		want   int
	}{
		"pairs":                 {points, [][2]int{{0, 1}, {2, 0}}, 2},
		"bad pairs are dropped": {points, [][2]int{{0, 1}, {1, 1}, {-1, 0}, {0, 3}}, 1},
		"no pair joins in turn": {points, nil, 2},
		"only bad pairs too":    {points, [][2]int{{7, 8}}, 2},
		"one point":             {points[:1], nil, 0},
		"no points":             {nil, [][2]int{{0, 1}}, 0},
	} {
		if path := linesPath(c.points, c.pairs, [3]float64{}); len(path.segments) != c.want || len(path.normals) != c.want {
			t.Errorf("%s: %d segments with %d normals, want %d", name, len(path.segments), len(path.normals), c.want)
		}
	}
	path := linesPath(points, [][2]int{{0, 2}}, [3]float64{})
	if want := [3]float64{0, 1, 0}; path.normals[0][1] != want {
		t.Errorf("the normal of the top point is %v, want %v", path.normals[0][1], want)
	}
}

// TestInstancedLinesDrawEveryInstance gives a batch two places and two colors.
func TestInstancedLinesDrawEveryInstance(t *testing.T) {
	batch := scene.InstancedMeshIR{ID: "marks", Count: 2, Colors: []string{"#ff0000", "#00ff00"}, LineWidth: 4,
		Transforms: append(trsMatrix(0, 0.5, 0, 0, 0, 0, 1, 1, 1), trsMatrix(0, -0.5, 0, 0, 0, 0, 1, 1, 1)...)}
	batch.Kind, batch.Points = "lines", acrossLine().Points
	check := func(name string) {
		result := renderLines(t, scene.SceneIR{InstancedMeshes: []scene.InstancedMeshIR{batch}})
		top, bottom := result.Image.RGBAAt(50, 25), result.Image.RGBAAt(50, 75)
		if top.R < 100 || top.G > 50 || bottom.G < 100 || bottom.R > 50 {
			t.Errorf("%s: the instances are %v and %v, want red and green", name, top, bottom)
		}
		if len(result.Bundle.Diagnostics) != 0 {
			t.Errorf("%s is reported: %+v", name, result.Bundle.Diagnostics)
		}
	}
	check("a batch of lines")

	wire := true
	batch.Kind, batch.Points, batch.Wireframe = "box", nil, &wire
	batch.Width, batch.Height, batch.Depth = 1.6, 0.00001, 0.00001
	check("a batch of wireframes")
}

// TestLineBehindTheCameraIsCut draws a wide line that starts far behind the
// camera. It must stay on its side of the picture.
func TestLineBehindTheCameraIsCut(t *testing.T) {
	object := acrossLine()
	object.Points = []scene.Vector3{scene.Vec3(0.5, 0, 20), scene.Vec3(0.5, 0, -20)}
	object.LineWidth = 6
	result, err := RenderIR(lineScene(object), Options{Width: 100, Height: 100, DisablePostFX: true, DisableShadows: true, Background: "#000000",
		Camera: &scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 5), FOV: 60, Near: 0.1, Far: 100}})
	if err != nil {
		t.Fatal(err)
	}
	if left := result.Image.RGBAAt(20, 50); left.G > 20 {
		t.Errorf("the line crosses to the left half: %v", left)
	}
	for _, x := range []int{55, 75, 98} {
		if right := result.Image.RGBAAt(x, 50); right.G < 100 {
			t.Errorf("the line is missing at %d: %v", x, right)
		}
	}
}

// TestLinesHonorOpacityAndDepth draws a wide line behind a box and one that lets
// the background through.
func TestLinesHonorOpacityAndDepth(t *testing.T) {
	object := acrossLine()
	object.LineWidth = 6
	ir := lineScene(object)
	full := renderLines(t, ir).Image.RGBAAt(50, 50).G
	half := 0.3
	ir.Objects[0].Opacity = &half
	if thin := renderLines(t, ir).Image.RGBAAt(50, 50).G; thin >= full || thin < 20 {
		t.Errorf("a line of opacity 0.3 is %d, and %d without", thin, full)
	}
	ir.Objects[0].Opacity = nil
	ir.Objects = append(ir.Objects, scene.ObjectIR{ID: "box", Kind: "box", Width: 0.4, Height: 0.4, Depth: 0.4, Z: 1, Color: "#ff0000", MaterialKind: "flat"})
	result := renderLines(t, ir)
	if c := result.Image.RGBAAt(50, 50); c.G > 50 {
		t.Errorf("the box does not hide the line: %v", c)
	}
	if c := result.Image.RGBAAt(20, 50); c.G < 100 {
		t.Errorf("the line is missing beside the box: %v", c)
	}
}

// TestLineMaterialKindIsReportedOnMeshes keeps the report for a ball with a line
// material, which the native renderer shades as standard.
func TestLineMaterialKindIsReportedOnMeshes(t *testing.T) {
	result := renderLines(t, scene.SceneIR{Objects: []scene.ObjectIR{{ID: "ball", Kind: "sphere", Radius: 0.5, MaterialKind: "line-dashed"}}})
	for _, d := range result.Bundle.Diagnostics {
		if strings.Contains(d.Message, "materialKind") {
			return
		}
	}
	t.Errorf("a line material on a ball is not reported: %+v", result.Bundle.Diagnostics)
}
