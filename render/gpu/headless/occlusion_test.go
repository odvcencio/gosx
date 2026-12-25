package headless

import (
	"math"
	"math/rand/v2"
	"testing"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
)

// The occlusion passes leave out work whose result is known. Each test compares such
// a shortcut with the formula of the shader, bit by bit.

func TestDefaultBlurReadsWholePixels(t *testing.T) {
	const w, h = 5, 4
	texture := &Texture{width: w, height: h, layers: 1, format: gpu.FormatRGBA16Float, data: make([]byte, w*h*8)}
	random := rand.New(rand.NewPCG(1, 2))
	for i := range w * h {
		writeTextureHalf(texture, 0, i%w, i/w, [4]float32{random.Float32(), random.Float32(), random.Float32(), 40 * random.Float32()})
	}
	texels := openTexels(texture)
	for y := range h {
		for x := range w {
			for _, step := range [][2]int{{-1, -1}, {1, -1}, {0, 1}, {1, 1}, {-1, 0}} {
				sampled := sampleHalf(texture, float32(x)+0.5+float32(step[0]), float32(y)+0.5+float32(step[1]))
				if got := texels[clampIndex(y+step[1], h)*w+clampIndex(x+step[0], w)]; got.value != sampled || got.direction != unpackDirection(sampled[1], sampled[2]) {
					t.Fatalf("beside %d,%d at %v: %v, want %v", x, y, step, got.value, sampled)
				}
			}
		}
	}
}

func TestHorizonMatchesTheShader(t *testing.T) {
	const w, h = 16, 12
	g := occlusionGather{depthSurface: depthSurface{depth: &Texture{width: w, height: h, layers: 1, format: gpu.FormatDepth32Float, depth: make([]float32, w*h)}}}
	g.depthSurface.invProj = [16]float32{0: 0.6, 5: 0.45, 11: -4.9, 14: -1, 15: 5}
	g.shape[2] = 0.01
	random := rand.New(rand.NewPCG(3, 4))
	for i := range g.depth.depth {
		g.depth.depth[i] = 0.9 + 0.11*random.Float32()
	}
	g.findPoints()
	inside := func() [3]float32 {
		return [3]float32{random.Float32()*2 - 1, random.Float32()*2 - 1, random.Float32()*2 - 1}
	}
	raised := 0
	for i := range 20000 {
		p, n, eye := g.points[random.IntN(w*h)].at, normalize3(inside()), normalize3(inside())
		u, v, horizon, reach := random.Float32()*1.2-0.1, random.Float32()*1.2-0.1, random.Float32()*2-1, 0.1+2*random.Float32()
		if i%9 == 0 {
			u = 1 // the last edge itself
		} else if i%9 == 1 {
			v = 1
		}
		want := func() float32 {
			if min(u, v) < 0 || max(u, v) > 1 {
				return horizon
			}
			x, y := int(u*w), int(v*h)
			depth := g.depthAt(x, y)
			if depth >= 0.99999 {
				return horizon
			}
			away := subVec3(g.viewPosition((float32(x)+0.5)/w, (float32(y)+0.5)/h, depth), p)
			far := length3(away)
			if dotVec3(away, n) <= float32(g.shape[2]*far) {
				return horizon
			}
			return max(horizon, mix(horizon, dotVec3(away, eye)/max(far, 1e-5)-g.shape[2], smoothstep(0, 1, 1-far/reach)))
		}()
		if got := g.higher(horizon, u, v, p, n, eye, reach); got != want {
			t.Fatalf("horizon %v, want %v", got, want)
		}
		if want > horizon {
			raised++
		}
	}
	if raised < 500 {
		t.Errorf("only %d samples raise the horizon, so the test says little", raised)
	}
}

func TestOcclusionConstants(t *testing.T) {
	for _, v := range []float32{float32(math.NaN()), -1.5, -1, -0.99, 0, 0.3, 1, 1.5} {
		if want := float32(det.Acos(float64(clampRange(v, -1, 1)))); arcCosine(v) != want {
			t.Errorf("the arc cosine of %v is %v, want %v", v, arcCosine(v), want)
		}
	}
	for _, exponent := range []float64{math.Exp2(-17), 0.01, 0.5} {
		if got := det.Pow(1, exponent); got != 1 {
			t.Errorf("1 to the power of %v is %v", exponent, got)
		}
	}
}
