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
	"testing"

	"m31labs.dev/gosx/assetpipe/hlod"
	"m31labs.dev/gosx/assetpipe/worldstream"
	"m31labs.dev/gosx/scene"
)

// looksLike wants the picture with the setting to match the reference picture,
// which shows the same thing built without it.
func looksLike(limit int) func(reference, with image.Image) error {
	return func(reference, with image.Image) error {
		if n := differingPixels(reference, with, 48); n > limit {
			return fmt.Errorf("%d pixels differ from the reference, want at most %d", n, limit)
		}
		return nil
	}
}

// shows wants each named area of the picture with the setting to hold at least
// 40 pixels of its colour, and each empty area to hold none that is not dark.
func shows(areas map[string]image.Rectangle, empty ...image.Rectangle) func(_, with image.Image) error {
	matches := map[string]func(r, g, b uint32) bool{
		"red":    func(r, g, b uint32) bool { return r > 180 && g < 90 && b < 90 },
		"grey":   func(r, g, b uint32) bool { return r > 60 && channelGap(r, g) < 14 && channelGap(g, b) < 14 },
		"yellow": func(r, g, b uint32) bool { return r > 180 && g > 180 && b < 90 },
		"blue":   func(r, g, b uint32) bool { return b > 180 && r < 90 && g < 90 },
	}
	count := func(img image.Image, area image.Rectangle, match func(r, g, b uint32) bool) (n int) {
		for y := area.Min.Y; y < area.Max.Y; y++ {
			for x := area.Min.X; x < area.Max.X; x++ {
				r, g, b, _ := img.At(x, y).RGBA()
				if match(r>>8, g>>8, b>>8) {
					n++
				}
			}
		}
		return n
	}
	return func(_, with image.Image) error {
		for name, area := range areas {
			if n := count(with, area, matches[name]); n < 40 {
				return fmt.Errorf("%s in %v: %d pixels, want 40", name, area, n)
			}
		}
		for _, area := range empty {
			if n := count(with, area, func(r, g, b uint32) bool { return r+g+b > 150 }); n > 0 {
				return fmt.Errorf("%v should be empty, has %d bright pixels", area, n)
			}
		}
		return nil
	}
}

func channelGap(a, b uint32) uint32 {
	if a > b {
		return a - b
	}
	return b - a
}

func dataURL(mime string, data []byte) string {
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data)
}

// cubeModel is a model asset of one unlit cube mesh.
func cubeModel(color string, size float32) string {
	var positions, normals, uvs []float32
	var indices []uint32
	for axis := range 3 {
		for _, sign := range []float32{-1, 1} {
			base := uint32(len(positions) / 3)
			for _, corner := range [][2]float32{{-1, -1}, {1, -1}, {1, 1}, {-1, 1}} {
				var p, n [3]float32
				p[axis], n[axis] = sign*size/2, sign
				p[(axis+1)%3], p[(axis+2)%3] = corner[0]*size/2*sign, corner[1]*size/2
				positions, normals = append(positions, p[:]...), append(normals, n[:]...)
				uvs = append(uvs, 0, 0)
			}
			indices = append(indices, base, base+1, base+2, base, base+2, base+3)
		}
	}
	raw, _ := json.Marshal(map[string]any{"format": "gosx-scene-model-v1", "objects": []any{map[string]any{
		"id": "cube", "kind": "gltf-mesh", "color": color, "materialKind": "flat", "wireframe": false,
		"vertices": map[string]any{"positions": positions, "normals": normals, "uvs": uvs, "indices": indices, "count": 24},
	}}})
	return dataURL("application/json", raw)
}

// solid is an unlit cube.
func solid(id, color string, size float64, at scene.Vector3) scene.Mesh {
	return scene.Mesh{ID: id, Geometry: scene.BoxGeometry{Width: size, Height: size, Depth: size},
		Material: scene.FlatMaterial{Color: color, Wireframe: scene.Bool(false)}, Position: at}
}

// streamManifest builds, with the asset pipeline, a world of three cells: a
// near one with a model, a farther one with an HLOD proxy and a far one with an
// impostor atlas, from left to right in the picture.
func streamManifest(t *testing.T, binary bool) string {
	t.Helper()
	proxy, err := hlod.MarshalProxyMeshBinary(hlod.ProxyMesh{
		Positions: []float32{-1.2, 0, 0, 0, -1.2, 0, 1.2, 0, 0, 0, 1.2, 0},
		Normals:   []float32{0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1},
		Indices:   []uint32{0, 1, 2, 0, 2, 3},
	})
	if err != nil {
		t.Fatal(err)
	}
	// A 4 x 4 atlas: in every tile the upper half of a disc is yellow and the
	// lower half blue, so a flipped or unclipped billboard shows.
	atlas := image.NewNRGBA(image.Rect(0, 0, 128, 128))
	for y := range 128 {
		for x := range 128 {
			dx, dy := float64(x%32)-15.5, float64(y%32)-15.5
			if math.Hypot(dx, dy) > 14 {
				continue
			}
			c := color.NRGBA{R: 255, G: 230, A: 255}
			if dy > 0 {
				c = color.NRGBA{B: 255, A: 255}
			}
			atlas.SetNRGBA(x, y, c)
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, atlas); err != nil {
		t.Fatal(err)
	}
	m, err := worldstream.BuildWorldStreamManifest([]worldstream.WorldObject{
		{ID: "near", AssetURI: cubeModel("#ff2020", 1.8), Position: [3]float64{-4, 0, -7}, Radius: 1},
		{ID: "middle", AssetURI: cubeModel("#ff2020", 1.8), Position: [3]float64{0.5, 0, -13}, Radius: 1},
		{ID: "far", AssetURI: cubeModel("#ff2020", 1.8), Position: [3]float64{7, 0, -22}, Radius: 2.2, ImpostorAtlasURI: dataURL("image/png", encoded.Bytes()) + "#grid=4&size=128"},
	}, worldstream.PartitionOptions{CellSize: 4})
	if err != nil {
		t.Fatal(err)
	}
	for i := range m.Cells {
		if m.Cells[i].Objects[0].ID == "middle" {
			m.Cells[i].HLODMeshURI = dataURL("application/octet-stream", proxy)
		}
	}
	if binary {
		raw, err := worldstream.MarshalManifestBinary(m)
		if err != nil {
			t.Fatal(err)
		}
		return dataURL("application/octet-stream", raw)
	}
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return dataURL("application/json", raw)
}

func streamScene(change func(*scene.Environment), nodes ...scene.Node) scene.Props {
	if len(nodes) == 0 {
		// A small mark in the top left corner: the scene without streaming must
		// draw something.
		nodes = []scene.Node{solid("mark", "#ffffff", 0.3, scene.Vector3{X: -3.6, Y: 2.6, Z: -5})}
	}
	p := scene.Props{
		Background:  "#000000",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 1}, FOV: 55, Near: 0.1, Far: 100},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.8},
		Graph:       scene.NewGraph(nodes...),
	}
	if change != nil {
		change(&p.Environment)
	}
	return p
}

// Areas of the three cells in a 320 x 240 picture.
var (
	nearCell   = image.Rect(20, 90, 80, 150)
	middleCell = image.Rect(145, 100, 185, 140)
	farTop     = image.Rect(212, 100, 244, 118)
	farBottom  = image.Rect(212, 122, 244, 140)
)

// boxesAt are three turned boxes around a point, seen from 6 units away.
func boxesAt(at scene.Vector3, config func(*scene.Environment), nodes ...scene.Node) scene.Props {
	for i, c := range []string{"#e04040", "#40c040", "#4060e0"} {
		box := solid(fmt.Sprintf("box%d", i), c, 0.9, scene.Vector3{X: at.X + float64(i-1)*1.3, Y: at.Y + float64(i)*0.3, Z: at.Z})
		box.Rotation = scene.Euler{X: 0.4, Y: 0.6}
		nodes = append(nodes, box)
	}
	p := streamScene(config, nodes...)
	p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{X: at.X, Y: at.Y, Z: at.Z + 6}, FOV: 50, Near: 0.1, Far: 50}
	return p
}

// instances are 24 small boxes on a wave, whose places a 2-bit preview cannot hold.
func instances(compression *scene.Compression) scene.Props {
	mesh := scene.InstancedMesh{ID: "wave", Count: 24, Geometry: scene.BoxGeometry{Width: 0.2, Height: 0.2, Depth: 0.2}, Material: scene.FlatMaterial{Color: "#40e0a0", Wireframe: scene.Bool(false)}}
	points := scene.Points{ID: "dots", Count: 24, Color: "#f0f040"}
	for i := range 24 {
		x := float64(i)*0.27 - 3.1
		mesh.Positions = append(mesh.Positions, scene.Vector3{X: x, Y: math.Sin(float64(i) * 0.7)})
		mesh.Rotations = append(mesh.Rotations, scene.Euler{})
		mesh.Scales = append(mesh.Scales, scene.Vector3{X: 1, Y: 1, Z: 1})
		points.Positions = append(points.Positions, scene.Vector3{X: x, Y: -1.6})
		points.Sizes = append(points.Sizes, 2+float64(i%7)*1.7)
	}
	p := streamScene(nil, mesh, points)
	p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 55, Near: 0.1, Far: 50}
	p.Compression = compression
	return p
}

// placedInstances is the instances scene, moved as a whole to at.
func placedInstances(at scene.Vector3, config func(*scene.Environment)) scene.Props {
	p := instances(nil)
	mesh, points := p.Graph.Nodes[0].(scene.InstancedMesh), p.Graph.Nodes[1].(scene.Points)
	for i := range mesh.Positions {
		mesh.Positions[i] = scene.Vector3{X: mesh.Positions[i].X + at.X, Y: mesh.Positions[i].Y + at.Y, Z: at.Z}
	}
	points.Position = at
	p.Graph = scene.NewGraph(mesh, points)
	p.Camera.Position = scene.Vector3{X: at.X, Y: at.Y, Z: at.Z + 6}
	if config != nil {
		config(&p.Environment)
	}
	return p
}

// levels is a LOD group of two models: red near, green from 20 units on. size
// and at are the models' own.
func levels(at scene.Vector3, size float32, static *bool) scene.LODGroup {
	return scene.LODGroup{ID: "lod", Levels: []scene.LODLevel{
		{Distance: 0, Node: scene.Model{ID: "near", Src: cubeModel("#ff2020", size), Position: at, Static: static}},
		{Distance: 20, Node: scene.Model{ID: "far", Src: cubeModel("#20ff20", size), Position: at, Static: static}},
	}}
}

func seenFrom(at scene.Vector3, nodes ...scene.Node) scene.Props {
	p := streamScene(nil, nodes...)
	p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{X: at.X, Y: at.Y, Z: at.Z + 5}, FOV: 50, Near: 0.1, Far: 200}
	return p
}

// grouped holds nodes in a group that spins too slowly to see, so that the
// browser keeps the group instead of Go folding it into its children.
func grouped(at scene.Vector3, nodes ...scene.Node) scene.Group {
	return scene.Group{ID: "place", Position: at, Spin: scene.Euler{Y: 1e-9}, Children: nodes}
}

// lampAt is a ball lit by an orange point light beside it, seen from 4 units.
func lampAt(at scene.Vector3, inGroup bool, config func(*scene.Environment)) scene.Props {
	ball := scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 32},
		Material: scene.StandardMaterial{Color: "#d0d0d0", Roughness: 0.8}, Position: at}
	lamp := scene.PointLight{ID: "lamp", Color: "#ff8020", Intensity: 12, Range: 20}
	var light scene.Node
	if inGroup {
		lamp.Position = scene.Vector3{X: 2, Y: 1, Z: 1}
		light = grouped(at, lamp)
	} else {
		lamp.Position = scene.Vector3{X: at.X + 2, Y: at.Y + 1, Z: at.Z + 1}
		light = lamp
	}
	p := streamScene(config, ball, light)
	p.Environment.AmbientIntensity = 0.15
	p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{X: at.X, Y: at.Y, Z: at.Z + 4}, FOV: 50, Near: 0.1, Far: 50}
	return p
}

// carried is a tilted box that carries a smaller one on its side. With moves, a
// clip shifts and turns the large box.
func carried(at scene.Vector3, moves bool, config func(*scene.Environment)) scene.Props {
	parent := solid("parent", "#e04040", 1, scene.Vector3{X: at.X - 1, Y: at.Y - 0.5, Z: at.Z})
	parent.Rotation = scene.Euler{X: 0.4, Z: 0.3}
	parent.Children = []scene.Node{solid("child", "#40c040", 0.6, scene.Vector3{X: 1.4})}
	nodes := []scene.Node{parent, solid("still", "#4060e0", 0.5, scene.Vector3{X: at.X + 1.8, Y: at.Y - 1.6, Z: at.Z})}
	if moves {
		nodes = append(nodes, scene.AnimationClip{Name: "carry", Duration: 100, Channels: []scene.AnimationChannel{
			hold(0, "translation", 0.8, 0.4, 0), hold(0, "rotation", 0, 0, math.Sin(0.4), math.Cos(0.4)),
		}})
	}
	p := streamScene(config, nodes...)
	p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{X: at.X, Y: at.Y, Z: at.Z + 6}, FOV: 50, Near: 0.1, Far: 50}
	return p
}

// trail is a mark and a ribbon that falls from left to right, seen from 6 units.
func trail(at scene.Vector3, config func(*scene.Environment)) scene.Props {
	ribbon := scene.Ribbon{ID: "trail", HeadWidth: 0.5, TailWidth: 0.1, TailAlpha: 0.6, Color: "#40c0ff"}
	for i := range 6 {
		ribbon.Points = append(ribbon.Points, scene.Vector3{X: at.X + float64(i) - 2.5, Y: at.Y + 1 - 0.4*float64(i), Z: at.Z})
	}
	p := streamScene(config, solid("mark", "#ffffff", 0.5, scene.Vector3{X: at.X - 2, Y: at.Y - 1.5, Z: at.Z}), ribbon)
	p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{X: at.X, Y: at.Y, Z: at.Z + 6}, FOV: 50, Near: 0.1, Far: 50}
	return p
}

// surroundings is a mark in front of one environment feature that at places:
// a hilly terrain, a stand of fans, or a board under a panel light.
func surroundings(feature string, at scene.Vector3, config func(*scene.Environment)) scene.Props {
	p := streamScene(config, solid("mark", "#ffffff", 0.3, scene.Vector3{X: at.X - 2.4, Y: at.Y + 1.8, Z: at.Z}))
	p.Camera = scene.PerspectiveCamera{Position: scene.Vector3{X: at.X, Y: at.Y, Z: at.Z + 6}, FOV: 50, Near: 0.1, Far: 100}
	low := scene.Vector3{X: at.X, Y: at.Y - 2, Z: at.Z}
	switch feature {
	case "terrain":
		hills, err := scene.HeightmapFromFunc(65, 65, func(u, v float64) float64 { return 0.5 + 0.5*math.Sin(u*17)*math.Cos(v*13) })
		if err != nil {
			panic(err)
		}
		p.Environment.Terrain = &scene.Terrain{Heightmap: hills, Position: low, Width: 24, HeightScale: 2, Layers: []scene.TerrainLayer{
			{Color: "#3f8f3a"}, {Color: "#e0d0a0", MinHeight: scene.Float(low.Y + 1), HeightBlend: 0.2}}}
	case "crowd":
		p.Environment.Crowds = []scene.Crowd{{ID: "stand", Seed: 3, Position: low, Stands: []scene.CrowdStand{
			{ID: "bank", Shape: scene.CrowdShapeLine, Start: scene.Vector3{X: -3}, End: scene.Vector3{X: 3}, Facing: scene.Vector3{Z: 1}, Rows: 4,
				Sections: []scene.CrowdSection{{ID: "home", Colors: []scene.CrowdColor{{Color: "#ff3020"}}}}}}}}
	case "area-light":
		p.Environment.AmbientIntensity = 0.05
		p.Environment.AreaLights = []scene.AreaLight{{ID: "panel", Position: scene.Vector3{X: at.X, Y: at.Y + 1.5, Z: at.Z}, Width: 1.5, Height: 1.5, Color: "#40a0ff", Intensity: 8}}
		p.Graph.Nodes = append(p.Graph.Nodes, scene.Mesh{ID: "board", Geometry: scene.BoxGeometry{Width: 6, Height: 0.1, Depth: 6}, Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 0.8}, Position: low})
	}
	return p
}

// redShirts is the middle of the fans' shirts and how many pixels they cover.
func redShirts(img image.Image) (x, y float64, n int) {
	return centreOf(img, func(p [3]int) bool { return p[0] > 150 && p[1] < 80 && p[2] < 80 })
}

// fansStand waits for the crowd, whose files load after the first frame.
func fansStand(img image.Image) error {
	if _, _, n := redShirts(img); n < 2000 {
		return fmt.Errorf("the fans cover only %d pixels", n)
	}
	return nil
}

// sameStand wants the fans in the same place. They fidget, so no two pictures
// of them are the same.
func sameStand(without, with image.Image) error {
	ax, ay, a := redShirts(without)
	bx, by, b := redShirts(with)
	if math.Hypot(bx-ax, by-ay) > 1 || math.Abs(float64(b-a)) > 0.05*float64(a) {
		return fmt.Errorf("the fans' %d pixels around (%.1f, %.1f) became %d around (%.1f, %.1f)", a, ax, ay, b, bx, by)
	}
	return nil
}

// TestScene3DStreamSettings covers world streaming, the floating origin,
// compression LOD and the distance of LOD levels.
func TestScene3DStreamSettings(t *testing.T) {
	manifest, packed := streamManifest(t, false), streamManifest(t, true)
	stream := func(manifest string, change func(*scene.WorldStreamConfig)) scene.Props {
		return streamScene(func(e *scene.Environment) {
			config := scene.WorldStreamConfig{Enabled: true, ManifestURI: manifest, CellSize: 4,
				LoadRadius: 50, UnloadRadius: 60, HLODDistance: 9, ImpostorDistance: 17}
			if change != nil {
				change(&config)
			}
			e.WorldStream = &config
		})
	}
	empty := streamScene(nil)
	all := map[string]image.Rectangle{"red": nearCell, "grey": middleCell, "yellow": farTop, "blue": farBottom}

	// Eight million units out, a 32-bit float steps in whole units.
	far := scene.Vector3{X: 1 << 23, Y: 0, Z: -(1 << 23)}
	nearOrigin := boxesAt(scene.Vector3{}, nil)
	rebased := func(e *scene.Environment) { config := scene.DefaultFloatingOriginConfig(); e.FloatingOrigin = &config }
	nested := func(e *scene.Environment) {
		e.WorldStream = &scene.WorldStreamConfig{Enabled: true, FloatingOrigin: scene.DefaultFloatingOriginConfig()}
	}

	truth := instances(&scene.Compression{BitWidth: 8})
	// Five kilometres out, past the shift threshold, where the 32-bit points of
	// a ribbon are still exact to half a millimetre.
	mid := scene.Vector3{X: 5000, Z: -5000}
	atFar := scene.Vector3{X: 100}
	origin := seenFrom(scene.Vector3{}, levels(scene.Vector3{}, 1.5, nil))

	runSettingCases(t, []settingCase{
		{name: "stream", without: empty, with: stream(manifest, nil), check: shows(all)},
		{name: "stream-binary", without: empty, with: stream(packed, nil), check: shows(all)},
		{name: "stream-resident-cap", without: empty, with: stream(manifest, func(c *scene.WorldStreamConfig) { c.MaxResidentCells = 1 }),
			check: shows(map[string]image.Rectangle{"red": nearCell}, middleCell, farTop, farBottom)},
		{name: "stream-load-radius", without: empty, with: stream(manifest, func(c *scene.WorldStreamConfig) { c.LoadRadius, c.UnloadRadius = 15, 16 }),
			check: shows(map[string]image.Rectangle{"red": nearCell, "grey": middleCell}, farTop, farBottom)},
		{name: "origin-bends-far-geometry-without", without: boxesAt(far, nil), with: boxesAt(far, rebased), check: changesPixels(400, 48)},
		{name: "origin-exact", without: nearOrigin, with: boxesAt(far, rebased), check: looksLike(20)},
		{name: "origin-nested-in-stream", without: nearOrigin, with: boxesAt(far, nested), check: looksLike(20)},
		{name: "origin-group", without: nearOrigin, with: func() scene.Props {
			p := boxesAt(far, rebased)
			local := boxesAt(scene.Vector3{}, nil).Graph.Nodes
			p.Graph = scene.NewGraph(scene.Group{ID: "place", Position: far, Children: local})
			return p
		}(), check: looksLike(20)},
		{name: "origin-spinning-group", without: nearOrigin, with: func() scene.Props {
			p := boxesAt(far, rebased)
			p.Graph = scene.NewGraph(grouped(far, boxesAt(scene.Vector3{}, nil).Graph.Nodes...))
			return p
		}(), check: looksLike(20)},
		{name: "origin-grouped-light", without: lampAt(scene.Vector3{}, false, nil), with: lampAt(far, true, rebased), check: looksLike(20)},
		{name: "carried-child-moves", without: carried(scene.Vector3{}, false, nil), with: carried(scene.Vector3{}, true, nil), check: changesPixels(1500, 48)},
		{name: "origin-carried-child", without: carried(scene.Vector3{}, true, nil), with: carried(far, true, rebased), check: looksLike(20)},
		{name: "origin-ribbon", without: trail(scene.Vector3{}, nil), with: trail(mid, rebased), check: looksLike(40)},
		{name: "origin-instances-and-points", without: placedInstances(scene.Vector3{}, nil), with: placedInstances(far, rebased), check: looksLike(20)},
		{name: "origin-terrain", without: surroundings("terrain", scene.Vector3{}, nil), with: surroundings("terrain", far, rebased), check: looksLike(20)},
		{name: "origin-crowd", without: surroundings("crowd", scene.Vector3{}, nil), with: surroundings("crowd", far, rebased), moving: true, started: fansStand, check: sameStand},
		{name: "origin-area-light", without: surroundings("area-light", scene.Vector3{}, nil), with: surroundings("area-light", far, rebased), check: looksLike(20)},
		{name: "lod-compression-near", without: truth, with: instances(&scene.Compression{BitWidth: 8, LOD: true, LODThreshold: 100}), check: looksLike(60)},
		{name: "lod-compression-far", without: truth, with: instances(&scene.Compression{BitWidth: 8, LOD: true, LODThreshold: 1}), check: changesPixels(200, 48)},
		{name: "lod-model-distance", without: origin, with: seenFrom(atFar, levels(atFar, 1.5, nil)), check: looksLike(20)},
		{name: "lod-static-model-distance", without: origin, with: seenFrom(atFar, levels(atFar, 1.5, scene.Bool(true))), check: looksLike(20)},
		{name: "lod-in-scaled-group", without: origin, with: seenFrom(atFar, scene.Group{ID: "place", Position: scene.Vector3{X: 90},
			Scale: scene.Vector3{X: 2, Y: 2, Z: 2}, Children: []scene.Node{levels(scene.Vector3{X: 5}, 0.75, nil)}}), check: looksLike(20)},
		{name: "lod-in-spinning-group", without: origin, with: seenFrom(atFar, scene.Group{ID: "place", Position: atFar,
			Spin: scene.Euler{Y: 1e-9}, Children: []scene.Node{levels(scene.Vector3{}, 1.5, nil)}}), check: looksLike(20)},
	})
}

// countBuffers keeps the number of GPU buffers alive in window.liveBuffers.
const countBuffers = `(() => {
	window.liveBuffers = 0;
	const count = (type, name, by) => {
		if (!type) return;
		const call = type.prototype[name];
		type.prototype[name] = function (...args) {
			if (by > 0 || args.length === 0 || args[0]) window.liveBuffers += by;
			return call.apply(this, args);
		};
	};
	count(window.GPUDevice, "createBuffer", 1);
	count(window.GPUBuffer, "destroy", -1);
	count(window.WebGL2RenderingContext, "createBuffer", 1);
	count(window.WebGL2RenderingContext, "deleteBuffer", -1);
})()`

// live runs a script against the mounted scene's handle and waits two frames.
func (s *settingStudio) live(t *testing.T, script string) {
	t.Helper()
	s.browser.eval(t, `(async () => {
		const mount = document.getElementById("setting"), handle = mount.__gosxScene3DHandle;
		`+script+`;
		for (let i = 0; i < 2; i++) await new Promise((done) => requestAnimationFrame(done));
		return true;
	})()`, nil)
}

// picture is what a fresh mount of p draws.
func (s *settingStudio) picture(t *testing.T, p scene.Props) image.Image {
	t.Helper()
	s.mount(t, p)
	img, err := s.settled(t, false, func(image.Image) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	return img
}

// matches waits for the live scene to draw want.
func (s *settingStudio) matches(t *testing.T, want image.Image, name string) {
	t.Helper()
	got, err := s.settled(t, false, func(got image.Image) error { return looksLike(20)(want, got) })
	s.keep(t, name+"-without", want)
	s.keep(t, name+"-with", got)
	if err != nil {
		t.Errorf("%s: %v", name, err)
	}
}

// TestScene3DStreamSettingsLive covers what only a running scene shows: a camera
// that travels under a floating origin, and streaming that is turned off.
func TestScene3DStreamSettingsLive(t *testing.T) {
	manifest := streamManifest(t, false)
	far := scene.Vector3{X: 1 << 23, Z: -(1 << 23)}
	travel := func(z float64) scene.Props {
		p := placedInstances(far, func(e *scene.Environment) {
			config := scene.DefaultFloatingOriginConfig()
			e.FloatingOrigin = &config
		})
		p.Compression = &scene.Compression{BitWidth: 8, LOD: true, LODThreshold: 10}
		p.Camera.Position.Z = far.Z + z
		return p
	}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			camera := func(t *testing.T, x, z float64) {
				studio.live(t, fmt.Sprintf(`handle.setCamera({x: %f, y: 0, z: %f})`, x, z))
			}
			t.Run("origin-lod", func(t *testing.T) {
				near, away := studio.picture(t, travel(6)), studio.picture(t, travel(14))
				studio.mount(t, travel(6))
				var at float64
				studio.browser.eval(t, `document.getElementById("setting").__gosxScene3DHandle.getCamera().x`, &at)
				if at != far.X {
					t.Errorf("the handle reports camera x %v, want the world coordinate %v", at, far.X)
				}
				camera(t, far.X, far.Z+14)
				studio.matches(t, away, "live-origin-lod-away")
				camera(t, far.X, far.Z+6)
				studio.matches(t, near, "live-origin-lod-back")
			})
			t.Run("origin-travel", func(t *testing.T) {
				near := studio.picture(t, travel(6))
				studio.browser.eval(t, countBuffers, nil)
				studio.mount(t, travel(6))
				var live [2]int
				for round := range live {
					for range 8 {
						camera(t, far.X+4000, far.Z+6)
						camera(t, far.X, far.Z+6)
					}
					studio.browser.eval(t, `window.liveBuffers`, &live[round])
				}
				if live[1] > live[0] {
					t.Errorf("eight round trips add %d GPU buffers (%d, then %d alive)", live[1]-live[0], live[0], live[1])
				}
				studio.matches(t, near, "live-origin-travel")
			})
			t.Run("stream-off", func(t *testing.T) {
				empty := studio.picture(t, streamScene(nil))
				studio.mount(t, streamScene(func(e *scene.Environment) {
					e.WorldStream = &scene.WorldStreamConfig{Enabled: true, ManifestURI: manifest, CellSize: 4,
						LoadRadius: 50, UnloadRadius: 60, HLODDistance: 9, ImpostorDistance: 17}
				}))
				drawn := shows(map[string]image.Rectangle{"red": nearCell, "grey": middleCell, "yellow": farTop})
				if _, err := studio.settled(t, false, func(img image.Image) error { return drawn(nil, img) }); err != nil {
					t.Fatal(err)
				}
				studio.live(t, `await window.__gosx.scene3d.dispatchCommands(mount, [{kind: 13, data: {shape: "sceneIR",
					environment: {ambientColor: "#ffffff", ambientIntensity: 0.8}}}])`)
				studio.matches(t, empty, "live-stream-off")
				var left bool
				studio.browser.eval(t, `document.getElementById("setting").hasAttribute("data-gosx-scene3d-world-stream")`, &left)
				if left {
					t.Error("the mount still reports resident cells")
				}
			})
			if errs := studio.browser.PageErrors(); len(errs) > 0 {
				t.Fatalf("page errors: %v", errs)
			}
		})
	}
}
