//go:build !js || !wasm

package bundle

import (
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine"
)

// wideLineScene is lineScene with a stroke of six pixels on every object.
func wideLineScene(materials []engine.RenderMaterial, lines ...[2]float64) engine.RenderBundle {
	b := lineScene(materials, lines...)
	for i := range b.Objects {
		b.Objects[i].LineWidth = 6
	}
	return b
}

// TestWideLinesTakeTheirPass checks that wide lines keep the order of the passes
// and that thin lines stay in the stream of hairlines.
func TestWideLinesTakeTheirPass(t *testing.T) {
	b := wideLineScene([]engine.RenderMaterial{{Opacity: 0.5, BlendMode: "additive"}, {Opacity: 0.5}, {Opacity: 1}, {Opacity: 1}}, [2]float64{}, [2]float64{}, [2]float64{}, [2]float64{})
	b.Objects[3].LineWidth = 1
	r := &Renderer{}
	_, _, thin := r.worldLineBufferBytes(&b)
	if want := [3]worldLineRange{{0, 1}, {1, 1}, {2, 1}}; r.wideRanges != want {
		t.Errorf("wide ranges = %v, want one segment in each pass: %v", r.wideRanges, want)
	}
	if thin[0].count != 2 || thin[1].count+thin[2].count != 0 {
		t.Errorf("thin ranges = %v, want the two ends of one hairline", thin)
	}
	b.Objects[3].LineDash = true
	r.wideScratch = nil
	if r.worldLineBufferBytes(&b); r.wideRanges[0].count != 2 {
		t.Errorf("a thin dashed line is not in the wide stream: %v", r.wideRanges)
	}
}

// TestWideLinesShowAuthoredColorsAndBlend compares a wide line with its color
// and with the same line at half opacity, alone and twice in the additive pass.
func TestWideLinesShowAuthoredColorsAndBlend(t *testing.T) {
	solid := wideLineScene([]engine.RenderMaterial{{Opacity: 1}}, [2]float64{0, 0})
	_, thin := drawLines(t, lineScene([]engine.RenderMaterial{{Opacity: 1}}, [2]float64{0, 0}))
	lit, full := drawLines(t, solid)
	if lit != 6*64 || full != thin {
		t.Errorf("the wide line lights %d pixels in %v, a hairline is %v", lit, full, thin)
	}
	_, half := drawLines(t, wideLineScene([]engine.RenderMaterial{{Opacity: 0.5}}, [2]float64{0, 0}))
	if half.R+20 > full.R || half.R < 20 {
		t.Errorf("a wide line at half opacity is %v, a full one %v", half, full)
	}
	additive := engine.RenderMaterial{Opacity: 0.5, BlendMode: "additive"}
	if _, twice := drawLines(t, wideLineScene([]engine.RenderMaterial{additive, additive}, [2]float64{0, 0}, [2]float64{0, 0})); twice.R <= half.R+20 {
		t.Errorf("two additive wide lines give %v, no more than one alone: %v", twice, half)
	}
}

// TestWideLineResourcesFollowTheScene checks that a frame without wide lines
// builds nothing for them, that lines at rest are uploaded once, and that the
// segments are released with the last wide line.
func TestWideLineResourcesFollowTheScene(t *testing.T) {
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Destroy()
	frame := func(b engine.RenderBundle) int {
		t.Helper()
		d.queue.writes = nil
		if err := r.Frame(b, 64, 64, 0); err != nil {
			t.Fatal(err)
		}
		return countWritesTo(d, "bundle.wideLine.segments")
	}
	thin := lineScene([]engine.RenderMaterial{{Opacity: 1}}, [2]float64{0, 0})
	frame(thin)
	if r.wideUniform != nil || r.wideBuffer != nil || r.widePipelines != [3]worldLinePipelineSet{} {
		t.Error("a scene of hairlines builds the resources of wide lines")
	}
	wide := wideLineScene([]engine.RenderMaterial{{Opacity: 1}}, [2]float64{0, 0})
	if writes := frame(wide); writes != 1 {
		t.Errorf("the first frame writes the segments %d times, want 1", writes)
	}
	labels := d.encoders[len(d.encoders)-1].passes
	if !slices.ContainsFunc(labels, func(p *fakeRenderPass) bool {
		return slices.ContainsFunc(p.pipelineLabels, func(l string) bool { return strings.HasPrefix(l, "bundle.wideLine") })
	}) {
		t.Error("no pass draws with bundle.wideLine")
	}
	if writes := frame(wide); writes != 0 {
		t.Errorf("a line at rest is written %d more times", writes)
	}
	wide.Objects[0].LineWidth = 9
	if writes := frame(wide); writes != 1 {
		t.Errorf("a new width is written %d times, want 1", writes)
	}
	if frame(thin); r.wideBuffer != nil {
		t.Error("the segments stay after the last wide line")
	}
}

// BenchmarkFrameWideLines draws 1,000 wide segments that do not move.
func BenchmarkFrameWideLines(b *testing.B) {
	lines := make([][2]float64, 1000)
	scene := wideLineScene([]engine.RenderMaterial{{Opacity: 1}}, lines...)
	d := newFakeDevice()
	r, err := New(Config{Device: d, Surface: fakeSurface{}})
	if err != nil {
		b.Fatal(err)
	}
	defer r.Destroy()
	b.ReportAllocs()
	for b.Loop() {
		d.queue.writes, d.encoders = d.queue.writes[:0], d.encoders[:0]
		if err := r.Frame(scene, 64, 64, 0); err != nil {
			b.Fatal(err)
		}
	}
}
