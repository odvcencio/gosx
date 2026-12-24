//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
)

// instanceScene is a front view of about 43 pixels per world unit around the
// canvas centre, with a small cube in the corner that always shows.
func instanceScene(nodes ...scene.Node) scene.Props {
	nodes = append(nodes,
		scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.3}, Material: scene.FlatMaterial{Color: "#808080"}, Position: scene.Vector3{X: -3.4, Y: -2.5}},
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{Z: -1}},
	)
	return scene.Props{
		Background:  "#000000",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 50},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.4},
		Graph:       scene.NewGraph(nodes...),
	}
}

// brightPixels counts the bright pixels of a world rectangle in the z=0 plane.
func brightPixels(img image.Image, x0, y0, x1, y1 float64) (n, area int) {
	perUnit := float64(settingHeight) / 2 / (6 * math.Tan(25*math.Pi/180))
	px := func(x float64) int { return int(float64(settingWidth)/2 + x*perUnit) }
	py := func(y float64) int { return int(float64(settingHeight)/2 - y*perUnit) }
	for y := py(y1); y < py(y0); y++ {
		for x := px(x0); x < px(x1); x++ {
			p := pixel8(img, x, y)
			area++
			if p[0] > 60 || p[1] > 60 || p[2] > 60 {
				n++
			}
		}
	}
	return n, area
}

// brightShare wants the share of bright pixels of a world rectangle, without and with
// the setting, inside [min, max].
type brightShare struct {
	name                   string
	x0, y0, x1, y1         float64
	withoutMin, withoutMax float64
	withMin, withMax       float64
}

func brightShares(list ...brightShare) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		for _, r := range list {
			for i, img := range []image.Image{without, with} {
				n, area := brightPixels(img, r.x0, r.y0, r.x1, r.y1)
				share, min, max := float64(n)/float64(area), r.withoutMin, r.withoutMax
				if i == 1 {
					min, max = r.withMin, r.withMax
				}
				if share < min || share > max {
					return fmt.Errorf("%s: %.0f%% of the region is bright %s the setting, want %.0f to %.0f%%",
						r.name, share*100, []string{"without", "with"}[i], min*100, max*100)
				}
			}
		}
		return nil
	}
}

// strongestChannel wants the pixel at world (x, y) to have channel as its strongest.
func strongestChannel(img image.Image, x, y float64, channel int) error {
	perUnit := float64(settingHeight) / 2 / (6 * math.Tan(25*math.Pi/180))
	p := pixel8(img, int(float64(settingWidth)/2+x*perUnit), int(float64(settingHeight)/2-y*perUnit))
	for c := 0; c < 3; c++ {
		if c != channel && int(p[channel]) < int(p[c])+40 {
			return fmt.Errorf("pixel at (%v, %v) is %v, want channel %d strongest", x, y, p, channel)
		}
	}
	return nil
}

const instanceTintSelena = `material InstanceTint {
    instance shift : vec3
    instance tone : vec3

    varying vTone : vec3

    vertex(geo) -> vec4 {
        vTone = tone
        return mvp * vec4f(geo.position + shift, 1.0)
    }

    surface(geo) -> color {
        return rgb(geo.vTone.r, geo.vTone.g, geo.vTone.b)
    }
}`

// authoredCullKernel is the built-in kernel handed over as an authored one.
func authoredCullKernel(t *testing.T) string {
	t.Helper()
	source, err := os.ReadFile(filepath.Join(e2eRepoRoot(t), "client", "runtime", "scene3d", "instanced-cull-kernel.ts"))
	if err != nil {
		t.Fatal(err)
	}
	_, rest, _ := strings.Cut(string(source), "const SCENE_INSTANCED_CULL_BUILTIN_WGSL = `")
	kernel, _, ok := strings.Cut(rest, "`")
	if !ok {
		t.Fatal("no built-in cull kernel")
	}
	return kernel
}

// TestScene3DInstanceSettings draws settings of instanced meshes, lines and
// shapes that once changed nothing or drew the wrong picture.
func TestScene3DInstanceSettings(t *testing.T) {
	white := scene.FlatMaterial{Color: "#ffffff"}
	flatPlane := []scene.Euler{{X: math.Pi / 2}}
	at := func(x, y float64) []scene.Vector3 { return []scene.Vector3{{X: x, Y: y}} }
	one := func(g scene.Geometry, m scene.Material, x, y float64) scene.InstancedMesh {
		return scene.InstancedMesh{ID: "batch", Geometry: g, Material: m, Positions: at(x, y)}
	}

	// S156: a cylinder without a top radius is a cone, as a mesh and on instances.
	cylinders := func(top float64) scene.Props {
		g := scene.CylinderGeometry{RadiusTop: top, RadiusBottom: 1, Height: 3, Segments: 32}
		return instanceScene(scene.Mesh{ID: "mesh", Geometry: g, Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 1}, Position: scene.Vector3{X: -1.7}}, one(g, white, 1.7, 0))
	}
	knot := func(g scene.Geometry) scene.Props {
		return instanceScene(scene.Mesh{ID: "knot", Geometry: g, Material: white})
	}
	batch := func(g scene.Geometry) scene.Props { return instanceScene(one(g, white, 0, 0)) }
	plane := func(height float64) scene.Props {
		b := one(scene.PlaneGeometry{Width: 2, Height: height}, scene.FlatMaterial{Color: "#ffffff"}, 0, 0)
		b.Rotations = flatPlane
		return instanceScene(b)
	}
	// S159: a square with one diagonal, as instanced lines.
	square := scene.LinesGeometry{
		Points:   []scene.Vector3{{X: -1.5, Y: -1.5}, {X: 1.5, Y: -1.5}, {X: 1.5, Y: 1.5}, {X: -1.5, Y: 1.5}},
		Segments: [][2]int{{0, 1}, {1, 2}, {2, 3}, {3, 0}, {0, 2}},
		Width:    8,
	}
	// S167: one long line, solid or dashed.
	long := []scene.Vector3{{X: -3}, {X: 3}}
	stroke := func(m scene.Material) scene.Props {
		return instanceScene(scene.Mesh{ID: "line", Geometry: scene.LinesGeometry{Points: long, Segments: [][2]int{{0, 1}}}, Material: m})
	}
	// S168/S299: more segments than a 16-bit index list holds.
	many := scene.LinesGeometry{}
	for i := 0; i <= 17000; i++ {
		many.Points = append(many.Points, scene.Vector3{X: -3 + 6*float64(i)/17000})
		if i > 0 {
			many.Segments = append(many.Segments, [2]int{i - 1, i})
		}
	}
	manyLines := func(width float64) scene.Props {
		g := many
		g.Width = width
		return instanceScene(scene.Mesh{ID: "many", Geometry: g, Material: scene.LineBasicMaterial{MaterialStyle: scene.MaterialStyle{Color: "#ffffff"}}})
	}
	// S163/S235: wireframe on a batch and on a custom-geometry mesh.
	triangle := scene.BufferGeometry{Positions: []float64{-1.2, -1.2, 0, 1.2, -1.2, 0, 0, 1.2, 0}, Normals: []float64{0, 0, 1, 0, 0, 1, 0, 0, 1}}
	wire := func(on *bool) scene.Props {
		m := scene.StandardMaterial{Color: "#ffffff", Roughness: 1, Wireframe: on}
		return instanceScene(scene.Mesh{ID: "tri", Geometry: triangle, Material: m, Position: scene.Vector3{X: -1.7}},
			one(scene.BoxGeometry{Width: 2, Height: 2, Depth: 0.1}, m, 1.7, 0))
	}
	// S234: a plane turned away from the camera, on a mesh, a batch and a
	// see-through mesh. Only double-sided surfaces may show.
	away := func(double *bool) scene.Props {
		g := scene.PlaneGeometry{Width: 1.5, Height: 1.5}
		m := scene.StandardMaterial{Color: "#ffffff", Roughness: 1, DoubleSided: double}
		glass := m
		glass.Opacity, glass.BlendMode = scene.Float(0.8), scene.BlendAlpha
		turned := scene.Euler{X: -math.Pi / 2}
		b := one(g, m, 0, 0)
		b.Rotations = []scene.Euler{turned}
		return instanceScene(b,
			scene.Mesh{ID: "mesh", Geometry: g, Material: m, Position: scene.Vector3{X: -2.2}, Rotation: turned},
			scene.Mesh{ID: "glass", Geometry: g, Material: glass, Position: scene.Vector3{X: 2.2}, Rotation: turned})
	}
	// The same planes with the style presets.
	presetsAway := func(double *bool) scene.Props {
		style := scene.MaterialStyle{Color: "#ffffff", Emissive: scene.Float(1), DoubleSided: double}
		var nodes []scene.Node
		for i, m := range []scene.Material{scene.FlatMaterial(style), scene.MatteMaterial(style), scene.GhostMaterial(style), scene.GlassMaterial(style), scene.GlowMaterial(style)} {
			nodes = append(nodes, scene.Mesh{ID: fmt.Sprintf("preset-%d", i), Geometry: scene.PlaneGeometry{Width: 0.8, Height: 0.8}, Material: m,
				Position: scene.Vector3{X: float64(i-2) * 1.1}, Rotation: scene.Euler{X: -math.Pi / 2}})
		}
		return instanceScene(nodes...)
	}
	// S237/S162/S241: an authored shader moves and colours instances from
	// per-instance attributes.
	selena, _, err := scene.CompileSelenaMaterial([]byte(instanceTintSelena), scene.SelenaMaterialOptions{})
	if err != nil {
		t.Fatal(err)
	}
	boxes := func(m scene.Material) scene.Props {
		return instanceScene(scene.InstancedMesh{ID: "batch", Geometry: scene.CubeGeometry{Size: 0.9}, Material: m,
			Positions: []scene.Vector3{{X: -2}, {}, {X: 2}},
			Attributes: map[string][]float64{
				"shift": {0, 1.2, 0, 0, 1.2, 0, 0, 1.2, 0},
				"tone":  {1, 0, 0, 0, 1, 0, 0, 0, 1},
			}})
	}
	tinted := func(_, with image.Image) error {
		for i, x := range []float64{-2, 0, 2} {
			if err := strongestChannel(with, x, 1.2, i); err != nil {
				return err
			}
		}
		if n, _ := brightPixels(with, -2.5, -0.3, 2.5, 0.3); n > 20 {
			return fmt.Errorf("%d bright pixels remain where the instances started", n)
		}
		return nil
	}
	// The same with WebGL2 GLSL hooks, which also read a geometry stream (X73).
	lifted := scene.BufferGeometry{
		Positions:  []float64{-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0},
		Normals:    []float64{0, 0, 1, 0, 0, 1, 0, 0, 1},
		Attributes: map[string]scene.BufferAttribute{"lift": {ItemSize: 1, Data: []float64{1.2, 1.2, 1.2}}},
		Immutable:  true, Revision: 1,
	}
	hooks := scene.CustomMaterial{
		VertexGLSL: "in vec3 shift;\nin float lift;\nvoid gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) { position += shift; position.y += lift; }",
	}
	hooked := func(m scene.Material) scene.Props {
		return instanceScene(scene.InstancedMesh{ID: "batch", Geometry: lifted, Material: m, Positions: []scene.Vector3{{Y: -1}},
			Attributes: map[string][]float64{"shift": {2, 0, 0}}})
	}
	// S171: a custom shader on a plain mesh reads the wind.
	windy := func(wind *scene.Wind) scene.Props {
		p := instanceScene(scene.Mesh{ID: "flag", Geometry: scene.CubeGeometry{Size: 1}, Material: scene.CustomMaterial{
			StandardMaterial: scene.StandardMaterial{Color: "#ffffff", Roughness: 1, Wireframe: scene.Bool(false)},
			VertexGLSL:       "uniform vec4 u_wind[3];\nvoid gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv) { position.x += u_wind[0].x * u_wind[0].z * 0.25; }",
		}})
		p.Environment.Wind = wind
		return p
	}
	// S244: colours of a batch that an authored cull kernel compacts.
	culledColours := func(colors []string) scene.Props {
		return instanceScene(scene.InstancedMesh{ID: "batch", Geometry: scene.CubeGeometry{Size: 1}, Material: scene.FlatMaterial{Color: "#ffffff"},
			Positions: []scene.Vector3{{X: -2}, {}, {X: 2}}, Colors: colors, CullKernelWGSL: authoredCullKernel(t), CullKernelEntry: "main"})
	}
	// S245: the centre of a large sphere is off screen by more than 2 units; its
	// edge is not.
	edge := func(kernel string) scene.Props {
		b := one(scene.SphereGeometry{Radius: 3, Segments: 32}, white, 6.2, 0)
		b.CullKernelWGSL = kernel
		return instanceScene(b)
	}
	// X78: the back of a double-sided GPU-driven batch is lit from its own side.
	// The WGSL twin: a hook with a uniform moves and colours a batch, drawn
	// directly and by the GPU-driven path.
	wgslHooked := func(m scene.Material, driven *scene.GPUDriven) scene.Props {
		p := instanceScene(scene.InstancedMesh{ID: "batch", Geometry: scene.CubeGeometry{Size: 0.9}, Material: m, Positions: []scene.Vector3{{X: -2}, {}, {X: 2}}})
		p.GPUDriven = driven
		return p
	}
	wgslHooks := scene.CustomMaterial{
		StandardMaterial: scene.StandardMaterial{Color: "#ffffff", Roughness: 1, Wireframe: scene.Bool(false)},
		VertexWGSL:       "position.y += lift;", FragmentWGSL: "color = vec3f(1.0, 0.0, 0.0);", Uniforms: map[string]any{"lift": 1.2},
	}
	lifts := func(_, with image.Image) error {
		for _, x := range []float64{-2, 0, 2} {
			if err := strongestChannel(with, x, 1.2, 0); err != nil {
				return err
			}
		}
		if n, _ := brightPixels(with, -2.5, -0.3, 2.5, 0.3); n > 20 {
			return fmt.Errorf("%d bright pixels remain where the instances started", n)
		}
		return nil
	}
	// Shapes that a mirror maps onto themselves must look the same mirrored:
	// lit, single-sided, and as shadow casters.
	mirrored := func(sx float64) scene.Props {
		m := scene.StandardMaterial{Color: "#d0d0d0", Roughness: 0.8}
		group := func(id string, g scene.Geometry, x, y float64, turn scene.Euler) scene.InstancedMesh {
			return scene.InstancedMesh{ID: id, Geometry: g, Material: scene.StandardMaterial{Color: "#d08040", Roughness: 0.8}, CastShadow: true, ReceiveShadow: true,
				Positions: []scene.Vector3{{X: x, Y: y}, {X: x, Y: y - 1.6}}, Rotations: []scene.Euler{turn, turn}, Scales: []scene.Vector3{{X: 1, Y: 1, Z: 1}, {X: sx, Y: 1, Z: 1}}}
		}
		p := instanceScene(
			group("boxes", scene.CubeGeometry{Size: 0.9}, -2, 1, scene.Euler{X: 0.4, Y: 0.6}),
			group("balls", scene.SphereGeometry{Radius: 0.5, Segments: 32}, 0, 1, scene.Euler{}),
			group("sheets", scene.PlaneGeometry{Width: 1, Height: 1}, 2, 1, scene.Euler{X: math.Pi / 2, Z: 0.3}),
			scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 9, Height: 7, Depth: 0.2}, Position: scene.Vector3{Z: -1.2}, Material: m, ReceiveShadow: true},
			scene.DirectionalLight{ID: "lamp", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 0.6, Y: -0.3, Z: -1}, CastShadow: true, ShadowSize: 1024},
		)
		p.Environment.AmbientIntensity = 0.1
		return p
	}
	// A colour may be written in any CSS form.
	painted := func(colors ...string) scene.Props {
		return instanceScene(scene.InstancedMesh{ID: "batch", Geometry: scene.CubeGeometry{Size: 1}, Material: white, Positions: []scene.Vector3{{X: -2}, {}, {X: 2}}, Colors: colors})
	}
	// Decals draw with the other side culled, and must leave the renderer as it was.
	beside := func(effects ...scene.PostEffect) scene.Props {
		p := instanceScene(
			scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 2, Height: 2, Depth: 0.2}, Position: scene.Vector3{X: -1.7}, Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 1}},
			scene.Mesh{ID: "sheet", Geometry: scene.PlaneGeometry{Width: 1.5, Height: 1.5}, Position: scene.Vector3{X: 1.7}, Rotation: scene.Euler{X: math.Pi / 2},
				Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 1, Opacity: scene.Float(0.9), BlendMode: scene.BlendAlpha}})
		p.PostFX = scene.PostFX{Effects: effects}
		return p
	}
	wallDecal := scene.Decals{Materials: []scene.DecalMaterial{{Name: "m"}},
		Items: []scene.ProjectedDecal{{Material: "m", Position: scene.Vector3{X: -1.7, Z: 0.1}, Normal: scene.Vector3{Z: 1}, Size: scene.Vector3{X: 0.6, Y: 0.6, Z: 0.6}}}}
	drivenBack := func(double *bool) scene.Props {
		b := one(scene.PlaneGeometry{Width: 2, Height: 2}, scene.StandardMaterial{Color: "#ffffff", Roughness: 1, DoubleSided: double}, 0, 0)
		b.Rotations = []scene.Euler{{X: -math.Pi / 2}}
		p := instanceScene(b)
		p.GPUDriven = &scene.GPUDriven{}
		p.Environment.AmbientIntensity = 0.05
		return p
	}

	webgl, webgpu := []string{"webgl"}, []string{"webgpu"}
	runSettingCases(t, []settingCase{
		{name: "cone", without: cylinders(1), with: cylinders(0), check: brightShares(
			brightShare{"mesh shoulder", -2.6, 0.9, -2.2, 1.3, 0.8, 1, 0, 0.1},
			brightShare{"batch shoulder", 2.2, 0.9, 2.6, 1.3, 0.8, 1, 0, 0.1},
			brightShare{"batch base", 1.2, -1.3, 2.2, -0.9, 0.8, 1, 0.8, 1})},
		{name: "knot-segments", without: knot(scene.TorusKnotGeometry{Radius: 1.2, Tube: 0.2, TubularSegments: 16, RadialSegments: 8}),
			with: knot(scene.TorusKnotGeometry{Radius: 1.2, Tube: 0.2}), check: changesPixels(600, 60)},
		{name: "instanced-knot", without: batch(scene.BoxGeometry{Width: 2.4, Height: 2.4, Depth: 1}),
			with: batch(scene.TorusKnotGeometry{Radius: 1.2, Tube: 0.2}), check: brightShares(
				brightShare{"centre", -0.2, -0.2, 0.2, 0.2, 0.9, 1, 0, 0.2})},
		{name: "instanced-plane-height", without: plane(0.5), with: plane(3), check: brightShares(
			brightShare{"above the middle", -0.5, 0.8, 0.5, 1.2, 0, 0.05, 0.9, 1})},
		{name: "instanced-lines", without: batch(scene.BoxGeometry{Width: 3, Height: 3, Depth: 0.1}), with: batch(square), check: brightShares(
			brightShare{"inside the square", -1.1, 0.4, -0.5, 1.0, 0.9, 1, 0, 0.05},
			brightShare{"left edge", -1.58, -0.5, -1.42, 0.5, 0, 1, 0.5, 1},
			brightShare{"diagonal", -0.15, -0.15, 0.15, 0.15, 0.9, 1, 0.2, 0.9})},
		{name: "dashed", without: stroke(scene.LineBasicMaterial{MaterialStyle: scene.MaterialStyle{Color: "#ffffff"}, Width: 6}),
			with: stroke(scene.LineDashedMaterial{MaterialStyle: scene.MaterialStyle{Color: "#ffffff"}, Width: 6, DashSize: 18, GapSize: 14}), check: brightShares(
				brightShare{"the line", -2.8, -0.04, 2.8, 0.04, 0.95, 1, 0.35, 0.75})},
		{name: "wide-line-opacity", without: stroke(scene.LineBasicMaterial{MaterialStyle: scene.MaterialStyle{Color: "#ffffff"}, Width: 6}),
			with: stroke(scene.LineBasicMaterial{MaterialStyle: scene.MaterialStyle{Color: "#ffffff", Opacity: scene.Float(0.25)}, Width: 6}), check: func(without, with image.Image) error {
				full, faint := int(pixel8(without, settingWidth/2, settingHeight/2)[1]), int(pixel8(with, settingWidth/2, settingHeight/2)[1])
				if full < 80 || max(full-4*faint, 4*faint-full) > 16 {
					return fmt.Errorf("the middle of the line is %d at full opacity and %d at a quarter", full, faint)
				}
				return nil
			}},
		{name: "many-wide-lines", without: manyLines(1), with: manyLines(10), check: brightShares(
			brightShare{"off the centre line", -2.5, 0.05, 2.5, 0.08, 0, 0.1, 0.9, 1})},
		{name: "wireframe", without: wire(nil), with: wire(scene.Bool(true)), check: brightShares(
			brightShare{"triangle face", -2.0, -0.8, -1.4, -0.3, 0.9, 1, 0, 0.1},
			brightShare{"box face", 1.0, 0.2, 1.4, 0.7, 0.9, 1, 0, 0.1},
			brightShare{"box edge", 0.65, -0.5, 0.75, 0.5, 0, 1, 0.02, 1})},
		{name: "one-sided", without: away(scene.Bool(true)), with: away(nil), check: brightShares(
			brightShare{"mesh", -2.5, -0.3, -1.9, 0.3, 0.9, 1, 0, 0.02},
			brightShare{"batch", -0.3, -0.3, 0.3, 0.3, 0.9, 1, 0, 0.02},
			brightShare{"see-through mesh", 1.9, -0.3, 2.5, 0.3, 0.9, 1, 0, 0.02})},
		{name: "one-sided-presets", without: presetsAway(scene.Bool(true)), with: presetsAway(nil), check: brightShares(
			brightShare{"flat", -2.5, -0.3, -1.9, 0.3, 0.9, 1, 0, 0.02},
			brightShare{"matte", -1.4, -0.3, -0.8, 0.3, 0.9, 1, 0, 0.02},
			brightShare{"ghost", -0.3, -0.3, 0.3, 0.3, 0.9, 1, 0, 0.02},
			brightShare{"glass", 0.8, -0.3, 1.4, 0.3, 0.9, 1, 0, 0.02},
			brightShare{"glow", 1.9, -0.3, 2.5, 0.3, 0.9, 1, 0, 0.02})},
		{name: "instanced-selena", without: boxes(white), with: boxes(selena), check: tinted},
		{name: "instanced-hooks", backends: webgl, without: hooked(scene.FlatMaterial{Color: "#808080"}), with: hooked(hooks), check: brightShares(
			brightShare{"moved", 1.9, 0.15, 2.1, 0.35, 0, 0.05, 0.9, 1},
			brightShare{"left behind", -0.1, -1.1, 0.1, -0.9, 0.9, 1, 0, 0.05})},
		{name: "instanced-wgsl-hooks", backends: webgpu, without: wgslHooked(white, nil), with: wgslHooked(wgslHooks, nil), check: lifts},
		{name: "driven-wgsl-hooks", backends: webgpu, without: wgslHooked(white, &scene.GPUDriven{}), with: wgslHooked(wgslHooks, &scene.GPUDriven{}), check: lifts},
		{name: "mirrored", without: mirrored(1), with: mirrored(-1), check: samePicture},
		{name: "css-colours", without: painted("#ffffff"), with: painted("red", "hsl(120 100% 40%)", "BLUE"), check: func(_, with image.Image) error {
			for i, x := range []float64{-2, 0, 2} {
				if err := strongestChannel(with, x, 0, i); err != nil {
					return err
				}
			}
			return nil
		}},
		{name: "beside-a-decal", without: beside(), with: beside(wallDecal), check: brightShares(
			brightShare{"the sheet facing the camera", 1.2, -0.5, 2.2, 0.5, 0.95, 1, 0.95, 1},
			brightShare{"the wall beside the decal", -2.5, 0.6, -0.9, 0.8, 0.95, 1, 0.95, 1})},
		{name: "wind", backends: webgl, without: windy(nil), with: windy(&scene.Wind{Direction: 90, Speed: 8}), check: brightShares(
			brightShare{"downwind", 1.6, -0.3, 2.4, 0.3, 0, 0.05, 0.9, 1})},
		{name: "culled-colours", backends: webgpu, without: culledColours(nil), with: culledColours([]string{"#ff0000", "#00ff00", "#0000ff"}),
			check: func(_, with image.Image) error {
				for i, x := range []float64{-2, 0, 2} {
					if err := strongestChannel(with, x, 0, i); err != nil {
						return err
					}
				}
				return nil
			}},
		{name: "cull-radius", backends: webgl, without: edge(""), with: edge("cull"), check: brightShares(
			brightShare{"the visible edge", 3.3, -0.3, 3.6, 0.3, 0.9, 1, 0.9, 1})},
		{name: "driven-back-face", backends: webgpu, without: drivenBack(nil), with: drivenBack(scene.Bool(true)), check: brightShares(
			brightShare{"the back face", -0.5, -0.5, 0.5, 0.5, 0, 0.02, 0.9, 1})},
	})
}
