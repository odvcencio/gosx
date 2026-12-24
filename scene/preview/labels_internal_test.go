package preview

import (
	"image"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// labelBounds finds the box of a label with an opaque white background.
func labelBounds(result *Result) image.Rectangle {
	var out image.Rectangle
	for y := range result.Image.Rect.Dy() {
		for x := range result.Image.Rect.Dx() {
			if c := result.Image.RGBAAt(x, y); c.R > 250 && c.G > 250 && c.B > 250 {
				out = out.Union(image.Rect(x, y, x+1, y+1))
			}
		}
	}
	return out
}

// TestLabelsFollowTheirRecord checks the box in the picture. A label of one line
// is 34 pixels high: 18 for the line and 8 of padding on each side.
func TestLabelsFollowTheirRecord(t *testing.T) {
	fov := 2 * math.Atan(0.5) * 180 / math.Pi
	draw := func(label scene.Label, time float64) image.Rectangle {
		t.Helper()
		label.Text, label.Background, label.Color, label.BorderColor = "Hello", "#ffffff", "#ffffff", "#ffffff"
		result, err := Render(scene.Props{Camera: scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 6), FOV: fov, Near: 0.1, Far: 100}, Graph: scene.NewGraph(label)},
			Options{Width: 160, Height: 120, Time: time, Background: "#000000"})
		if err != nil {
			t.Fatal(err)
		}
		return labelBounds(result)
	}
	base := draw(scene.Label{}, 0)
	if base.Dy() != 34 || base.Max.Y != 60-14 || base.Dx() < 40 || base.Dx() > 65 || max(base.Min.X+base.Max.X-160, 160-base.Min.X-base.Max.X) > 1 {
		t.Fatalf("the default label covers %v", base)
	}
	for _, tc := range []struct {
		name  string
		label scene.Label
		time  float64
		want  image.Rectangle
	}{
		{"offset", scene.Label{OffsetX: 10, OffsetY: 5}, 0, base.Add(image.Pt(10, 19))},
		{"position", scene.Label{Position: scene.Vec3(1, -1, 0)}, 0, base.Add(image.Pt(20, 20))},
		{"drift", scene.Label{Shift: scene.Vec3(1, 0, 0)}, 0, base.Add(image.Pt(20, 0))},
		{"below", scene.Label{AnchorY: scene.Zero}, 0, base.Add(image.Pt(0, 34))},
		{"line height", scene.Label{LineHeight: 28}, 0, image.Rect(base.Min.X, base.Min.Y-10, base.Max.X, base.Max.Y)},
	} {
		if got := draw(tc.label, tc.time); got != tc.want {
			t.Errorf("%s covers %v, want %v", tc.name, got, tc.want)
		}
	}
}

// TestLabelsStackWithSprites draws both on one layer, as the page does.
func TestLabelsStackWithSprites(t *testing.T) {
	ir := probeScene()
	ir.Labels = []scene.LabelIR{{ID: "name", Text: "Name", X: -0.4, Y: 0.2, Z: 0.5, OffsetY: 1, AnchorY: 0.5, Background: "#ffffff", Color: "#ffffff", Priority: 1}}
	alone := labelBounds(renderProbe(t, ir))
	ir.Sprites = []scene.SpriteIR{probeSprite()}
	above := renderProbe(t, ir)
	if got := labelBounds(above); got != alone || alone.Empty() {
		t.Errorf("the sprite covers a label with more priority: %v, want %v", got, alone)
	}
	ir.Sprites[0].Priority = 2
	if same(renderProbe(t, ir), above) {
		t.Error("the label covers a sprite with more priority")
	}
}
