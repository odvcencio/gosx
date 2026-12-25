//go:build !js || !wasm || !(gosx_runtime_core || gosx_tiny_islands_only || gosx_runtime_collab)

package vm

import (
	"math"
	"testing"

	rootengine "m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/motion"
	"m31labs.dev/gosx/scene"
)

func TestSceneParentMatrixAppliesOutsideLeafLiveMotion(t *testing.T) {
	object := sceneObject{
		X: 1, Y: 2, Z: 3,
		ScaleX: 2, ScaleY: 1, ScaleZ: 1,
		SpinZ:  math.Pi / 2,
		ShiftX: 2,
		ParentMatrix: [16]float64{
			2, 0, 0, 0,
			0, 3, 0, 0,
			0, 0, 4, 0,
			10, 20, 30, 1,
		},
		HasParentMatrix: true,
	}
	got := translatePoint(point3{X: 1}, object, spinQuatForObject(object, 1), clipTRS{}, 1)
	want := point3{X: 16, Y: 32, Z: 42}
	assertPointNear(t, got, want, 1e-12)

	// Changing the live spin changes the leaf-local result, while the same
	// parent remains the outermost affine transform.
	got = translatePoint(point3{X: 1}, object, motion.Quat{W: 1}, clipTRS{}, 0)
	want = point3{X: 20, Y: 26, Z: 42}
	assertPointNear(t, got, want, 1e-12)
}

func TestSceneParentMatrixUsesInverseTransposeForNormals(t *testing.T) {
	object := sceneObject{
		Kind: "box", Width: 2, Height: 2, Depth: 2,
		ParentMatrix: [16]float64{
			2, 0, 0, 0,
			1, 3, 0, 0,
			0, 0, -4, 0,
			0, 0, 0, 1,
		},
		HasParentMatrix: true,
	}
	got := sceneObjectWorldNormal(object, point3{X: 1}, motion.Quat{W: 1}, clipTRS{})
	want := point3{X: 3 / math.Sqrt(10), Y: -1 / math.Sqrt(10)}
	assertPointNear(t, got, want, 1e-12)
	if math.Abs(math.Sqrt(dotPoint3(got, got))-1) > 1e-12 {
		t.Fatalf("normal is not unit length: %#v", got)
	}
}

func TestSceneParentMatrixResolverCopiesAndRejectsInvalidValues(t *testing.T) {
	values := make([]any, 16)
	for index := range values {
		values[index] = float64(0)
	}
	values[0], values[5], values[10], values[15] = 1.0, 1.0, 1.0, 1.0
	matrix, ok := sceneParentMatrixFromAny(values)
	if !ok || matrix[0] != 1 || matrix[15] != 1 {
		t.Fatalf("valid matrix rejected: %#v, %v", matrix, ok)
	}
	values[0] = 9.0
	if matrix[0] != 1 {
		t.Fatal("resolved parent matrix aliases caller-owned values")
	}
	values[0] = math.NaN()
	if _, ok := sceneParentMatrixFromAny(values); ok {
		t.Fatal("NaN parent matrix accepted")
	}
	if _, ok := sceneParentMatrixFromAny(values[:15]); ok {
		t.Fatal("15-value parent matrix accepted")
	}
	values[0] = "1"
	if _, ok := sceneParentMatrixFromAny(values); ok {
		t.Fatal("numeric string in parent matrix accepted")
	}
	values[0] = 1.0
	values[3] = 1.0
	if _, ok := sceneParentMatrixFromAny(values); ok {
		t.Fatal("non-affine bottom row accepted")
	}
	values[3] = 0.0
	values[4], values[5], values[6] = values[0], values[1], values[2]
	if _, ok := sceneParentMatrixFromAny(values); ok {
		t.Fatal("singular parent matrix accepted")
	}

	const nearMax = 9e307
	for name, valid := range map[string][]float64{
		"uniform large":           {1e150, 0, 0, 0, 0, 1e150, 0, 0, 0, 0, 1e150, 0, 0, 0, 0, 1},
		"uniform small":           {1e-150, 0, 0, 0, 0, 1e-150, 0, 0, 0, 0, 1e-150, 0, 0, 0, 0, 1},
		"sheared reflected large": {-2e150, 0, 0, 0, 1e150, 3e150, 0, 0, 0, 0, 4e150, 0, 5, 6, 7, 1},
		"sheared reflected small": {-2e-150, 0, 0, 0, 1e-150, 3e-150, 0, 0, 0, 0, 4e-150, 0, 5, 6, 7, 1},
		"near max finite":         {nearMax, -nearMax, 0, 0, nearMax, nearMax, 0, 0, 0, 0, nearMax, 0, 0, 0, 0, 1},
		"anisotropic tiny":        {1e-297, 0, 0, 0, 0, 2e-303, 0, 0, 0, 0, 2e-303, 0, 0, 0, 0, 1},
		"anisotropic tiny shear":  {1e-297, 0, 0, 0, 5e-298, 2e-303, 0, 0, -4e-298, 1e-303, 2e-303, 0, 0, 0, 0, 1},
		"transposed tiny shear":   {1e-297, 5e-298, -4e-298, 0, 0, 2e-303, 1e-303, 0, 0, 0, 2e-303, 0, 0, 0, 0, 1},
		"reflected tiny shear":    {-1e-297, 0, 0, 0, 5e-298, 2e-303, 0, 0, -4e-298, 1e-303, 2e-303, 0, 0, 0, 0, 1},
		"just above threshold":    {1e-297, 0, 0, 0, 0, 1e-303, 0, 0, 0, 0, 1.000001e-303, 0, 0, 0, 0, 1},
	} {
		t.Run(name, func(t *testing.T) {
			if _, ok := sceneParentMatrixFromAny(valid); !ok {
				t.Fatal("valid affine parent matrix rejected")
			}
		})
	}
	for name, invalid := range map[string][]float64{
		"below determinant threshold":  {1e-297, 0, 0, 0, 0, 1e-303, 0, 0, 0, 0, 0.999999e-303, 0, 0, 0, 0, 1},
		"inverse coefficient overflow": {1e-308, 0, 0, 0, 0, 1e-308, 0, 0, 0, 0, 2e-320, 0, 0, 0, 0, 1},
	} {
		t.Run(name, func(t *testing.T) {
			if _, ok := sceneParentMatrixFromAny(invalid); ok {
				t.Fatal("invalid affine parent matrix accepted")
			}
		})
	}
}

func TestReflectedParentBakeKeepsAuthoredFrontFaceAndNormal(t *testing.T) {
	matrix := []any{
		-2.0, 0.0, 0.0, 0.0,
		1.0, 3.0, 0.0, 0.0,
		0.0, 0.0, 1.0, 0.0,
		0.0, 0.0, 0.0, 1.0,
	}
	node := resolvedNode{Kind: "mesh", Props: map[string]any{
		"id": "reflected", "geometry": "box", "width": 2.0, "height": 2.0, "depth": 2.0,
		"parentMatrix": matrix, "wireframe": false,
	}}
	bundle := buildRenderBundle(map[string]any{}, []resolvedNode{node}, 320, 240, 0, newSpinScratch())
	if len(bundle.MeshObjects) != 1 || len(bundle.WorldMeshPositions) < 9 || len(bundle.WorldMeshNormals) < 3 {
		t.Fatalf("reflected mesh was not baked: %#v", bundle.MeshObjects)
	}
	p := func(vertex int) point3 {
		base := vertex * 3
		return point3{X: bundle.WorldMeshPositions[base], Y: bundle.WorldMeshPositions[base+1], Z: bundle.WorldMeshPositions[base+2]}
	}
	p0, p1, p2 := p(0), p(1), p(2)
	e1 := point3{X: p1.X - p0.X, Y: p1.Y - p0.Y, Z: p1.Z - p0.Z}
	e2 := point3{X: p2.X - p0.X, Y: p2.Y - p0.Y, Z: p2.Z - p0.Z}
	face := normalizePoint3(point3{
		X: e1.Y*e2.Z - e1.Z*e2.Y,
		Y: e1.Z*e2.X - e1.X*e2.Z,
		Z: e1.X*e2.Y - e1.Y*e2.X,
	})
	normal := point3{X: bundle.WorldMeshNormals[0], Y: bundle.WorldMeshNormals[1], Z: bundle.WorldMeshNormals[2]}
	if dotPoint3(face, normal) < 0.999 {
		t.Fatalf("reflected triangle winding and inverse-transpose normal disagree: face=%#v normal=%#v", face, normal)
	}
}

func assertPointNear(t *testing.T, got, want point3, tolerance float64) {
	t.Helper()
	if math.Abs(got.X-want.X) > tolerance || math.Abs(got.Y-want.Y) > tolerance || math.Abs(got.Z-want.Z) > tolerance {
		t.Fatalf("point = %#v, want %#v", got, want)
	}
}

func TestGroupSpinSharedBundleDoesNotBakeAnimatedParent(t *testing.T) {
	props := map[string]any{"scene": map[string]any{"groups": []any{map[string]any{"id": "rotor", "spinZ": math.Pi / 2}}}}
	nodes := []resolvedNode{{Kind: "mesh", Geometry: "box", Props: map[string]any{"id": "blade", "parentNode": "rotor", "x": 2.0, "width": 0.4, "height": 0.4, "depth": 0.4, "wireframe": false}}}
	store := &worldBakeStore{cache: map[int]*objectWorldBake{}, gen: []uint64{0}}
	for _, seconds := range []float64{0, 1, 2, 3, 4, .5} {
		bundle := buildRenderBundleCached(props, nodes, 640, 480, seconds, newSpinScratch(), store)
		if len(bundle.Diagnostics) > 0 {
			t.Fatalf("unexpected diagnostics: %v", bundle.Diagnostics)
		}
		object := bundleObjectByID(t, bundle.MeshObjects, "blade")
		center := point3{X: (object.Bounds.MinX + object.Bounds.MaxX) / 2, Y: (object.Bounds.MinY + object.Bounds.MaxY) / 2, Z: (object.Bounds.MinZ + object.Bounds.MaxZ) / 2}
		assertPointNear(t, center, point3{X: 2 * math.Cos(seconds*math.Pi/2), Y: 2 * math.Sin(seconds*math.Pi/2)}, 1e-12)
	}
	if len(store.cache) != 0 {
		t.Fatal("animated parent entered the static world cache")
	}
	if nodes[0].Props["parentMatrix"] != nil {
		t.Fatal("rendering modified the authored node")
	}
}

// A lamp or a sprite on a spinning mesh is authored in the world, and moves only
// by what the mesh has moved since. A free sprite stands where both belong.
func TestNodesOnAMeshArePlacedOnce(t *testing.T) {
	for _, seconds := range []float64{0, 1, 2} {
		angle := 0.5 + seconds*math.Pi/2
		place := scene.Vec3(5+2*math.Cos(angle), 2*math.Sin(angle), 0)
		props := scene.Props{Graph: scene.NewGraph(scene.Sprite{ID: "free", Src: "/flame.png", Position: place}, scene.Mesh{
			ID: "post", Position: scene.Vec3(5, 0, 0), Rotation: scene.Rotate(0, 0, 0.5), Spin: scene.Euler{Z: math.Pi / 2},
			Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: scene.FlatMaterial{Color: "#ffffff"},
			Children: []scene.Node{
				scene.PointLight{ID: "lamp", Position: scene.Vec3(2, 0, 0), Intensity: 1},
				scene.Sprite{ID: "flame", Src: "/flame.png", Position: scene.Vec3(2, 0, 0)},
			},
		})}.LegacyProps()
		bundle := buildRenderBundle(props, nil, 320, 240, seconds, newSpinScratch())
		if len(bundle.Diagnostics) > 0 || len(bundle.Lights) != 1 || len(bundle.Sprites) != 2 {
			t.Fatalf("lights = %v, sprites = %v, diagnostics = %v", bundle.Lights, bundle.Sprites, bundle.Diagnostics)
		}
		light := bundle.Lights[0]
		assertPointNear(t, point3{X: light.X, Y: light.Y, Z: light.Z}, point3{X: place.X, Y: place.Y, Z: place.Z}, 1e-12)
		a, b := bundle.Sprites[0].Position, bundle.Sprites[1].Position
		assertPointNear(t, point3{X: a.X, Y: a.Y}, point3{X: b.X, Y: b.Y}, 1e-9)
	}
}

// The children of a floating mesh float with it, in the frame of its parent.
func TestNodesFloatWithTheirMesh(t *testing.T) {
	post := scene.Mesh{ID: "post", Position: scene.Vec3(5, 0, 0), Drift: scene.Vec3(1, 2, 3), DriftSpeed: 0.7, DriftPhase: 0.3,
		Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: scene.FlatMaterial{Color: "#ffffff"},
		Children: []scene.Node{scene.PointLight{ID: "lamp", Position: scene.Vec3(0, 2, 0), Intensity: 1}},
	}
	props := scene.Props{Graph: scene.NewGraph(scene.Group{Position: scene.Vec3(0, 0, 10), Rotation: scene.Rotate(0, 0, math.Pi/2), Children: []scene.Node{post}})}.LegacyProps()
	records := props["scene"].(map[string]any)
	object := records["objects"].([]map[string]any)[0]
	bare := map[string]any{"scene": map[string]any{"groups": records["groups"], "lights": records["lights"]}}
	for _, seconds := range []float64{0, 1, 4} {
		angle := 0.3 + 0.7*seconds
		x, y, z := 5+math.Cos(angle), 2+2*math.Sin(angle*0.82+0.3*0.35), 3*math.Sin(angle)
		for name, bundle := range map[string]rootengine.RenderBundle{
			"mesh in the scene": buildRenderBundle(props, nil, 320, 240, seconds, newSpinScratch()),
			"mesh as a node":    buildRenderBundle(bare, []resolvedNode{{Kind: "mesh", Props: object}}, 320, 240, seconds, newSpinScratch()),
		} {
			if len(bundle.Diagnostics) > 0 || len(bundle.Lights) != 1 {
				t.Fatalf("%s: lights = %v, diagnostics = %v", name, bundle.Lights, bundle.Diagnostics)
			}
			light := bundle.Lights[0]
			assertPointNear(t, point3{X: light.X, Y: light.Y, Z: light.Z}, point3{X: -y, Y: x, Z: 10 + z}, 1e-12)
		}
	}
}
