package headless

import (
	"encoding/binary"
	"math"
	"os"
	"testing"
)

// TestRectFormFactorMatchesTheIntegral adds up the light of many small parts of
// a rectangle. The form factor approximates the horizon with a sphere, as
// three.js does, so it is a few percent off.
func TestRectFormFactorMatchesTheIntegral(t *testing.T) {
	for _, tc := range [][3][3]float64{
		{{0, 0, 2}, {1, 0, 0}, {0, 1, 0}},
		{{1.5, -0.5, 1.2}, {0.4, 0, -0.1}, {0, 0.7, 0}},
		{{-2, 1, 3}, {2, 0, 0}, {0, 1.5, 0.5}},
	} {
		const steps = 200
		normal := cross64(tc[1], tc[2])
		area := 4 * math.Sqrt(dot64(normal, normal)) / (steps * steps)
		want := 0.0
		for i := range steps {
			for j := range steps {
				u, v := (float64(i)+0.5)*2/steps-1, (float64(j)+0.5)*2/steps-1
				var p [3]float64
				for k := range p {
					p[k] = tc[0][k] + u*tc[1][k] + v*tc[2][k]
				}
				squared := dot64(p, p)
				want += p[2] * math.Abs(dot64(p, normal)) / math.Sqrt(dot64(normal, normal)) / (math.Pi * squared * squared) * area
			}
		}
		if got := rectFormFactor(tc[0], tc[1], tc[2]); math.Abs(got-want) > 0.05*want {
			t.Errorf("%v: %.5f, want %.5f", tc, got, want)
		}
	}
}

// TestRectHighlightMatchesTheIntegral adds up the GGX lobe over the parts of a
// rectangle, for white metal. The lobe is the browser's, with the correlated
// Smith term, which the table was fitted to. The fit is a few percent off, and more
// at grazing angles.
func TestRectHighlightMatchesTheIntegral(t *testing.T) {
	packed, err := os.ReadFile("../../bundle/rect_light_ltc.bin")
	if err != nil {
		t.Fatal(err)
	}
	table := make([]byte, 64*64*32)
	for i := range 64 * 64 {
		for j := range 6 {
			value := halfToFloat32(binary.LittleEndian.Uint16(packed[12*i+2*j:]))
			binary.LittleEndian.PutUint32(table[32*i+4*j:], math.Float32bits(value))
		}
	}
	program := litProgram{lighting: sceneLighting{rectTable: table}}
	unit := func(v [3]float64) [3]float64 {
		length := math.Sqrt(dot64(v, v))
		return [3]float64{v[0] / length, v[1] / length, v[2] / length}
	}
	light := sceneLight{kind: lightKindRectArea, position: [3]float32{-1, 0.2, 2}, intensity: 1, color: [3]float32{1, 1, 1}, decay: 2,
		halfWidth: [3]float32{1.2, 0, 0}, halfHeight: [3]float32{0, 0.8, 0}}
	white := [3]float32{1, 1, 1}
	for _, tc := range []struct {
		view      [3]float64
		roughness float64
	}{{[3]float64{0.5, 0, 1}, 0.3}, {[3]float64{0.5, 0, 1}, 0.7}, {[3]float64{0, 0, 1}, 0.5}, {[3]float64{1.5, -0.4, 1}, 0.45}} {
		view := unit(tc.view)
		alpha := tc.roughness * tc.roughness
		const steps = 300
		want, facing := 0.0, view[2]
		for i := range steps {
			for j := range steps {
				p := [3]float64{-1 + 1.2*((float64(i)+0.5)*2/steps-1), 0.2 + 0.8*((float64(j)+0.5)*2/steps-1), 2}
				toLight := unit(p)
				half := unit([3]float64{view[0] + toLight[0], view[1] + toLight[1], view[2] + toLight[2]})
				d := half[2]*half[2]*(alpha*alpha-1) + 1
				smith := toLight[2]*math.Sqrt(facing*facing*(1-alpha*alpha)+alpha*alpha) + facing*math.Sqrt(toLight[2]*toLight[2]*(1-alpha*alpha)+alpha*alpha)
				lobe := alpha * alpha / (math.Pi * d * d) * 0.5 / smith
				want += lobe * toLight[2] * toLight[2] / dot64(p, p) * 4 * 1.2 * 0.8 / (steps * steps)
			}
		}
		normal := [3]float32{0, 0, 1}
		got := program.rectAreaRadiance(&light, [3]float32{}, normal, [3]float32{float32(view[0]), float32(view[1]), float32(view[2])}, white, [3]float32{}, white, 1, 1, float32(tc.roughness), float32(facing))
		t.Logf("view %v roughness %g: %.4f, integral %.4f", tc.view, tc.roughness, got[0], want)
		if math.Abs(float64(got[0])-want) > 0.1*want {
			t.Errorf("view %v roughness %g: %.4f, want %.4f", tc.view, tc.roughness, got[0], want)
		}
	}
}

// TestTubeLightsLikeTheStripThatFacesThePoint compares a tube with a rectangle
// of its length and diameter that faces the point, all around the tube.
func TestTubeLightsLikeTheStripThatFacesThePoint(t *testing.T) {
	program := litProgram{lighting: sceneLighting{rectTable: make([]byte, 64*64*32)}}
	shade := func(light sceneLight, at, normal [3]float32) float32 {
		black := [3]float32{}
		return program.rectAreaRadiance(&light, at, normal, normal, [3]float32{1, 1, 1}, black, black, 0, 0, 0.5, 1)[0]
	}
	light := sceneLight{kind: lightKindRectArea, intensity: 1, color: [3]float32{1, 1, 1}, decay: 2, halfWidth: [3]float32{1.5, 0, 0}}
	tube, strip := light, light
	tube.coneAngle, tube.halfHeight = 2, [3]float32{0.1, 0, 0}
	for _, tc := range []struct{ at, normal, up [3]float32 }{
		{[3]float32{0, 0, 2}, [3]float32{0, 0, -1}, [3]float32{0, -0.1, 0}},
		{[3]float32{0, 0, -2}, [3]float32{0, 0, 1}, [3]float32{0, 0.1, 0}},
		{[3]float32{0, 2, 0}, [3]float32{0, -1, 0}, [3]float32{0, 0, 0.1}},
	} {
		strip.halfHeight = tc.up
		got, want := shade(tube, tc.at, tc.normal), shade(strip, tc.at, tc.normal)
		if want < 0.001 || math.Abs(float64(got-want)) > 1e-5 {
			t.Errorf("at %v the tube gives %g, the strip %g", tc.at, got, want)
		}
	}
	if got := shade(tube, [3]float32{4, 0, 0}, [3]float32{-1, 0, 0}); got != 0 {
		t.Errorf("a tube seen along its axis gives %g", got)
	}

	// Its back lights nothing, unless the light has two sides.
	back, normal := [3]float32{0, 0, -2}, [3]float32{0, 0, 1}
	strip.halfHeight = [3]float32{0, -0.1, 0}
	if got := shade(strip, back, normal); got != 0 {
		t.Errorf("the back of a light with one side gives %g", got)
	}
	strip.coneAngle = 1
	if front, got := shade(strip, [3]float32{0, 0, 2}, [3]float32{0, 0, -1}), shade(strip, back, normal); got != front || got <= 0 {
		t.Errorf("the back of a light with two sides gives %g, the front %g", got, front)
	}
}
