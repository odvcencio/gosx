# Lit 2D reference renderer (G-buffer and unlit path)

`render/lit2d/ref` is a CPU renderer that turns a `lit2d.Frame` into the
G-buffer targets and a palette-snapped `final` image. It is the test oracle for
the browser runtime: the GPU passes must reproduce its bytes exactly. Games do
not link it; use it from tests and tools.

The package comment in `render/lit2d/ref/doc.go` states every pixel rule in
whole numbers (coverage, depth test, sprite transforms, sky, scroll class,
snap). This page shows how to run it.

## Example

```go
o, err := ref.New(lit2d.Config{Width: 96, Height: 64})
if err != nil {
	return err
}
o.SetSnap(lut.GPUSnap(0.03)) // lut is a *palette.LUT; optional

art := &lit2d.Buffer{W: 4, H: 4, Albedo: make([]byte, 64), Aux: make([]byte, 64)}
for i := 0; i < 16; i++ {
	art.Albedo[i*4+1] = 200 // green
	art.Aux[i*4], art.Aux[i*4+2], art.Aux[i*4+3] = 143, 128, 128 // depth byte, normal 0
}
o.SetLayers([]lit2d.Layer{{Pix: art, Parallax: [2]float64{1, 1}}})

f := lit2d.NewFrame(0, 0, 0)
f.Reset(lit2d.Camera{X: 10.25, Zoom: 1}, 0)
world := f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Parallax: [2]float64{1, 1}})
f.SkyClass = world
f.Layer(lit2d.LayerState{ID: 0, Class: world})

if _, err := o.Submit(f); err != nil {
	return err
}
t := o.Targets() // t.Albedo, t.Aux, t.Mat, t.Depth, t.Final; (Width+2) x (Height+2) pixels
```

## What it covers

| Stage | Rule source |
|---|---|
| Sky, layers (with scroll classes, class offsets and origins), sprites (flips, quarter turns, tint, emission, materials) | `ref/doc.go` |
| Unlit path (mode D): albedo, then the palette's integer snap with each pixel's class anchor | `ref/doc.go`, `render/palette` `GPUSnap` |
| Integer sky tables the GPU sky pass reads | `ref.SkyTables` |

It does not cover lighting, the wide G-buffer, effects or present.

## Goldens

Test scenes are built in Go from primitives. Their targets are stored as PNG
files and a `sha256.txt` of the raw bytes under `render/lit2d/ref/testdata/`.
After an intended change, regenerate and review the images:

    GOSX_UPDATE_LIT2D_FIXTURES=1 go test ./render/lit2d/ref/ -run TestGolden

The tests run on every platform with the same bytes. Check a Mac with
`tailnet-run <checkout> env GOWORK=off go test -count=1 ./render/lit2d/...`.
