package ref_test

import (
	"fmt"

	"m31labs.dev/gosx/render/lit2d"
	"m31labs.dev/gosx/render/lit2d/ref"
)

// A one-layer frame: a 4x4 green layer on the play plane, no palette.
func Example() {
	o, err := ref.New(lit2d.Config{Width: 8, Height: 6})
	if err != nil {
		panic(err)
	}
	art := &lit2d.Buffer{W: 4, H: 4, Albedo: make([]byte, 64), Aux: make([]byte, 64)}
	for i := 0; i < 16; i++ {
		art.Albedo[i*4+1] = 200
		art.Aux[i*4], art.Aux[i*4+2], art.Aux[i*4+3] = 143, 128, 128 // depth byte, normal 0
	}
	if err := o.SetLayers([]lit2d.Layer{{Pix: art, Parallax: [2]float64{1, 1}}}); err != nil {
		panic(err)
	}
	f := lit2d.NewFrame(0, 0, 0)
	f.Reset(lit2d.Camera{X: 0, Zoom: 1}, 0)
	world := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Parallax: [2]float64{1, 1}})
	f.SkyClass = world
	f.Layer(lit2d.LayerState{ID: 0, Class: world})
	if _, err := o.Submit(f); err != nil {
		panic(err)
	}
	t := o.Targets()
	i := 1*t.BW + 1 // view pixel (0,0)
	fmt.Println(t.BW, t.BH, t.Albedo[i*4:i*4+4], t.Depth[i], t.Depth[0])
	// Output: 10 8 [0 200 0 0] 143 255
}
