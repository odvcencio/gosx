//go:build e2e

package e2e

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"

	"m31labs.dev/gosx/scene"
)

// halvesPNG is a data URI of a texture split down the middle.
func halvesPNG(t *testing.T, left, right color.RGBA) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 64, 64))
	for y := range 64 {
		for x := range 64 {
			if x < 32 {
				img.SetRGBA(x, y, left)
			} else {
				img.SetRGBA(x, y, right)
			}
		}
	}
	var b bytes.Buffer
	if err := png.Encode(&b, img); err != nil {
		t.Fatal(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(b.Bytes())
}

// glbServer serves the files the cases build. A model's Src must end in .glb,
// which a data URI cannot.
type glbServer struct {
	url   string
	files map[string][]byte
}

func newGLBServer(t *testing.T) *glbServer {
	files := map[string][]byte{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		_, _ = w.Write(files[r.URL.Path])
	}))
	t.Cleanup(server.Close)
	url := server.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, url)
	}
	return &glbServer{url: url, files: files}
}

// settingGLB is a one-mesh glTF file.
type settingGLB struct {
	positions, normals, uvs, colors []float32
	indices                         []uint16
	points                          bool
	skinned                         bool // one joint, "head", that holds every vertex
	material                        map[string]any
	images                          []string // texture N is image N
}

func (g settingGLB) serve(t *testing.T, server *glbServer) string {
	t.Helper()
	var bin bytes.Buffer
	var views, accessors []map[string]any
	add := func(data any, component int, kind string, width int, extra map[string]any) int {
		var b bytes.Buffer
		if err := binary.Write(&b, binary.LittleEndian, data); err != nil {
			t.Fatal(err)
		}
		for bin.Len()%4 != 0 {
			bin.WriteByte(0)
		}
		views = append(views, map[string]any{"buffer": 0, "byteOffset": bin.Len(), "byteLength": b.Len()})
		bin.Write(b.Bytes())
		accessor := map[string]any{"bufferView": len(views) - 1, "componentType": component, "type": kind, "count": binary.Size(data) / binary.Size(uint8(0)) / width}
		for k, v := range extra {
			accessor[k] = v
		}
		accessors = append(accessors, accessor)
		return len(accessors) - 1
	}
	lo, hi := []float32{1e9, 1e9, 1e9}, []float32{-1e9, -1e9, -1e9}
	for i, v := range g.positions {
		lo[i%3], hi[i%3] = min(lo[i%3], v), max(hi[i%3], v)
	}
	attributes := map[string]int{"POSITION": add(g.positions, 5126, "VEC3", 12, map[string]any{"min": lo, "max": hi})}
	if g.normals != nil {
		attributes["NORMAL"] = add(g.normals, 5126, "VEC3", 12, nil)
	}
	if g.uvs != nil {
		attributes["TEXCOORD_0"] = add(g.uvs, 5126, "VEC2", 8, nil)
	}
	if g.colors != nil {
		attributes["COLOR_0"] = add(g.colors, 5126, "VEC4", 16, nil)
	}
	node := map[string]any{"mesh": 0}
	nodes := []map[string]any{node}
	doc := map[string]any{"asset": map[string]any{"version": "2.0"}, "scene": 0}
	if g.skinned {
		n := len(g.positions) / 3
		joints, weights := make([]uint8, 4*n), make([]float32, 4*n)
		for i := range n {
			weights[4*i] = 1
		}
		attributes["JOINTS_0"] = add(joints, 5121, "VEC4", 4, nil)
		attributes["WEIGHTS_0"] = add(weights, 5126, "VEC4", 16, nil)
		identity := []float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}
		doc["skins"] = []any{map[string]any{"joints": []int{1}, "inverseBindMatrices": add(identity, 5126, "MAT4", 64, nil)}}
		node["skin"] = 0
		nodes = append(nodes, map[string]any{"name": "head"})
	}
	roots := make([]int, len(nodes))
	for i := range roots {
		roots[i] = i
	}
	primitive := map[string]any{"attributes": attributes}
	if g.indices != nil {
		primitive["indices"] = add(g.indices, 5123, "SCALAR", 2, nil)
	}
	if g.points {
		primitive["mode"] = 0
	}
	if g.material != nil {
		primitive["material"] = 0
		doc["materials"] = []any{g.material}
	}
	var textures, images []any
	for i, uri := range g.images {
		textures = append(textures, map[string]any{"source": i})
		images = append(images, map[string]any{"uri": uri})
	}
	if textures != nil {
		doc["textures"], doc["images"] = textures, images
	}
	if used, ok := g.material["extensions"].(map[string]any); ok {
		names := []string{}
		for name := range used {
			names = append(names, name)
		}
		doc["extensionsUsed"] = names
	}
	doc["extensionsUsed"] = append(namesOf(doc["extensionsUsed"]), "KHR_texture_transform")
	doc["nodes"], doc["scenes"] = nodes, []any{map[string]any{"nodes": roots}}
	doc["meshes"] = []any{map[string]any{"name": "part", "primitives": []any{primitive}}}
	doc["accessors"], doc["bufferViews"] = accessors, views
	for bin.Len()%4 != 0 {
		bin.WriteByte(0)
	}
	doc["buffers"] = []any{map[string]any{"byteLength": bin.Len()}}
	chunk, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	for len(chunk)%4 != 0 {
		chunk = append(chunk, ' ')
	}
	var out bytes.Buffer
	out.WriteString("glTF")
	for _, v := range []uint32{2, uint32(28 + len(chunk) + bin.Len()), uint32(len(chunk)), 0x4E4F534A} {
		_ = binary.Write(&out, binary.LittleEndian, v)
	}
	out.Write(chunk)
	for _, v := range []uint32{uint32(bin.Len()), 0x004E4942} {
		_ = binary.Write(&out, binary.LittleEndian, v)
	}
	out.Write(bin.Bytes())
	name := fmt.Sprintf("/%d.glb", len(server.files))
	server.files[name] = out.Bytes()
	return server.url + name
}

func namesOf(v any) []string { names, _ := v.([]string); return names }

// quadGLB is a rectangle that faces +Z, textured left to right and top down.
func quadGLB(cx, cy, w, h float32) settingGLB {
	l, r, b, u := cx-w/2, cx+w/2, cy-h/2, cy+h/2
	return settingGLB{
		positions: []float32{l, b, 0, r, b, 0, r, u, 0, l, u, 0},
		normals:   []float32{0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1},
		uvs:       []float32{0, 1, 1, 1, 1, 0, 0, 0},
		indices:   []uint16{0, 1, 2, 0, 2, 3},
	}
}

func sphereGLB(radius float64) settingGLB {
	g := settingGLB{material: map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorFactor": []float32{0.5, 0.15, 0.05, 1}, "metallicFactor": 0, "roughnessFactor": 0.6}}}
	const rows, cols = 16, 32
	for y := range rows + 1 {
		for x := range cols + 1 {
			theta, phi := math.Pi*float64(y)/rows, 2*math.Pi*float64(x)/cols
			n := [3]float64{math.Sin(theta) * math.Cos(phi), math.Cos(theta), -math.Sin(theta) * math.Sin(phi)}
			for _, c := range n {
				g.positions, g.normals = append(g.positions, float32(c*radius)), append(g.normals, float32(c))
			}
			g.uvs = append(g.uvs, float32(x)/cols, float32(y)/rows)
		}
	}
	for y := range rows {
		for x := range cols {
			a := uint16(y*(cols+1) + x)
			b := a + cols + 1
			g.indices = append(g.indices, a, b, a+1, a+1, b, b+1)
		}
	}
	return g
}

// pxPerUnit is the size on screen of one unit at z=0, for the camera of litScene.
var pxPerUnit = settingHeight / 2 / math.Tan(25*math.Pi/180) / 4

// screen reads the pixel at world position x, y of the z=0 plane.
func screen(img image.Image, x, y float64) [3]int {
	b := img.Bounds()
	return pixel8(img, b.Min.X+int(float64(settingWidth)/2+x*pxPerUnit), b.Min.Y+int(float64(settingHeight)/2-y*pxPerUnit))
}

func luma(c [3]int) int { return (2126*c[0] + 7152*c[1] + 722*c[2]) / 10000 }

func apart(a, b [3]int) int {
	return max(a[0]-b[0], b[0]-a[0], a[1]-b[1], b[1]-a[1], a[2]-b[2], b[2]-a[2])
}

// litScene is a camera on +Z, a white ambient light and a sun from the front.
func litScene(ambient float64, sun scene.Vector3, nodes ...scene.Node) scene.Props {
	return scene.Props{
		Background:  "#101820",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 50},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: ambient},
		Graph: scene.NewGraph(append([]scene.Node{
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: sun},
		}, nodes...)...),
	}
}

// rimAt wants a green rim at the edge of each ball and none in its middle.
func rimAt(radius float64, centres ...[2]float64) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		for i, c := range centres {
			edge := screen(with, c[0]+radius*0.93, c[1])[1] - screen(without, c[0]+radius*0.93, c[1])[1]
			middle := apart(screen(with, c[0], c[1]), screen(without, c[0], c[1]))
			if edge < 40 || middle > 25 {
				return fmt.Errorf("ball %d: green at the edge rises by %d (want 40), the middle moves by %d (want at most 25)", i, edge, middle)
			}
		}
		return nil
	}
}

// halfChanges wants the left or right half of a centred quad to change and the
// other to stay.
func halfChanges(left bool, by int) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		x := 0.25
		if left {
			x = -x
		}
		moved, kept := apart(screen(without, x, 0), screen(with, x, 0)), apart(screen(without, -x, 0), screen(with, -x, 0))
		if moved < by || kept > 10 {
			return fmt.Errorf("the masked half moves by %d (want %d), the other by %d (want at most 10)", moved, by, kept)
		}
		return nil
	}
}

func TestScene3DMaterialSettings(t *testing.T) {
	server := newGLBServer(t)
	white, black := color.RGBA{255, 255, 255, 255}, color.RGBA{0, 0, 0, 255}
	red, green := color.RGBA{255, 0, 0, 255}, color.RGBA{0, 255, 0, 255}
	front := scene.Vector3{Z: -1}
	side := scene.Vector3{X: -0.5, Y: -0.5, Z: -0.7}
	ball := scene.SphereGeometry{Radius: 0.6, Segments: 32}
	plain := scene.StandardMaterial{Color: "#c05828", Roughness: 0.6}

	rim := plain
	rim.RimColor, rim.RimStrength, rim.RimPower = &[3]float64{0, 1, 0}, 2, 3
	ballGLB := sphereGLB(0.6).serve(t, server)
	balls := func(m scene.StandardMaterial) scene.Props {
		return litScene(0.3, front,
			scene.Mesh{ID: "mesh", Geometry: ball, Material: m, Position: scene.Vector3{X: -1.1, Y: 0.7}},
			scene.InstancedMesh{ID: "instanced", Count: 1, Geometry: ball, Material: m, Positions: []scene.Vector3{{X: 1.1, Y: 0.7}}},
			scene.Model{ID: "model", Src: ballGLB, Material: m, Position: scene.Vector3{X: -1.1, Y: -0.7}},
			scene.InstancedGLBMesh{ID: "crowd", Src: ballGLB, Material: m, Instances: []scene.MeshInstance{{ID: "a", Position: scene.Vector3{X: 1.1, Y: -0.7}, Scale: scene.Vector3{X: 1, Y: 1, Z: 1}}}},
		)
	}

	flat := func(m scene.Material) scene.Props {
		return litScene(0.3, side, scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 32}, Material: m})
	}

	// A quad that turns its back to the camera, beside a box that always shows.
	away := quadGLB(0, 0, 2, 2)
	away.indices = []uint16{0, 2, 1, 0, 3, 2}
	away.normals = []float32{0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1}
	awayURI := away.serve(t, server)
	backFace := func(double *bool) scene.Props {
		return litScene(0.8, front,
			scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.4}, Material: plain, Position: scene.Vector3{X: 1.9}},
			scene.Model{ID: "model", Src: awayURI, Material: scene.StandardMaterial{Color: "#30d060", DoubleSided: double}},
		)
	}

	// Three copies of one GLB ball, each with a material only a batch that
	// keeps every setting can draw.
	crowd := func(sheen, wire, detail scene.StandardMaterial) scene.Props {
		nodes := []scene.Node{}
		for i, m := range []scene.StandardMaterial{sheen, wire, detail} {
			nodes = append(nodes, scene.InstancedGLBMesh{ID: fmt.Sprint("crowd", i), Src: ballGLB, Material: m,
				Instances: []scene.MeshInstance{{ID: "a", Position: scene.Vector3{X: float64(i-1) * 1.5}, Scale: scene.Vector3{X: 1, Y: 1, Z: 1}}}})
		}
		return litScene(0.3, front, nodes...)
	}
	sheen, wire, detailed := plain, plain, plain
	sheen.Sheen, sheen.SheenColor = 1, &[3]float64{0, 1, 0}
	wire.Wireframe = scene.Bool(true)
	detailed.Detail = &scene.Detail{Ground: &scene.DetailLayer{Albedo: halvesPNG(t, black, white), Scale: 3, AlbedoMix: 1}, Stochastic: scene.Bool(false)}

	wall := func(m scene.StandardMaterial) scene.Props {
		return litScene(1.5, side, scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 3, Height: 2, Depth: 0.1}, Material: m, Position: scene.Vector3{Z: -0.05}})
	}
	ground := plain
	ground.Detail = &scene.Detail{Ground: &scene.DetailLayer{Albedo: halvesPNG(t, white, white), Scale: 1, AlbedoMix: 0.1}, Stochastic: scene.Bool(false)}
	occluded := ground
	occluded.OcclusionMap = halvesPNG(t, black, white)
	layered := ground
	layered.Clearcoat, layered.ClearcoatRoughnessMap = 0.2, halvesPNG(t, white, white)
	layeredOccluded := layered
	layeredOccluded.OcclusionMap = occluded.OcclusionMap

	gloss := func(m scene.StandardMaterial) scene.Props {
		return litScene(0.2, front, scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 3, Height: 2, Depth: 0.1}, Material: m, Position: scene.Vector3{Z: -0.05}})
	}
	coat := scene.StandardMaterial{Color: "#203040", Roughness: 1, Clearcoat: 1, ClearcoatRoughness: 0.45}
	coatMasked := coat
	coatMasked.ClearcoatMap = halvesPNG(t, black, white)
	film := scene.StandardMaterial{Color: "#808080", Roughness: 0.4, Metalness: 1, Iridescence: 1, IridescenceThicknessMin: scene.Float(300), IridescenceThicknessMax: scene.Float(300)}
	filmMasked := film
	filmMasked.IridescenceMap = halvesPNG(t, black, white)

	gltfCoat := func(masked bool) scene.Props {
		g := quadGLB(0, 0, 3, 2)
		ext := map[string]any{"clearcoatFactor": 1, "clearcoatRoughnessFactor": 0.45}
		if masked {
			ext["clearcoatTexture"] = map[string]any{"index": 0}
			g.images = []string{halvesPNG(t, black, white)}
		}
		g.material = map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorFactor": []float32{0.015, 0.03, 0.06, 1}, "metallicFactor": 0, "roughnessFactor": 1},
			"extensions": map[string]any{"KHR_materials_clearcoat": ext}}
		return litScene(0.2, front, scene.Model{ID: "coat", Src: g.serve(t, server)})
	}

	// A static quad on the left and a skinned one on the right.
	painted := func(colored bool) scene.Props {
		nodes := []scene.Node{}
		for i, x := range []float32{-0.8, 0.8} {
			g := quadGLB(x, 0, 1.4, 1.4)
			g.skinned = i == 1
			g.material = map[string]any{"pbrMetallicRoughness": map[string]any{"metallicFactor": 0, "roughnessFactor": 1}}
			if colored {
				g.colors = []float32{1, 0, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1}
			}
			nodes = append(nodes, scene.Model{ID: fmt.Sprint("quad", i), Src: g.serve(t, server)})
		}
		return litScene(0.8, front, nodes...)
	}

	// Emissive red on the left and green on the right, base colour dark and
	// mid grey. offset moves one of the two maps by half.
	mapped := func(offsetBase, offsetEmissive bool) scene.Props {
		g := quadGLB(0, 0, 3, 2)
		ref := func(index int, offset bool) map[string]any {
			info := map[string]any{"index": index}
			if offset {
				info["extensions"] = map[string]any{"KHR_texture_transform": map[string]any{"offset": []float32{0.5, 0}}}
			}
			return info
		}
		g.images = []string{halvesPNG(t, color.RGBA{30, 30, 30, 255}, color.RGBA{110, 110, 110, 255}), halvesPNG(t, red, green)}
		g.material = map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorTexture": ref(0, offsetBase), "metallicFactor": 0, "roughnessFactor": 1},
			"emissiveFactor": []float32{0.8, 0.8, 0.8}, "emissiveTexture": ref(1, offsetEmissive)}
		return litScene(0.5, front, scene.Model{ID: "quad", Src: g.serve(t, server)})
	}
	reddish := func(img image.Image, x float64) bool { c := screen(img, x, 0); return c[0] > c[1]+40 }

	points := quadGLB(0, 0, 1, 1)
	points.indices, points.normals, points.uvs, points.points = nil, nil, nil, true
	points.positions = nil
	for y := range 9 {
		for x := range 9 {
			points.positions = append(points.positions, float32(x-4)*0.2, float32(y-4)*0.2, 0)
		}
	}
	points.material = map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorFactor": []float32{0, 0, 1, 1}}}
	pointsURI := points.serve(t, server)
	cloud := func(m scene.Material) scene.Props {
		return litScene(0.5, front, scene.Model{ID: "cloud", Src: pointsURI, Material: m})
	}

	body := quadGLB(1.7, -1.1, 0.3, 0.3)
	body.skinned = true
	bodyURI := body.serve(t, server)
	// Both windings, so the shadow map records it whichever face it keeps.
	gear := quadGLB(0.5, 0.4, 0.8, 0.8)
	gear.indices = []uint16{0, 1, 2, 0, 2, 3, 0, 2, 1, 0, 3, 2}
	gearURI := gear.serve(t, server)
	geared := func(casts bool) scene.Props {
		p := litScene(0.4, side,
			scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 3.4, Height: 2.6, Depth: 0.1}, Material: scene.StandardMaterial{Color: "#c0c0c0"}, Position: scene.Vector3{Z: -1}, ReceiveShadow: true},
			scene.Model{ID: "body", Src: bodyURI, CastShadow: casts, Attachments: []scene.Attachment{{Name: "gear", Src: gearURI, Joint: "head"}}},
		)
		sun := p.Graph.Nodes[0].(scene.DirectionalLight)
		sun.CastShadow = true
		p.Graph.Nodes[0] = sun
		return p
	}

	runSettingCases(t, []settingCase{
		{name: "rim-light", without: balls(plain), with: balls(rim), check: rimAt(0.6, [2]float64{-1.1, 0.7}, [2]float64{1.1, 0.7}, [2]float64{-1.1, -0.7}, [2]float64{1.1, -0.7})},
		{name: "flat-takes-no-light", without: flat(plain), with: flat(scene.FlatMaterial{Color: "#c05828", Wireframe: scene.Bool(false)}),
			check: func(_, with image.Image) error {
				if d := apart(screen(with, -0.6, -0.5), screen(with, 0.5, 0.5)); d > 6 {
					return fmt.Errorf("a flat ball is shaded: two sides differ by %d", d)
				}
				return nil
			}},
		{name: "matte-has-no-highlight", without: flat(plain), with: flat(scene.MatteMaterial{Color: "#c05828", Wireframe: scene.Bool(false)}),
			check: func(without, with image.Image) error {
				// The half vector of this sun and camera.
				at := func(img image.Image) int { return luma(screen(img, 0.27, 0.27)) }
				if drop := at(without) - at(with); drop < 6 {
					return fmt.Errorf("the highlight drops by %d, want 6", drop)
				}
				return nil
			}},
		{name: "model-double-sided", backends: []string{"webgpu"}, without: backFace(nil), with: backFace(scene.Bool(true))},
		{name: "crowd-material", without: crowd(plain, plain, plain), with: crowd(sheen, wire, detailed), check: func(without, with image.Image) error {
			if rise := screen(with, -1.5+0.54, 0)[1] - screen(without, -1.5+0.54, 0)[1]; rise < 20 {
				return fmt.Errorf("sheen: green at the edge rises by %d, want 20", rise)
			}
			changed := func(cx float64) (n int) {
				for i := -20; i <= 20; i++ {
					for j := -20; j <= 20; j++ {
						x, y := cx+float64(i)/pxPerUnit, float64(j)/pxPerUnit
						if apart(screen(without, x, y), screen(with, x, y)) > 30 {
							n++
						}
					}
				}
				return n
			}
			if w, d := changed(0), changed(1.5); w < 200 || d < 300 {
				return fmt.Errorf("wireframe changes %d of 1681 pixels (want 200), detail %d (want 300)", w, d)
			}
			return nil
		}},
		{name: "occlusion-with-detail", without: wall(ground), with: wall(occluded), check: halfChanges(false, 40)},
		{name: "occlusion-with-detail-and-layers", without: wall(layered), with: wall(layeredOccluded), check: halfChanges(false, 40)},
		{name: "clearcoat-map", without: gloss(coat), with: gloss(coatMasked), check: halfChanges(false, 12)},
		{name: "iridescence-map", without: gloss(film), with: gloss(filmMasked), check: halfChanges(false, 12)},
		{name: "gltf-clearcoat-texture", without: gltfCoat(false), with: gltfCoat(true), check: halfChanges(true, 12)},
		{name: "gltf-vertex-colors", without: painted(false), with: painted(true), check: func(_, with image.Image) error {
			for i, x := range []float64{-0.8, 0.8} {
				l, r := screen(with, x-0.55, 0), screen(with, x+0.55, 0)
				if l[0] < l[1]+60 || r[1] < r[0]+60 {
					return fmt.Errorf("quad %d reads %v on the left and %v on the right, want red and green", i, l, r)
				}
			}
			return nil
		}},
		{name: "gltf-transform-on-emissive", without: mapped(false, false), with: mapped(false, true), check: func(without, with image.Image) error {
			if !reddish(without, -0.5) || reddish(with, -0.5) || !reddish(with, 0.5) {
				return fmt.Errorf("the emissive map does not move by half: left %v, right %v", screen(with, -0.5, 0), screen(with, 0.5, 0))
			}
			return nil
		}},
		{name: "gltf-transform-on-base", without: mapped(false, false), with: mapped(true, false), check: func(without, with image.Image) error {
			if !reddish(with, -0.5) || reddish(with, 0.5) {
				return fmt.Errorf("the emissive map moved with the base colour: left %v, right %v", screen(with, -0.5, 0), screen(with, 0.5, 0))
			}
			if d := luma(screen(with, -0.5, 0)) - luma(screen(without, -0.5, 0)); d < 15 {
				return fmt.Errorf("the base colour map did not move: the left half brightens by %d, want 15", d)
			}
			return nil
		}},
		{name: "model-points-color", without: cloud(nil), with: cloud(scene.FlatMaterial{Color: "#ff0000"}), check: func(_, with image.Image) error {
			b := with.Bounds()
			reds := 0
			for y := b.Min.Y; y < b.Max.Y; y++ {
				for x := b.Min.X; x < b.Max.X; x++ {
					if c := pixel8(with, x, y); c[0] > c[2]+80 {
						reds++
					}
				}
			}
			if reds < 40 {
				return fmt.Errorf("%d red pixels, want 40", reds)
			}
			return nil
		}},
		{name: "attachment-shadow", without: geared(false), with: geared(true), check: changesPixels(400, 25)},
	})
}

// A material map may name a texture the host writes at run time.
func TestScene3DMaterialDataTextureMap(t *testing.T) {
	enc := scene.NewDataTextureEncoder()
	// Red is occlusion: none on the left half, full on the right.
	create, err := enc.Create("e2e/orm", 2, 1, scene.TextureRGBA8Unorm)
	if err != nil {
		t.Fatal(err)
	}
	frames := []string{base64.StdEncoding.EncodeToString(create)}
	write, err := enc.WriteTexture("e2e/orm", 2, 1, scene.TextureRGBA8Unorm, []byte{0, 255, 0, 255, 255, 255, 0, 255}, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	frames = append(frames, base64.StdEncoding.EncodeToString(write))
	list, err := json.Marshal(frames)
	if err != nil {
		t.Fatal(err)
	}
	wall := func(orm string) scene.Props {
		return litScene(1, scene.Vector3{Z: -1}, scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 2, Height: 1.5, Depth: 0.1},
			Material: scene.StandardMaterial{Color: "#808080", Roughness: 1, ORMMap: orm}})
	}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			s := openSettingStudio(t, backend)
			s.mount(t, wall(""))
			without, err := s.settled(t, false, func(image.Image) error { return nil })
			if err != nil {
				t.Fatal(err)
			}
			s.mount(t, wall(scene.DataTextureRef("e2e/orm")))
			s.browser.eval(t, `(async()=>{const h=document.getElementById("setting").__gosxScene3DHandle;for(const b of `+string(list)+`)await h.applyDataTexture(Uint8Array.from(atob(b),c=>c.charCodeAt(0)))})()`, nil)
			// The box maps u from right to left on its front face.
			with, err := s.settled(t, false, func(with image.Image) error { return halfChanges(false, 30)(without, with) })
			s.keep(t, "data-texture-orm-without", without)
			s.keep(t, "data-texture-orm-with", with)
			if err != nil {
				t.Error(err)
			}
		})
	}
}
