//go:build e2e

package e2e

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
)

// splatPoint is one Gaussian of a test cloud: where it is, its colour, its
// radius, and spherical harmonics by coefficient (red 0..14, green 15..29).
type splatPoint struct {
	at     scene.Vector3
	color  [3]float64
	radius float64
	rest   map[int]float64
}

// splatSource writes the points as a PLY file in a data URL.
func splatSource(points ...splatPoint) string {
	var ply strings.Builder
	fmt.Fprintf(&ply, "ply\nformat ascii 1.0\nelement vertex %d\n", len(points))
	names := []string{"x", "y", "z", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3", "opacity", "f_dc_0", "f_dc_1", "f_dc_2"}
	for i := range 45 {
		names = append(names, fmt.Sprintf("f_rest_%d", i))
	}
	for _, name := range names {
		fmt.Fprintf(&ply, "property float %s\n", name)
	}
	ply.WriteString("end_header\n")
	for _, p := range points {
		size := math.Log(p.radius)
		fmt.Fprint(&ply, p.at.X, p.at.Y, p.at.Z, size, size, size, 1, 0, 0, 0, 5)
		for _, channel := range p.color {
			fmt.Fprint(&ply, " ", (channel-0.5)/0.28209479177387814)
		}
		for i := range 45 {
			fmt.Fprint(&ply, " ", p.rest[i])
		}
		ply.WriteString("\n")
	}
	return "data:application/octet-stream;base64," + base64.StdEncoding.EncodeToString([]byte(ply.String()))
}

// A red, a green and a blue blob in a row.
var splatRow = splatSource(
	splatPoint{at: scene.Vector3{X: -1}, color: [3]float64{0.9, 0.1, 0.1}, radius: 0.18},
	splatPoint{color: [3]float64{0.1, 0.8, 0.1}, radius: 0.18},
	splatPoint{at: scene.Vector3{X: 1}, color: [3]float64{0.1, 0.2, 0.9}, radius: 0.18},
)

// splatStacks is a cloud large enough for the radix sort. Each spot of the row
// is a stack of blobs: the near half has the colour of the spot, and the far
// half the next colour. The file lists the near blobs first, so a cloud drawn
// out of order shows the wrong colours.
func splatStacks() string {
	const layers = 3000
	colors := [3][3]float64{{0.9, 0.1, 0.1}, {0.1, 0.8, 0.1}, {0.1, 0.2, 0.9}}
	points := make([]splatPoint, 0, 3*layers)
	for layer := range layers {
		z := 0.3 - 0.6*float64(layer)/layers
		for spot := range colors {
			c := colors[spot]
			if layer >= layers/2 {
				c = colors[(spot+1)%3]
			}
			points = append(points, splatPoint{at: scene.Vector3{X: float64(spot - 1), Z: z}, color: c, radius: 0.1})
		}
	}
	return splatSource(points...)
}

var splatBackground = color.RGBA{R: 16, G: 24, B: 32, A: 255}

func splatScene(splat scene.SplatIR, nodes ...scene.Node) scene.Props {
	if splat.ID == "" {
		splat.ID = "cloud"
	}
	if splat.Src == "" {
		splat.Src = splatRow
	}
	return scene.Props{
		Background: "#101820",
		Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 50},
		// A cube in a corner, so that a cloud that is not drawn still leaves a picture.
		Graph:  scene.NewGraph(append(nodes, scene.Mesh{ID: "corner", Geometry: scene.CubeGeometry{Size: 0.15}, Position: scene.Vector3{X: -2.1, Y: 1.5}, Material: scene.FlatMaterial{Color: "#ffffff"}})...),
		Splats: []scene.SplatIR{splat},
	}
}

// The screen places of the three blobs.
var (
	splatLeft   = image.Pt(96, 120)
	splatCentre = image.Pt(160, 120)
	splatRight  = image.Pt(224, 120)
)

func rgbAt(img image.Image, p image.Point) [3]int {
	r, g, b, _ := img.At(img.Bounds().Min.X+p.X, img.Bounds().Min.Y+p.Y).RGBA()
	return [3]int{int(r >> 8), int(g >> 8), int(b >> 8)}
}

// lit counts the pixels that are not background.
func lit(img image.Image) int {
	count := 0
	for y := range settingHeight {
		for x := range settingWidth {
			c := rgbAt(img, image.Pt(x, y))
			if abs(float64(c[0]-int(splatBackground.R)))+abs(float64(c[1]-int(splatBackground.G)))+abs(float64(c[2]-int(splatBackground.B))) > 30 {
				count++
			}
		}
	}
	return count
}

// splatShows wants each spot to be a blob of its own colour (0 red, 1 green,
// 2 blue), or background for -1.
func splatShows(left, centre, right int) func(_, with image.Image) error {
	return func(_, with image.Image) error {
		for i, spot := range []image.Point{splatLeft, splatCentre, splatRight} {
			c, want := rgbAt(with, spot), []int{left, centre, right}[i]
			if want < 0 {
				if c[0] > 40 || c[1] > 40 || c[2] > 55 {
					return fmt.Errorf("spot %d is %v, want background", i, c)
				}
			} else if c[want] < 100 || c[want] < c[(want+1)%3]+60 || c[want] < c[(want+2)%3]+60 {
				return fmt.Errorf("spot %d is %v, want channel %d to lead", i, c, want)
			}
		}
		return nil
	}
}

func posterURL() string {
	img := image.NewRGBA(image.Rect(0, 0, 4, 3))
	// Magenta on the left, cyan on the right.
	for y := range 3 {
		for x := range 4 {
			img.Set(x, y, color.RGBA{R: uint8(255 * (1 - x/2)), G: uint8(255 * (x / 2)), B: 255, A: 255})
		}
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		panic(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(data.Bytes())
}

func TestScene3DSplatSettings(t *testing.T) {
	plain := splatScene(scene.SplatIR{})
	// One blob whose harmonics add red (degree 1) and green (degree 2) when
	// seen from the camera.
	shiny := splatSource(splatPoint{color: [3]float64{0.3, 0.3, 0.3}, radius: 0.3, rest: map[int]float64{1: -1, 20: 0.7}})
	sh := splatScene(scene.SplatIR{Src: shiny})
	turned := func(splat scene.SplatIR) scene.Props {
		splat.ParentNode = "carrier"
		return splatScene(splat, scene.Group{ID: "carrier", Position: scene.Vector3{Y: 0.2}, Rotation: scene.Euler{Z: math.Pi / 2}, Spin: scene.Euler{Y: scene.Zero}})
	}
	// A group that never moves.
	placed := func(y float64, group scene.Group) scene.Props {
		group.ID, group.Position.Y = "carrier", y
		return splatScene(scene.SplatIR{ParentNode: "carrier"}, group)
	}
	carried := func(parent string) scene.Props {
		return splatScene(scene.SplatIR{ParentNode: parent}, scene.Mesh{ID: "carrier", Geometry: scene.CubeGeometry{Size: 0.1}, Position: scene.Vector3{Y: 0.8}, Material: scene.FlatMaterial{Color: "#ffffff"}})
	}
	at := func(spot image.Point, channel, low, high int) func(_, with image.Image) error {
		return func(_, with image.Image) error {
			if c := rgbAt(with, spot); c[channel] < low || c[channel] > high {
				return fmt.Errorf("pixel %v is %v, want channel %d in %d..%d", spot, c, channel, low, high)
			}
			return nil
		}
	}
	all := func(checks ...func(without, with image.Image) error) func(without, with image.Image) error {
		return func(without, with image.Image) error {
			for _, check := range checks {
				if err := check(without, with); err != nil {
					return err
				}
			}
			return nil
		}
	}
	area := func(factor float64) func(without, with image.Image) error {
		return func(without, with image.Image) error {
			// Three blobs cover well over this; a blank picture would pass any ratio.
			if lit(without) < 500 {
				return fmt.Errorf("the picture without the setting shows no blobs")
			}
			got := float64(lit(with)) / float64(lit(without))
			if (factor > 1 && got < factor) || (factor < 1 && got > factor) {
				return fmt.Errorf("the blobs cover %.2f times the pixels, want %.2f", got, factor)
			}
			return nil
		}
	}
	// sameSize wants the blob of a colour to keep its size: a splat that is
	// drawn twice spreads and brightens.
	sameSize := func(channel int) func(without, with image.Image) error {
		size := func(img image.Image) float64 {
			n := 0
			for y := range settingHeight {
				for x := range settingWidth {
					c := rgbAt(img, image.Pt(x, y))
					if c[channel] > 120 && c[channel] > c[(channel+1)%3]+40 && c[channel] > c[(channel+2)%3]+40 {
						n++
					}
				}
			}
			return float64(n)
		}
		return func(without, with image.Image) error {
			if before, after := size(without), size(with); before < 100 || math.Abs(after/before-1) > 0.05 {
				return fmt.Errorf("the blob of channel %d covers %v pixels, was %v", channel, after, before)
			}
			return nil
		}
	}
	missing := scene.SplatIR{Src: "/missing.ply"}
	poster := missing
	poster.FallbackPosterURL = posterURL()

	runSettingCases(t, []settingCase{
		// First, so that the browser has drawn a splat before a picture that
		// several cases share is taken: nothing else says when one has loaded.
		{name: "splat-draws", without: splatScene(missing), with: plain, check: splatShows(0, 1, 2)},
		{name: "splat-order-large", without: splatScene(missing), with: splatScene(scene.SplatIR{Src: splatStacks()}), check: splatShows(0, 1, 2)},
		{name: "splat-opacity", without: plain, with: splatScene(scene.SplatIR{Opacity: 0.3}), check: all(at(splatLeft, 0, 45, 120), at(splatRight, 2, 55, 120))},
		{name: "splat-opacity-zero", without: plain, with: splatScene(scene.SplatIR{Opacity: scene.Zero}), check: splatShows(-1, -1, -1)},
		{name: "splat-tint", without: plain, with: splatScene(scene.SplatIR{Tint: "#0000ff"}), check: all(at(splatLeft, 0, 0, 40), at(splatCentre, 1, 0, 40), at(splatRight, 2, 180, 255))},
		{name: "splat-tint-named", without: plain, with: splatScene(scene.SplatIR{Tint: "blue"}), check: all(at(splatLeft, 0, 0, 40), at(splatCentre, 1, 0, 40), at(splatRight, 2, 180, 255))},
		{name: "splat-point-scale", without: plain, with: splatScene(scene.SplatIR{PointScale: 1.8}), check: area(1.8)},
		{name: "splat-point-scale-small", without: plain, with: splatScene(scene.SplatIR{PointScale: 0.4}), check: area(0.5)},
		{name: "splat-clip-min", without: plain, with: splatScene(scene.SplatIR{ClipMin: &[3]float64{-0.5, -1, -1}}), check: all(splatShows(-1, 1, 2), sameSize(1), sameSize(2))},
		{name: "splat-clip-max", without: plain, with: splatScene(scene.SplatIR{ClipMax: &[3]float64{0.5, 1, 1}}), check: all(splatShows(0, 1, -1), sameSize(0), sameSize(1))},
		{name: "splat-sh-degree-1", without: sh, with: splatScene(scene.SplatIR{Src: shiny, SHDegree: 1}), check: all(at(splatCentre, 0, 150, 255), at(splatCentre, 1, 50, 100))},
		{name: "splat-sh-none", without: sh, with: splatScene(scene.SplatIR{Src: shiny, SHDegree: scene.SplatSHNone}), check: all(at(splatCentre, 0, 50, 100), at(splatCentre, 1, 50, 100))},
		{name: "splat-sh-all", without: splatScene(scene.SplatIR{Src: shiny, SHDegree: scene.SplatSHNone}), with: sh, check: all(at(splatCentre, 0, 150, 255), at(splatCentre, 1, 150, 255))},
		// A quarter turn stands the row up: red below, blue above.
		{name: "splat-parent-group", without: plain, with: turned(scene.SplatIR{}), check: all(at(image.Pt(160, 169), 0, 120, 255), at(image.Pt(160, 41), 2, 120, 255), splatShows(-1, 1, -1))},
		{name: "splat-parent-static-group", without: plain, with: placed(0.2, scene.Group{Rotation: scene.Euler{Z: math.Pi / 2}}), check: all(at(image.Pt(160, 169), 0, 120, 255), at(image.Pt(160, 41), 2, 120, 255), splatShows(-1, 1, -1))},
		{name: "splat-parent-mesh", without: carried(""), with: carried("carrier"), check: all(at(image.Pt(160, 68), 1, 120, 255), at(splatLeft, 0, 0, 40))},
		{name: "splat-poster-on-failure", without: splatScene(missing), with: splatScene(poster), check: all(at(splatLeft, 0, 200, 255), at(splatLeft, 1, 0, 60), at(splatRight, 1, 200, 255), at(splatRight, 0, 0, 60))},
		{name: "splat-poster-goes", without: plain, with: splatScene(scene.SplatIR{FallbackPosterURL: posterURL()}), check: splatShows(0, 1, 2)},
	})
}

// run evaluates script and returns the picture once check accepts it and it
// has come to rest.
func (s *settingStudio) run(t *testing.T, name, script string, check func(image.Image) error) image.Image {
	t.Helper()
	var state string
	s.browser.eval(t, script, &state)
	img, err := s.settled(t, false, check)
	s.keep(t, name, img)
	if err != nil {
		t.Errorf("%s: %v", name, err)
	}
	return img
}

// Commands change a mounted splat, and a poke deforms one as its material says.
func TestScene3DSplatLiveSettings(t *testing.T) {
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			studio.mount(t, splatScene(scene.SplatIR{}))
			picture, err := studio.settled(t, false, func(img image.Image) error { return splatShows(0, 1, 2)(nil, img) })
			if err != nil {
				t.Fatal(err)
			}
			var frames int
			studio.browser.eval(t, `(async () => {
				const drawn = () => document.getElementById("setting").__gosxScene3DHandle.getFrameStats().completeFrames;
				const wait = () => new Promise((r) => setTimeout(r, 1000));
				await wait(); // the last picture may have asked for a frame
				const before = drawn();
				await wait();
				return drawn() - before;
			})()`, &frames)
			if frames != 0 {
				t.Errorf("a still scene with splats draws %d frames in a second, want 0", frames)
			}
			current := scene.SplatIR{ID: "cloud", Src: splatRow}
			step := func(name string, commands []scene.Command, check func(without, with image.Image) error) {
				raw, err := json.Marshal(commands)
				if err != nil {
					t.Fatal(err)
				}
				picture = studio.run(t, "splat-live-"+name, fmt.Sprintf(`(async () => { await document.getElementById("setting").__gosxScene3DHandle.applyCommands(%s); return ""; })()`, raw),
					func(next image.Image) error { return check(picture, next) })
			}
			diff := func(next scene.SplatIR) []scene.Command {
				commands := scene.DiffScene(scene.SceneIR{Splats: []scene.SplatIR{current}}, scene.SceneIR{Splats: []scene.SplatIR{next}}, scene.DiffOptions{}).Commands
				current = next
				return commands
			}
			moved := current
			moved.Y = 0.8
			step("move", diff(moved), splatShows(-1, -1, -1))
			step("back", diff(scene.SplatIR{ID: "cloud", Src: splatRow}), splatShows(0, 1, 2))
			step("patch", []scene.Command{scene.PatchSplatCommand("cloud", scene.IRSplatNode{Src: splatRow, Tint: "#0000ff"})}, splatShows(-1, -1, 2))
			step("remove", []scene.Command{{Kind: scene.CommandRemoveObject, ObjectID: "cloud"}}, splatShows(-1, -1, -1))
			step("create", []scene.Command{scene.CreateSplatCommand(scene.SplatIR{ID: "new", Src: splatRow})}, splatShows(0, 1, 2))
			if errs := studio.browser.PageErrors(); len(errs) > 0 {
				t.Fatalf("page errors: %v", errs)
			}

			// Moving a static parent moves the splat.
			under := func(y float64) scene.Props {
				return splatScene(scene.SplatIR{ParentNode: "carrier"}, scene.Group{ID: "carrier", Position: scene.Vector3{Y: y}})
			}
			studio.mount(t, under(0))
			if picture, err = studio.settled(t, false, func(img image.Image) error { return splatShows(0, 1, 2)(nil, img) }); err != nil {
				t.Fatal(err)
			}
			step("static-group", scene.DiffScene(under(0).SceneIR(), under(0.8).SceneIR(), scene.DiffOptions{}).Commands, splatShows(-1, -1, -1))

			// A block of blobs standing on a floor, poked and left to come to rest.
			var block []splatPoint
			for i := range 27 {
				block = append(block, splatPoint{at: scene.Vector3{X: float64(i%3)*0.5 - 0.5, Y: float64(i/3%3)*0.5 - 0.5, Z: float64(i/9)*0.5 - 0.5}, color: [3]float64{0.9, 0.7, 0.2}, radius: 0.1})
			}
			source := splatSource(block...)
			blockOf := func(config scene.SplatDeformConfig) scene.SplatIR {
				config.Enabled, config.FloorY = true, -0.6
				return scene.SplatIR{ID: "cloud", Src: source, Deformable: &config}
			}
			atRest := func(config scene.SplatDeformConfig) image.Image {
				current = blockOf(config)
				studio.mount(t, splatScene(current))
				rest, err := studio.settled(t, false, func(image.Image) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				return rest
			}
			poke := func(name string, rest image.Image) image.Image {
				return studio.run(t, "splat-poked-"+name, `window.__gosx_scene3d_splat_api.poke("setting", "cloud"), ""`,
					func(img image.Image) error { return changesPixels(300, 8)(rest, img) })
			}
			poked := func(name string, config scene.SplatDeformConfig) image.Image {
				return poke(name, atRest(config))
			}
			base := scene.SplatDeformConfig{YoungsModulus: 12000, Density: 600, PoissonRatio: 0.3}
			soft := poked("base", base)
			for name, change := range map[string]func(*scene.SplatDeformConfig){
				"density": func(c *scene.SplatDeformConfig) { c.Density = 100 },
				"poisson": func(c *scene.SplatDeformConfig) { c.PoissonRatio = 0.49 },
				"stiff":   func(c *scene.SplatDeformConfig) { c.YoungsModulus = 4e5 },
			} {
				config := base
				change(&config)
				if n := differingPixels(soft, poked(name, config), 8); n < 300 {
					t.Errorf("%s changes %d pixels of the poked block, want at least 300", name, n)
				}
			}

			// New material on a mounted splat acts as if it had mounted with it,
			// and a splat that stops being deformable returns to its shape.
			stiff := base
			stiff.YoungsModulus = 4e5
			rest := atRest(stiff)
			unbent := func(_, with image.Image) error {
				if n := differingPixels(rest, with, 8); n > 50 {
					return fmt.Errorf("%d pixels differ from the block at rest", n)
				}
				return nil
			}
			picture = rest
			step("softer", diff(blockOf(base)), unbent)
			if n := differingPixels(soft, poke("softened", rest), 8); n > 300 {
				t.Errorf("a block softened while mounted and one mounted soft differ in %d pixels", n)
			}
			step("rigid", diff(scene.SplatIR{ID: "cloud", Src: source}), unbent)
		})
	}
}
