//go:build e2e

package e2e

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// A striped texture a Selena material loads by URL, drawn on a ground seen at
// a grazing angle, keeps its far stripes sharp only with anisotropic
// filtering. WebGL sets 8x on the shared texture upload; WebGPU gave a Selena
// texture no anisotropy, so its far stripes blurred to grey. Run it on a real
// GPU, for example:
//
//	/home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run -- go test -tags e2e -timeout 20m -run TestSelenaTextureAnisotropy ./e2e/
//
// GOSX_SELENA_SURFACE_OUT=<dir> keeps the screenshots.

// The identity vertex() makes this a custom Selena shader, whose textures the
// WebGPU renderer binds itself; a surface()-only material takes the standard
// material's texture path, which already filtered anisotropically.
const stripeGroundSource = `material StripeGround {
    param albedo : texture2d
    varying vUv : vec2
    vertex(geo) -> vec4 {
        vUv = geo.uv
        return mvp * vec4f(geo.position, 1.0)
    }
    surface(geo) -> color {
        let c = sample(albedo, geo.vUv)
        return rgb(c.x, c.y, c.z)
    }
}`

// stripeContrast is the mean absolute second difference of brightness down the
// rows of a column band: a smooth fall-off reads 0, a stripe that survives
// reads high. A ground blurred to grey reads low.
func stripeContrast(img image.Image, x0, x1, y0, y1 int) float64 {
	b := img.Bounds()
	sum, n := 0.0, 0
	for x := x0; x < x1; x++ {
		for y := y0 + 1; y+1 < y1; y++ {
			a, m, c := pixel8(img, b.Min.X+x, b.Min.Y+y-1), pixel8(img, b.Min.X+x, b.Min.Y+y), pixel8(img, b.Min.X+x, b.Min.Y+y+1)
			sum += math.Abs(float64(m[1]) - float64(a[1]+c[1])/2)
			n++
		}
	}
	return sum / float64(n)
}

func TestSelenaTextureAnisotropy(t *testing.T) {
	stripes := image.NewRGBA(image.Rect(0, 0, 512, 1024))
	for y := 0; y < 1024; y++ {
		v := uint8(230)
		if y%2 == 0 {
			v = 25
		}
		for x := 0; x < 512; x++ {
			stripes.Set(x, y, color.RGBA{v, v, v, 255})
		}
	}
	var texture bytes.Buffer
	if err := png.Encode(&texture, stripes); err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{"/stripes.png": texture.Bytes()}
	ground, _, err := scene.CompileSelenaMaterial([]byte(stripeGroundSource), scene.SelenaMaterialOptions{Uniforms: map[string]any{
		"albedo": "/stripes.png",
	}})
	if err != nil {
		t.Fatal(err)
	}
	props := scene.Props{
		Width: 320, Height: 240, Background: "#000000",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 0.6, Z: 5}, Rotation: scene.Euler{X: -0.02}, FOV: 50, Near: 0.1, Far: 500},
		Environment: scene.Environment{ToneMapping: "linear"},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "ground", Geometry: scene.PlaneGeometry{Width: 40, Height: 400}, Position: scene.Vector3{Z: -195}, Material: ground},
			scene.AmbientLight{ID: "fill", Color: "#ffffff", Intensity: 1.2},
		),
	}
	lit := func(img image.Image) bool {
		b := img.Bounds()
		g := pixel8(img, b.Min.X+b.Dx()/2, b.Min.Y+b.Dy()-10)[1]
		return g > 10 && g < 250 // pure white is the placeholder before the texture arrives
	}
	contrast := map[string]float64{}
	for _, backend := range e2eSceneBackends() {
		img := renderScene3DStable(t, backend, props, files, lit)
		saveSurfaceShot(t, "stripes-"+backend, img)
		// The far ground: rows from the horizon down to where a stripe is a few
		// pixels tall, the middle columns.
		contrast[backend] = stripeContrast(img, 140, 180, 118, 150)
		t.Logf("%s far-stripe contrast (mean row-to-row change, 0 to 255): %.2f", backend, contrast[backend])
	}
	if contrast["webgl"] == 0 || contrast["webgpu"] == 0 {
		skipNoGPU(t, "needs both backends (a real GPU: GPU_CHROME_ENDPOINT)")
	}
	if contrast["webgl"] < 3 {
		t.Fatalf("the WebGL reference shows no stripes (%.2f): the scene is not what the test needs", contrast["webgl"])
	}
	if got, want := contrast["webgpu"], 0.97*contrast["webgl"]; got < want {
		t.Fatalf("WebGPU far stripes %.2f are blurred against WebGL %.2f (want at least %.2f): the Selena texture sampler is not anisotropic", got, contrast["webgl"], want)
	}
}
