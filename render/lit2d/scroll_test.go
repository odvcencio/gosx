// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Sources: assets/engine/gfx/passes/gbuffer.js:461-476, design section 4.6.
// Changes: deterministic Go property tests of remainder and dither invariants.

package lit2d

import (
	"math"
	"math/rand"
	"testing"
	"testing/quick"
)

func TestScrollBoundaries(t *testing.T) {
	for _, tt := range []struct {
		name      string
		camera    float64
		scroll    int32
		anchor    uint8
		remainder float64
	}{
		{"origin", 0, -1, 3, 0},
		{"negative whole", -3, -4, 0, 0},
		{"negative fraction", -0.25, -2, 2, 0.75},
		{"positive tie", 0.5 / 4096, -1, 3, 1.0 / 4096},
		{"negative tie", -0.5 / 4096, -2, 2, 1},
		{"below zero", -1e-8, -2, 2, 1},
		{"below whole", 1 - 1e-8, -1, 3, 1},
		{"above whole", 1 + 1e-8, 0, 0, 0},
		{"quarter", 0.25, -1, 3, 0.25},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c := ScrollClass{Kind: ScrollWorld, Parallax: [2]float64{1, 1}}
			got := c.At(Camera{X: tt.camera, Y: tt.camera})
			want := ClassScroll{[2]int32{tt.scroll, tt.scroll}, [2]uint8{tt.anchor, tt.anchor}, [2]float64{tt.remainder, tt.remainder}}
			if got != want {
				t.Fatalf("got %+v, want %+v", got, want)
			}
		})
	}
	c := ScrollClass{Kind: ScrollParallax, Parallax: [2]float64{0.5, 1.25}, Offset: [2]int32{-3, 2}}
	if got, want := c.At(Camera{X: -2.25, Y: 9.75}), (ClassScroll{[2]int32{0, 9}, [2]uint8{0, 1}, [2]float64{0.875, 0.1875}}); got != want {
		t.Fatalf("asymmetric axes: got %+v, want %+v", got, want)
	}
}

func TestScrollProperties(t *testing.T) {
	property := func(cx, cy int32, px, py, ox, oy, bx, by int16) bool {
		cam := Camera{X: float64(cx) / 65536, Y: float64(cy) / 65536}
		c := ScrollClass{Kind: ScrollParallax, Parallax: [2]float64{float64(px) / 8192, float64(py) / 8192}, Offset: [2]int32{int32(ox), int32(oy)}}
		s := c.At(cam)
		for axis, camera := range [2]float64{cam.X, cam.Y} {
			f := camera * c.Parallax[axis]
			r := s.Remainder[axis]
			if r < 0 || r > 1 || r*4096 != math.Trunc(r*4096) {
				return false
			}
			// Independent reconstruction checks the offset, pad and snap error.
			whole := int64(s.Scroll[axis]) + int64(c.Offset[axis]) + 1
			if whole != int64(math.Floor(f)) || math.Abs(float64(whole)+r-f) > 0.5/4096 {
				return false
			}
			if int64(s.Anchor[axis]) != ((int64(s.Scroll[axis])%4)+4)%4 {
				return false
			}
			// The grade's buffer+anchor Bayer cell must be the layer pixel's.
			buf := int64([2]int16{bx, by}[axis])
			layer := buf + int64(s.Scroll[axis])
			if ((buf+int64(s.Anchor[axis]))%4+4)%4 != (layer%4+4)%4 {
				return false
			}
		}
		return true
	}
	if err := quick.Check(property, &quick.Config{MaxCount: 10000, Rand: rand.New(rand.NewSource(1))}); err != nil {
		t.Fatal(err)
	}
}

func TestScrollWholeCellTranslation(t *testing.T) {
	property := func(raw int32, offset int16, choice uint8) bool {
		p := [...]float64{0.25, 0.5, 1, 2}[choice&3]
		c := ScrollClass{Kind: ScrollParallax, Parallax: [2]float64{p, p}, Offset: [2]int32{int32(offset), -int32(offset)}}
		cam := Camera{X: float64(raw) / 65536, Y: -float64(raw) / 65536}
		a := c.At(cam)
		b := c.At(Camera{X: cam.X + 4/p, Y: cam.Y - 4/p})
		return a.Remainder == b.Remainder && a.Anchor == b.Anchor &&
			b.Scroll[0] == a.Scroll[0]+4 && b.Scroll[1] == a.Scroll[1]-4
	}
	if err := quick.Check(property, &quick.Config{MaxCount: 5000, Rand: rand.New(rand.NewSource(2))}); err != nil {
		t.Fatal(err)
	}
}

func TestScreenScrollProperties(t *testing.T) {
	property := func(cx, cy, ox, oy int32) bool {
		c := ScrollClass{Kind: ScrollScreen, Parallax: [2]float64{1.1, -0.05}, Offset: [2]int32{ox, oy}}
		return c.At(Camera{X: float64(cx) / 7, Y: float64(cy) / 13}) == (ClassScroll{Scroll: [2]int32{-1, -1}})
	}
	if err := quick.Check(property, &quick.Config{MaxCount: 5000, Rand: rand.New(rand.NewSource(3))}); err != nil {
		t.Fatal(err)
	}
}
