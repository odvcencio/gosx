package bundle

import (
	"bytes"
	"math"
	"slices"
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

// cubeVertices returns the triangles of the built-in unit cube as authored data.
func cubeVertices() *engine.RenderMeshVertices {
	geo := primitiveForParams(primitiveParams{Kind: "cube", Size: 1})
	wide := func(in []float32) []float64 {
		out := make([]float64, len(in))
		for i, v := range in {
			out[i] = float64(v)
		}
		return out
	}
	return &engine.RenderMeshVertices{Positions: wide(geo.positions), Normals: wide(geo.normals), UVs: wide(geo.uvs)}
}

func vertexScene(mesh engine.RenderInstancedMesh) engine.RenderBundle {
	mesh.ID, mesh.CastShadow, mesh.ReceiveShadow = "probe", true, true
	if mesh.InstanceCount == 0 {
		mesh.InstanceCount, mesh.Transforms = 1, scaledTransform(1, 0, 0.6, 0)
	}
	return engine.RenderBundle{
		Background:  "#000000",
		Camera:      engine.RenderCamera{Y: 1.5, Z: 4, RotationX: 0.3, FOV: 0.9, Near: 0.1, Far: 20},
		Environment: engine.RenderEnvironment{AmbientColor: "#ffffff", AmbientIntensity: 0.3},
		Lights:      []engine.RenderLight{{ID: "sun", Kind: "directional", Color: "#ffffff", Intensity: 2, DirectionX: -0.4, DirectionY: -1, DirectionZ: -0.3, CastShadow: true}},
		Materials:   []engine.RenderMaterial{{Kind: "standard", Color: "#ff8060", Roughness: 0.7}},
		InstancedMeshes: []engine.RenderInstancedMesh{mesh, {
			ID: "floor", Kind: "plane", Width: 6, Height: 6, InstanceCount: 1, Transforms: scaledTransform(1, 0, 0, 0), ReceiveShadow: true,
		}},
	}
}

func newVertexRenderer(t *testing.T) (*Renderer, func(engine.RenderBundle) []byte) {
	t.Helper()
	device, surface := headless.New(96, 72)
	r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.Destroy)
	return r, func(b engine.RenderBundle) []byte {
		t.Helper()
		if err := r.Frame(b, 96, 72, 0); err != nil {
			t.Fatal(err)
		}
		return bytes.Clone(device.Framebuffer().Pix)
	}
}

// TestAuthoredVerticesDrawLikeTheBuiltInShape compares whole pictures, so it
// covers lighting, shadows and texture coordinates at once.
func TestAuthoredVerticesDrawLikeTheBuiltInShape(t *testing.T) {
	_, frame := newVertexRenderer(t)
	want := frame(vertexScene(engine.RenderInstancedMesh{Kind: "cube", Size: 1}))
	flat := cubeVertices()

	indexed := cubeVertices()
	for i := range len(indexed.Positions) / 3 {
		indexed.Indices = append(indexed.Indices, uint32(i))
	}
	// A vertex that no triangle uses must not matter.
	indexed.Positions = append(indexed.Positions, 0, 0, 0)
	indexed.Normals = append(indexed.Normals, 0, 1, 0)

	noNormals := cubeVertices()
	noNormals.Normals = nil
	for name, vertices := range map[string]*engine.RenderMeshVertices{"flat": flat, "indexed": indexed, "computed normals": noNormals} {
		if got := frame(vertexScene(engine.RenderInstancedMesh{Kind: "gltf-mesh", Vertices: vertices})); !bytes.Equal(got, want) {
			t.Errorf("%s: the picture differs from the built-in cube", name)
		}
	}
	if bytes.Equal(want, frame(vertexScene(engine.RenderInstancedMesh{Kind: "none"}))) {
		t.Fatal("the cube is not in the picture")
	}
}

// TestAuthoredVerticesFollowTheData changes one slot from frame to frame and
// checks that nothing of the earlier geometry stays, on the GPU or in the cache.
func TestAuthoredVerticesFollowTheData(t *testing.T) {
	r, frame := newVertexRenderer(t)
	bigger := cubeVertices()
	for i := range bigger.Positions {
		bigger.Positions[i] *= 1.5
	}
	cube, big := engine.RenderInstancedMesh{Vertices: cubeVertices()}, engine.RenderInstancedMesh{Vertices: bigger}
	first := frame(vertexScene(cube))
	if bytes.Equal(first, frame(vertexScene(big))) {
		t.Error("new vertices do not change the picture")
	}
	frame(vertexScene(engine.RenderInstancedMesh{Kind: "cube", Size: 2}))
	if len(r.meshVerticesCache) != 0 {
		t.Errorf("%d unused geometries stay on the GPU", len(r.meshVerticesCache))
	}
	damaged := engine.RenderInstancedMesh{Vertices: &engine.RenderMeshVertices{Positions: []float64{0, 0, 0, 1, 0, 0, 0, 1, math.NaN()}}}
	frame(vertexScene(damaged))
	// The same pointer returns after its upload was freed.
	if !bytes.Equal(first, frame(vertexScene(cube))) {
		t.Error("the first geometry draws differently the second time")
	}

	// A caller that rebuilds equal data every frame uploads once.
	for _, held := range r.meshVerticesCache {
		frame(vertexScene(engine.RenderInstancedMesh{Vertices: cubeVertices()}))
		if len(r.meshVerticesCache) != 1 || r.meshVerticesCache[held.hash] != held {
			t.Error("equal data was uploaded again")
		}
	}

	// A frame without the mesh frees its geometry, and a later frame draws it.
	empty := vertexScene(cube)
	empty.InstancedMeshes = empty.InstancedMeshes[1:]
	frame(empty)
	if !bytes.Equal(first, frame(vertexScene(cube))) {
		t.Error("the mesh does not come back after a frame without it")
	}
}

func TestStaticShadowFollowsAuthoredVertices(t *testing.T) {
	_, frame := newVertexRenderer(t)
	shot := func(scale float64) []byte {
		v := cubeVertices()
		for i := range v.Positions {
			v.Positions[i] *= scale
		}
		b := vertexScene(engine.RenderInstancedMesh{Vertices: v})
		b.InstancedMeshes[0].StaticShadow = true
		return frame(b)
	}
	small := shot(0.5)
	shot(1.2)
	if !bytes.Equal(small, shot(0.5)) {
		t.Error("the static shadow keeps the shape of the earlier vertices")
	}
}

// TestAuthoredVerticesAwayFromTheOrigin holds the cull sphere, the click ray and
// the draw order to geometry whose origin is far outside the mesh.
func TestAuthoredVerticesAwayFromTheOrigin(t *testing.T) {
	_, frame := newVertexRenderer(t)
	want := frame(vertexScene(engine.RenderInstancedMesh{Kind: "cube", Size: 1}))
	moved := cubeVertices()
	for i := 0; i < len(moved.Positions); i += 3 {
		moved.Positions[i] += 40
	}
	mesh := engine.RenderInstancedMesh{Vertices: moved, InstanceCount: 1, Transforms: scaledTransform(1, -40, 0.6, 0)}
	if !bytes.Equal(want, frame(vertexScene(mesh))) {
		t.Error("a mesh far from its origin draws differently")
	}
	targets := &pickTargets{ray: pickRay{origin: [3]float32{0, 0.6, 5}, dir: [3]float32{0, 0, -1}}}
	collectPickHits(targets, new(vertexScene(mesh)), []uint32{1, 0}, nil, nil)
	hit, ok := targets.hits[1]
	if !ok || math.Abs(float64(hit.LocalPosition[0]-40)) > 1e-4 || math.Abs(float64(hit.WorldPosition[2]-0.5)) > 1e-4 {
		t.Errorf("click = %+v, want the front of the cube at local x 40", hit)
	}
	_, center := meshVerticesBounds(meshVerticesGeometry(moved).positions)
	sideways := mat4Identity()
	sideways[2] = 1 // depth grows with x
	if depth := transformsDepth(sideways, mesh.Transforms, center); center[0] != 40 || math.Abs(depth) > 1e-9 {
		t.Errorf("center %v at depth %v, want x 40 at depth 0", center, depth)
	}
}

func TestDamagedVerticesAreReportedNotDrawn(t *testing.T) {
	_, frame := newVertexRenderer(t)
	none := frame(vertexScene(engine.RenderInstancedMesh{Kind: "none"}))
	triangle := []float64{0, 0, 0, 1, 0, 0, 0, 1, 0}
	for name, vertices := range map[string]*engine.RenderMeshVertices{
		"empty":           {},
		"two vertices":    {Positions: triangle[:6]},
		"index too large": {Positions: triangle, Indices: []uint32{0, 1, 3}},
		"broken triangle": {Positions: triangle, Indices: []uint32{0, 1}},
		"infinite":        {Positions: append([]float64{math.Inf(1)}, triangle[1:]...)},
	} {
		b := vertexScene(engine.RenderInstancedMesh{Kind: "cube", Size: 1, Vertices: vertices})
		if !bytes.Equal(none, frame(b)) {
			t.Errorf("%s: something was drawn", name)
		}
		notes := UnsupportedDiagnostics(b)
		if len(notes) != 1 || notes[0].Code != "scene.native.unsupported_geometry" || notes[0].Target != "probe" {
			t.Errorf("%s: diagnostics = %+v", name, notes)
		}
	}
}

// TestVertexColorsReachTheirVertices: indices spread the colors, a negative number
// counts as zero, colors that do not cover every vertex tint nothing, and a change of
// color alone makes a new upload.
func TestVertexColorsReachTheirVertices(t *testing.T) {
	mesh := func(colors ...float64) *engine.RenderMeshVertices {
		return &engine.RenderMeshVertices{Positions: []float64{0, 0, 0, 1, 0, 0, 0, 1, 0}, Indices: []uint32{2, 0, 1}, Colors: colors}
	}
	tinted := mesh(1, 0, 0, 0.25, 0, 1, 0, 0.5, 0, 0, -1, 2)
	if got, want := vertexColorStream(meshVerticesGeometry(tinted), true), []float32{0, 0, 0, 2, 1, 0, 0, 0.25, 0, 1, 0, 0.5}; !slices.Equal(got, want) {
		t.Errorf("colors %v, want %v", got, want)
	}
	half := mesh(0.5, 0.5, 0.5, 0.5, 1, 1, 1, 1, 0, 0, 0, 0)
	if got := vertexColorStream(meshVerticesGeometry(half), false)[4:8]; math.Abs(float64(got[0])-0.7354) > 1e-3 || got[3] != 0.5 {
		t.Errorf("among sRGB colors, half red with half opacity is %v, want 0.7354 and 0.5", got)
	}
	for _, plain := range []*engine.RenderMeshVertices{mesh(), mesh(1, 0, 0, 1)} {
		if got, want := vertexColorStream(meshVerticesGeometry(plain), true), []float32{1, 1, 1, noTint, 1, 1, 1, noTint, 1, 1, 1, noTint}; !slices.Equal(got, want) {
			t.Errorf("without colors the stream is %v, want %v", got, want)
		}
	}
	if meshVerticesHash(tinted) == meshVerticesHash(mesh()) {
		t.Error("a mesh with colors shares the upload of one without")
	}
}
