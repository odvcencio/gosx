//go:build e2e

package e2e

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"strings"
	"testing"

	"m31labs.dev/gosx/scene"
)

// shadowedAt wants each rectangle of dark to lose light with the setting and
// each rectangle of same to keep it.
func shadowedAt(dark []image.Rectangle, same ...image.Rectangle) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		for _, r := range dark {
			if a, b := meanLight(without, r), meanLight(with, r); a-b < 12 {
				return fmt.Errorf("%v: light %.0f without and %.0f with the setting, want a shadow at least 12 darker", r, a, b)
			}
		}
		for _, r := range same {
			if a, b := meanLight(without, r), meanLight(with, r); a-b > 8 || b-a > 8 {
				return fmt.Errorf("%v: light %.0f without and %.0f with the setting, want it unchanged", r, a, b)
			}
		}
		return nil
	}
}

// glows wants the air inside r to shine with the setting.
func glows(r image.Rectangle) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		if a, b := meanLight(without, r), meanLight(with, r); b-a < 60 {
			return fmt.Errorf("%v: light %.0f without and %.0f with the setting, want lit air", r, a, b)
		}
		return nil
	}
}

// gaps wants a shadow inside r that lets some light through: lighter than
// without the setting, and still darker than the lit wall at lit.
func gaps(r, lit image.Rectangle) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		solid, holed, wall := meanLight(without, r), meanLight(with, r), meanLight(with, lit)
		if holed-solid < 12 || wall-holed < 12 {
			return fmt.Errorf("%v: light %.0f without and %.0f with the setting on a wall of %.0f, want a shadow with gaps", r, solid, holed, wall)
		}
		return nil
	}
}

// stripedTexture is white with every other column of four fully clear.
func stripedTexture(t *testing.T) string {
	img := image.NewNRGBA(image.Rect(0, 0, 32, 32))
	for y := range 32 {
		for x := range 32 {
			img.SetNRGBA(x, y, color.NRGBA{R: 255, G: 255, B: 255, A: uint8(255 * (x / 4 % 2))})
		}
	}
	var out bytes.Buffer
	if err := png.Encode(&out, img); err != nil {
		t.Fatal(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(out.Bytes())
}

func meanLight(img image.Image, r image.Rectangle) float64 {
	sum := 0
	for y := r.Min.Y; y < r.Max.Y; y++ {
		for x := r.Min.X; x < r.Max.X; x++ {
			p := pixel8(img, x, y)
			sum += p[0] + p[1] + p[2]
		}
	}
	return float64(sum) / float64(3*r.Dx()*r.Dy())
}

// shadowWall is a wall that faces the camera, so that a shadow on it has a
// plain place in the picture: 43 pixels to one world unit around (160, 120).
func shadowWall(shadows scene.Shadows, nodes ...scene.Node) scene.Props {
	wall := scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 8, Height: 6, Depth: 0.1}, Position: scene.Vector3{Z: -0.05},
		Material: scene.StandardMaterial{Color: "#d0d0d0", Roughness: 1}, ReceiveShadow: true}
	return scene.Props{
		Background:  "#101820",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 30},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.15},
		Shadows:     shadows,
		Graph:       scene.NewGraph(append([]scene.Node{wall}, nodes...)...),
	}
}

func shadowBlock(x, y, z, size float64) scene.Mesh {
	return scene.Mesh{ID: "block", Geometry: scene.CubeGeometry{Size: size}, Position: scene.Vector3{X: x, Y: y, Z: z},
		Material: scene.StandardMaterial{Color: "#c06030", Roughness: 1}, CastShadow: true, ReceiveShadow: true}
}

func TestScene3DShadowSettings(t *testing.T) {
	lamp := func(cast bool) scene.PointLight {
		return scene.PointLight{ID: "lamp", Color: "#ffffff", Intensity: 8, Position: scene.Vector3{Z: 2.5}, Range: 12, CastShadow: cast, ShadowSize: 512}
	}
	point := func(shadows scene.Shadows, cast bool) scene.Props {
		return shadowWall(shadows, lamp(cast), shadowBlock(0.7, 0, 1, 0.5))
	}
	// The block is 1 unit off the wall, so each sun throws its shadow 1 unit
	// along its direction: right, left and down.
	suns := func(shadows scene.Shadows) scene.Props {
		sun := func(id string, x, y float64) scene.DirectionalLight {
			return scene.DirectionalLight{ID: id, Color: "#ffffff", Intensity: 1, Direction: scene.Vector3{X: x, Y: y, Z: -1}, CastShadow: true, ShadowSize: 1024}
		}
		return shadowWall(shadows, sun("east", 1, 0), sun("west", -1, 0), sun("south", 0, -1), shadowBlock(0, 0, 1, 0.6))
	}
	// Each of these materials moves its block 1.2 units to the right, so the
	// block and its shadow from a sun that shines to the right both move. The
	// shadow of the block where the mesh stands would hide behind the block.
	surface, _, err := scene.CompileSelenaSurfaceV2([]byte(shiftedSurfaceSource), scene.SelenaSurfaceV2Options{})
	if err != nil {
		t.Fatal(err)
	}
	full, _, err := scene.CompileSelenaMaterial([]byte(shiftedMeshSource), scene.SelenaMaterialOptions{})
	if err != nil {
		t.Fatal(err)
	}
	holes, _, err := scene.CompileSelenaSurfaceV2([]byte(holedSurfaceSource), scene.SelenaSurfaceV2Options{
		SelenaMaterialOptions: scene.SelenaMaterialOptions{Standard: scene.StandardMaterial{AlphaCutoff: scene.Cutoff(0.5)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	solid := false
	hook := scene.CustomMaterial{StandardMaterial: scene.StandardMaterial{Color: "#c06030", Roughness: 1, Wireframe: &solid}, VertexGLSL: "position.x += 1.2;"}
	shaped := func(material scene.Material, x float64, cast bool) scene.Props {
		block := shadowBlock(x, 0, 1, 0.6)
		block.Material, block.CastShadow = material, cast
		return shadowWall(scene.Shadows{}, scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 1, Z: -1}, CastShadow: true, ShadowSize: 1024}, block)
	}
	moved := func(name string, material scene.Material, backends ...string) settingCase {
		return settingCase{name: name, backends: backends, without: shaped(material, -1, false), with: shaped(material, -1, true),
			check: shadowedAt([]image.Rectangle{image.Rect(202, 112, 218, 128)}, image.Rect(30, 30, 80, 80), image.Rect(112, 112, 128, 128))}
	}
	// A ridge across a flat terrain, seen from above, with the sun low in the
	// west. Its shadow falls east of it.
	ridge, err := scene.HeightmapFromFunc(129, 129, func(u, _ float64) float64 {
		if u > 0.45 && u < 0.5 {
			return 1
		}
		return 0
	})
	if err != nil {
		t.Fatal(err)
	}
	land := func(cast bool) scene.Props {
		return scene.Props{
			Background: "#101820",
			// A zero Z would leave the default of 6.
			Camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 9, Z: 0.001}, Rotation: scene.Euler{X: -math.Pi / 2}, FOV: 50, Near: 0.1, Far: 30},
			Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.15,
				Terrain: &scene.Terrain{Heightmap: ridge, Width: 8, Depth: 8, HeightScale: 1.5, CastShadow: &cast}},
			Graph: scene.NewGraph(scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 1, Y: -1}, CastShadow: true, ShadowSize: 1024},
				shadowBlock(-2.5, 1, 2, 0.5)),
		}
	}
	below := image.Rect(152, 156, 168, 170)
	right := image.Rect(196, 112, 206, 128)
	// The south sun is the third caster: only the atlas and virtual shadow maps
	// reach it.
	virtual := func(config *scene.VSMConfig) scene.Props {
		p := suns(scene.Shadows{})
		p.Environment.VSM = config
		return p
	}
	coarse := &scene.VSMConfig{Enabled: true, PageSize: 32, VirtualResolution: 128}
	clipped := &scene.VSMConfig{Enabled: true, PageSize: 32, VirtualResolution: 128, ClipmapLevels: 4}
	// Fog with nothing but the lamp to light it. The plate shades the air under
	// it.
	fogged := func(fog *scene.VolumetricFogConfig) scene.Props {
		plate := shadowBlock(0, 0.8, 1.5, 1)
		plate.Geometry = scene.BoxGeometry{Width: 2.4, Height: 0.1, Depth: 1.6}
		p := shadowWall(scene.Shadows{}, plate)
		p.Environment.VolumetricFog = fog
		return p
	}
	air := func(cast bool) *scene.VolumetricFogConfig {
		return &scene.VolumetricFogConfig{Enabled: true, BaseDensity: 0.15, SunIntensity: 0.001, AmbientIntensity: 0.001,
			Lights: []scene.VolumetricLight{{Kind: scene.VolumetricLightPoint, Position: [3]float64{0, 2, 1.5},
				Color: [3]float64{1, 1, 1}, Intensity: 30, Range: 9, CastShadow: cast}}}
	}
	// Cut-out sheets face the camera, lit from the left, so each shadow falls
	// right of its sheet. A box would cast through two faces and hide the gaps.
	upright := scene.Euler{X: math.Pi / 2}
	cards := func(cutoff scene.AlphaCutoff) scene.Props {
		card := scene.InstancedMesh{ID: "card", Count: 1, Geometry: scene.PlaneGeometry{Width: 0.9, Height: 0.9}, CastShadow: true,
			Positions: []scene.Vector3{{X: -0.7, Z: 1}}, Rotations: []scene.Euler{upright},
			Material: scene.StandardMaterial{Color: "#c06030", Roughness: 1, Texture: stripedTexture(t), AlphaCutoff: cutoff}}
		if cutoff == (scene.AlphaCutoff{}) {
			// Shadow passes keep unlit faces, so the solid card is a thin box.
			card.Geometry, card.Rotations = scene.BoxGeometry{Width: 0.9, Height: 0.9, Depth: 0.02}, nil
		}
		return shadowWall(scene.Shadows{},
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 1, Z: -1}, CastShadow: true, ShadowSize: 1024},
			shadowBlock(-1.8, -1.4, 0.2, 0.3), card)
	}
	sheet := shaped(holes, 0.2, true)
	holed := shadowBlock(0.2, 0, 1, 0.6)
	holed.Geometry, holed.Rotation, holed.Material = scene.PlaneGeometry{Width: 0.6, Height: 0.6}, upright, holes
	sheet.Graph.Nodes[len(sheet.Graph.Nodes)-1] = holed
	// A spot lamp above the plate, the usual shaft of light.
	spotAir := func(cast bool) *scene.VolumetricFogConfig {
		fog := air(cast)
		fog.Lights[0].Kind, fog.Lights[0].Position = scene.VolumetricLightSpot, [3]float64{0, 2.5, 1.5}
		fog.Lights[0].Direction, fog.Lights[0].SpotAngle = [3]float64{0, -1, 0}, 0.9
		return fog
	}
	// A block that its material lifts 14 units toward the sun, past the depth
	// range fitted to the meshes where they stand. The camera sees only the
	// shadow.
	lifted, _, err := scene.CompileSelenaSurfaceV2([]byte(strings.Replace(shiftedSurfaceSource, "1.2, 0.0, 0.0", "0.0, 0.0, 14.0", 1)), scene.SelenaSurfaceV2Options{})
	if err != nil {
		t.Fatal(err)
	}
	liftedFull, _, err := scene.CompileSelenaMaterial([]byte(strings.Replace(shiftedMeshSource, "1.2, 0.0, 0.0", "0.0, 0.0, 14.0", 1)), scene.SelenaMaterialOptions{})
	if err != nil {
		t.Fatal(err)
	}
	raisedHook := hook
	raisedHook.VertexGLSL = "position.z += 14.0;"
	marker := shadowBlock(-1.8, -1.4, 0.2, 0.3)
	marker.ID = "marker"
	raised := func(name string, material scene.Material, backends ...string) settingCase {
		at := func(cast bool) scene.Props {
			block := shadowBlock(0, 0, 1, 0.8)
			block.Material, block.CastShadow = material, cast
			return shadowWall(scene.Shadows{}, scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 0.15, Z: -1}, CastShadow: true, ShadowSize: 1024},
				marker, block)
		}
		return settingCase{name: name, backends: backends, without: at(false), with: at(true),
			check: shadowedAt([]image.Rectangle{image.Rect(242, 112, 258, 128)}, image.Rect(60, 40, 120, 90))}
	}
	// An instanced cut-out sheet of a surface material: single sided, so the
	// shadow pass must not cull it.
	sheets := func(cast bool) scene.Props {
		card := scene.InstancedMesh{ID: "card", Count: 1, Geometry: scene.PlaneGeometry{Width: 0.9, Height: 0.9}, CastShadow: cast,
			Positions: []scene.Vector3{{X: -0.7, Z: 1}}, Rotations: []scene.Euler{upright}, Material: holes}
		return shadowWall(scene.Shadows{},
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 1, Z: -1}, CastShadow: true, ShadowSize: 1024},
			shadowBlock(-1.8, -1.4, 0.2, 0.3), card)
	}
	// A ridge three samples wide in a 1025 sample map: far thinner than a
	// coarse copy of the map would keep.
	thin, err := scene.HeightmapFromFunc(1025, 1025, func(u, _ float64) float64 {
		if column := int(math.Round(u * 1024)); column >= 513 && column <= 515 {
			return 1
		}
		return 0
	})
	if err != nil {
		t.Fatal(err)
	}
	thinLand := func(cast bool) scene.Props {
		p := land(cast)
		terrain := *p.Environment.Terrain
		terrain.Heightmap, terrain.PixelError = thin, 0.25
		p.Environment.Terrain = &terrain
		return p
	}
	// Fog light and area light keep their shadows together: both follow the
	// scene's own lights in one list. The block is right of the plate and throws
	// the shadow of the area light farther right.
	mixed := func(fog, area bool, power float64) scene.Props {
		p := fogged(air(fog))
		p.Environment.AreaLights = []scene.AreaLight{{Position: scene.Vector3{Y: -1.2, Z: 3}, Direction: scene.Vector3{Z: -1}, Width: 0.6, Height: 0.6, Intensity: power, CastShadow: area}}
		block := shadowBlock(1, -1.2, 1.5, 0.6)
		block.ID = "right"
		p.Graph.Nodes = append(p.Graph.Nodes, block)
		return p
	}
	// Fog too thin to see must leave the wall and the background as bright as
	// they are without it.
	clear := func(fog *scene.VolumetricFogConfig) scene.Props {
		p := shadowWall(scene.Shadows{}, scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 0.8, Direction: scene.Vector3{Z: -1}}, shadowBlock(1, 0, 0.5, 0.5))
		p.Background, p.Camera.Position.Z = "#7090b0", 9
		p.Environment.VolumetricFog = fog
		return p
	}
	// Nothing but instanced meshes, far from the origin: the shadow map must fit
	// them as it fits ordinary meshes in their place.
	remote := func(instanced bool) scene.Props {
		at := scene.Vector3{X: 300, Y: 40}
		box := func(id, color string, width, depth, z float64, cast bool) scene.Node {
			size, place := scene.BoxGeometry{Width: width, Height: width, Depth: depth}, scene.Vector3{X: at.X, Y: at.Y, Z: z}
			material := scene.StandardMaterial{Color: color, Roughness: 1}
			if instanced {
				return scene.InstancedMesh{ID: id, Geometry: size, Positions: []scene.Vector3{place}, Material: material, CastShadow: cast, ReceiveShadow: true}
			}
			return scene.Mesh{ID: id, Geometry: size, Position: place, Material: material, CastShadow: cast, ReceiveShadow: true}
		}
		p := shadowWall(scene.Shadows{}, scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 1, Z: -1}, CastShadow: true, ShadowSize: 1024},
			box("block", "#c06030", 0.6, 0.6, 1, true))
		p.Graph.Nodes[0] = box("wall", "#d0d0d0", 4, 0.1, -0.05, false)
		p.Camera.Position = scene.Vector3{X: at.X, Y: at.Y, Z: 6}
		return p
	}
	runSettingCases(t, []settingCase{
		{name: "instances-far-from-origin", without: remote(false), with: remote(true), check: looksLike(60)},
		{name: "thin-fog-keeps-brightness", without: clear(nil), with: clear(&scene.VolumetricFogConfig{Enabled: true, BaseDensity: 0.0001, SunIntensity: 0.001, AmbientIntensity: 0.001}),
			check: shadowedAt(nil, image.Rect(60, 80, 140, 160), image.Rect(4, 4, 30, 236), image.Rect(290, 4, 316, 236))},
		{name: "fog-shadow-beside-area-shadow", without: mixed(false, true, 5), with: mixed(true, true, 5),
			check: shadowedAt([]image.Rectangle{image.Rect(148, 120, 172, 150)}, image.Rect(10, 10, 40, 30))},
		{name: "area-shadow-beside-fog-shadow", without: mixed(true, false, 60), with: mixed(true, true, 60),
			check: shadowedAt([]image.Rectangle{image.Rect(246, 164, 258, 178)}, image.Rect(10, 10, 40, 30))},
		{name: "volumetric-spot-cast-shadow", without: fogged(spotAir(false)), with: fogged(spotAir(true)),
			check: shadowedAt([]image.Rectangle{image.Rect(148, 120, 172, 150)}, image.Rect(10, 10, 40, 30))},
		raised("raised-surface", lifted),
		raised("raised-selena-mesh", liftedFull),
		raised("raised-vertex-hook", raisedHook, "webgl"),
		{name: "instanced-surface-cutout", without: sheets(false), with: sheets(true),
			check: shadowedAt([]image.Rectangle{image.Rect(155, 101, 191, 139)}, image.Rect(60, 40, 120, 90))},
		{name: "terrain-thin-ridge", without: thinLand(false), with: thinLand(true),
			check: shadowedAt([]image.Rectangle{image.Rect(172, 60, 190, 180)}, image.Rect(50, 100, 90, 180), image.Rect(240, 60, 280, 180))},
		{name: "point-cast-shadow", without: point(scene.Shadows{}, false), with: point(scene.Shadows{}, true),
			check: shadowedAt([]image.Rectangle{image.Rect(230, 114, 244, 126)}, image.Rect(60, 40, 120, 90), image.Rect(60, 150, 120, 200))},
		{name: "point-cast-shadow-atlas", without: point(scene.Shadows{Atlas: true}, false), with: point(scene.Shadows{Atlas: true}, true),
			check: shadowedAt([]image.Rectangle{image.Rect(230, 114, 244, 126)}, image.Rect(60, 40, 120, 90), image.Rect(60, 150, 120, 200))},
		{name: "atlas-three-lights", without: suns(scene.Shadows{}), with: suns(scene.Shadows{Atlas: true}),
			check: shadowedAt([]image.Rectangle{below}, right, image.Rect(30, 30, 80, 80))},
		{name: "atlas-size", without: suns(scene.Shadows{Atlas: true}), with: suns(scene.Shadows{Atlas: true, AtlasSize: 256}),
			check: changesPixels(200, 3)},
		{name: "atlas-max-pixels", without: suns(scene.Shadows{Atlas: true}), with: suns(scene.Shadows{Atlas: true, AtlasMaxPixels: 3 * 128 * 128}),
			check: changesPixels(200, 3)},
		{name: "terrain-cast-shadow", without: land(false), with: land(true),
			check: shadowedAt([]image.Rectangle{image.Rect(172, 60, 190, 180)}, image.Rect(50, 100, 90, 180), image.Rect(240, 60, 280, 180))},
		moved("displaced-surface", surface),
		moved("displaced-selena-mesh", full),
		moved("custom-vertex-hook", hook, "webgl"),
		{name: "vsm", backends: []string{"webgpu"}, without: virtual(nil), with: virtual(&scene.VSMConfig{Enabled: true}),
			check: shadowedAt([]image.Rectangle{below}, image.Rect(30, 30, 80, 80))},
		{name: "vsm-virtual-resolution", backends: []string{"webgpu"}, without: virtual(&scene.VSMConfig{Enabled: true}), with: virtual(coarse),
			check: changesPixels(100, 3)},
		{name: "vsm-clipmap-levels", backends: []string{"webgpu"}, without: virtual(coarse), with: virtual(clipped),
			check: changesPixels(100, 3)},
		{name: "volumetric-fog", without: fogged(nil), with: fogged(air(false)),
			check: glows(image.Rect(140, 4, 180, 24))},
		{name: "volumetric-light-cast-shadow", without: fogged(air(false)), with: fogged(air(true)),
			check: shadowedAt([]image.Rectangle{image.Rect(148, 120, 172, 150)}, image.Rect(10, 10, 40, 30))},
		{name: "instanced-cutout-shadow", without: cards(scene.AlphaCutoff{}), with: cards(scene.Cutoff(0.5)), check: gaps(image.Rect(155, 101, 191, 139), image.Rect(60, 40, 120, 90))},
		// Stripes of the surface are cut out, so its shadow has gaps.
		{name: "surface-cutout", without: shaped(surface, -1, true), with: sheet, check: gaps(image.Rect(200, 110, 220, 130), image.Rect(60, 40, 120, 90))},
	})
}

// A change to one light's tiles moves the others in the atlas. Turning it back
// must give back the first picture.
func TestScene3DShadowAtlasRedrawsMovedTiles(t *testing.T) {
	sun := func(id string, x, y float64, size int) scene.DirectionalLight {
		return scene.DirectionalLight{ID: id, Color: "#ffffff", Intensity: 1, Direction: scene.Vector3{X: x, Y: y, Z: -1}, CastShadow: true, ShadowSize: size}
	}
	props := shadowWall(scene.Shadows{Atlas: true}, sun("east", 1, 0, 1024), sun("west", -1, 0, 512), sun("south", 0, -1, 512), sun("north", 0, 1, 512), shadowBlock(0, 0, 1, 0.6))
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			studio.mount(t, props)
			before, err := studio.settled(t, false, func(image.Image) error { return nil })
			if err != nil {
				t.Fatal(err)
			}
			toggle := func(cast bool) {
				studio.browser.eval(t, fmt.Sprintf(`(async () => {
					await document.getElementById("setting").__gosxScene3DHandle.applyCommands([{ kind: 4, objectId: "east", data: { castShadow: %t } }]);
					await new Promise((r) => setTimeout(r, 500));
				})()`, cast), nil)
			}
			toggle(false)
			off, err := studio.settled(t, false, func(off image.Image) error { return changesPixels(100, 8)(before, off) })
			studio.keep(t, "atlas-toggle-off", off)
			if err != nil {
				t.Fatal(err)
			}
			toggle(true)
			after, err := studio.settled(t, false, func(after image.Image) error {
				if n := differingPixels(before, after, 8); n > 20 {
					return fmt.Errorf("%d pixels differ from the first picture", n)
				}
				return nil
			})
			studio.keep(t, "atlas-toggle-before", before)
			studio.keep(t, "atlas-toggle-after", after)
			if err != nil {
				t.Error(err)
			}
		})
	}
}

// A lost and restored WebGL context must draw the same picture again.
func TestScene3DShadowSurvivesContextRestore(t *testing.T) {
	props := shadowWall(scene.Shadows{}, scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 1, Z: -1}, CastShadow: true}, shadowBlock(0, 0, 1, 0.6))
	studio := openSettingStudio(t, "webgl")
	studio.mount(t, props)
	before, err := studio.settled(t, false, func(image.Image) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	var lost bool
	studio.browser.eval(t, `(async () => {
		const canvas = document.querySelector("#setting canvas"), ext = canvas.getContext("webgl2").getExtension("WEBGL_lose_context");
		ext.loseContext();
		await new Promise((r) => setTimeout(r, 300));
		ext.restoreContext();
		await new Promise((r) => setTimeout(r, 1500));
		return !canvas.isConnected;
	})()`, &lost)
	after, err := studio.settled(t, false, func(after image.Image) error {
		if n := differingPixels(before, after, 8); n > 20 {
			return fmt.Errorf("%d pixels differ from the picture before the loss", n)
		}
		return nil
	})
	studio.keep(t, "context-before", before)
	studio.keep(t, "context-after", after)
	if err != nil {
		t.Error(err)
	}
}

const shiftedSurfaceSource = `material ShiftedSurface {
 param tint : color = rgb(0.75, 0.38, 0.19)
 vertex(geo) -> vec3 { return geo.position + vec3f(1.2, 0.0, 0.0) }
 surface(geo) -> Surface { return pbr(tint, 0.9, 0.0) }
}`

const shiftedMeshSource = `material ShiftedMesh {
 vertex(geo) -> vec4 { return mvp * vec4f(geo.position + vec3f(1.2, 0.0, 0.0), 1.0) }
 surface(geo) -> color { return rgb(0.75, 0.38, 0.19) }
}`

const holedSurfaceSource = `material HoledSurface {
 param tint : color = rgb(0.75, 0.38, 0.19)
 surface(geo) -> Surface { return withAlpha(pbr(tint, 0.9, 0.0), step(0.5, fract(geo.uv.x * 3.0))) }
}`
