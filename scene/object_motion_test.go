package scene_test

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"slices"
	"testing"

	"m31labs.dev/gosx/scene"
)

type motionSample struct {
	Object scene.ObjectIR `json:"object"`
	Time   float64        `json:"time"`
	Points []struct {
		Local [3]float64 `json:"local"`
		World [3]float64 `json:"world"`
	} `json:"points"`
}

// motionSamples reads what the browser computes for spinning and floating objects.
// The test of the browser's side is in client/js/scene3d-texture-hash.test.ts.
func motionSamples(t *testing.T) (samples []motionSample) {
	t.Helper()
	data, err := os.ReadFile("../client/js/testdata/object-motion.json")
	if err == nil {
		err = json.Unmarshal(data, &samples)
	}
	if err != nil || len(samples) == 0 {
		t.Fatal(len(samples), err)
	}
	return samples
}

func TestObjectMotionCrossRuntimeFixture(t *testing.T) {
	for _, sample := range motionSamples(t) {
		sample.Object.ID = "m"
		ir := scene.SceneIR{Objects: []scene.ObjectIR{sample.Object}, InstancedMeshes: []scene.InstancedMeshIR{{ID: "batch", ParentNode: "m"}}}
		matrices, err := ir.ParentWorldMatrices(sample.Time)
		if err != nil {
			t.Fatal(err)
		}
		m := matrices["m"]
		for _, point := range sample.Points {
			p := point.Local
			for i, want := range point.World {
				if got := m[i]*p[0] + m[4+i]*p[1] + m[8+i]*p[2] + m[12+i]; math.Abs(got-want) > 1e-12 {
					t.Errorf("%+v at %v: point %v is at %v on axis %d, want %v", sample.Object, sample.Time, p, got, i, want)
				}
			}
		}
	}
}

// TestMovingNodesArePickedWhereTheyAreDrawn sends a ray through points of a moving
// mesh and of what hangs on it, with all three queries.
func TestMovingNodesArePickedWhereTheyAreDrawn(t *testing.T) {
	at, quarter := scene.Vec3(0, 7, 0), scene.Rotate(math.Pi/2, 0, 0) // takes y to z and z to -y
	for _, parent := range []struct {
		name  string
		node  func(...scene.Node) scene.Node
		place func([3]float64) scene.Vector3
	}{
		{"no parent", func(nodes ...scene.Node) scene.Node { return scene.Group{Children: nodes} }, func(p [3]float64) scene.Vector3 { return scene.Vec3(p[0], p[1], p[2]) }},
		{"shifted group", func(nodes ...scene.Node) scene.Node { return scene.Group{Position: at, Children: nodes} }, func(p [3]float64) scene.Vector3 { return scene.Vec3(p[0], p[1]+7, p[2]) }},
		{"turned group", func(nodes ...scene.Node) scene.Node {
			return scene.Group{Position: at, Rotation: quarter, Children: nodes}
		}, func(p [3]float64) scene.Vector3 { return scene.Vec3(p[0], 7-p[2], p[1]) }},
		{"turned mesh", func(nodes ...scene.Node) scene.Node {
			return scene.Mesh{Geometry: scene.SphereGeometry{Radius: 0.001}, Position: at, Rotation: quarter, Children: nodes}
		}, func(p [3]float64) scene.Vector3 { return scene.Vec3(p[0], 7-p[2], p[1]) }},
	} {
		for n, sample := range motionSamples(t) {
			o := sample.Object
			moving := scene.Mesh{
				ID: "arm", Position: scene.Vec3(o.X, o.Y, o.Z), Rotation: scene.Rotate(o.RotationX, o.RotationY, o.RotationZ), Spin: scene.Rotate(o.SpinX, o.SpinY, o.SpinZ),
				Drift: scene.Vec3(o.ShiftX, o.ShiftY, o.ShiftZ), DriftSpeed: o.DriftSpeed, DriftPhase: o.DriftPhase,
			}
			sprite := scene.Sprite{ID: "sprite", Src: "s.png", Position: moving.Position, Shift: moving.Drift, DriftSpeed: o.DriftSpeed, DriftPhase: o.DriftPhase}
			for _, point := range sample.Points {
				t.Run(fmt.Sprintf("%s/%d/%v", parent.name, n, point.Local), func(t *testing.T) {
					local, at := scene.Vec3(point.Local[0], point.Local[1], point.Local[2]), parent.place(point.World)
					small := scene.SphereGeometry{Radius: 0.05}
					arm := moving
					arm.Geometry = scene.BoxGeometry{Width: 0.02 + 2.2*local.X, Height: 0.02 + 2.2*local.Y, Depth: 0.02 + 2.2*local.Z}
					arm.Children = []scene.Node{scene.Mesh{ID: "child", Position: local, Geometry: small}}
					batch := scene.InstancedMesh{ID: "batch", ParentNode: "arm", Count: 1, Positions: []scene.Vector3{local}, Geometry: small}
					nodes, want := []scene.Node{arm}, []string{"arm", "batch", "child"}
					if parent.name == "no parent" && local == (scene.Vector3{}) {
						nodes, want = append(nodes, sprite), append(want, "sprite")
					}
					graph := scene.NewGraph(parent.node(nodes...), batch)
					ray := scene.Ray{Origin: scene.Vec3(at.X-5, at.Y-5, at.Z-5), Direction: scene.Vec3(1, 1, 1)}
					for name, hits := range map[string][]scene.RayHit{
						"walk":        scene.RaycastAll(graph, ray, scene.AtTime(sample.Time)),
						"accelerator": scene.NewSceneAccelerator(graph).Trace(ray, scene.AtTime(sample.Time)).Hits,
					} {
						var ids []string
						for _, hit := range hits {
							if hit.ID != "" { // the turned mesh itself
								ids = append(ids, hit.ID)
							}
						}
						if slices.Sort(ids); !slices.Equal(ids, want) {
							t.Errorf("%s: a ray through the point at %v hits %v, want %v", name, at, ids, want)
						}
					}
					pack, err := scene.PackGraphWithOptions(scene.NewGraph(parent.node(arm)), scene.GPUBVHPackOptions{TimeSeconds: sample.Time})
					if err != nil {
						t.Fatal(err)
					}
					if _, ok := pack.Intersect(ray); !ok {
						t.Errorf("packed triangles: a ray through the point at %v misses", at)
					}
					if got := drawnAt(t, graph.SceneIR(), "child", sample.Time); math.Abs(got.X-at.X)+math.Abs(got.Y-at.Y)+math.Abs(got.Z-at.Z) > 1e-12 {
						t.Errorf("the child is drawn at %v, want %v", got, at)
					}
				})
			}
		}
	}
}

// drawnAt returns where the scene puts the origin of an object that does not move
// by itself.
func drawnAt(t *testing.T, ir scene.SceneIR, id string, seconds float64) scene.Vector3 {
	t.Helper()
	matrices, err := ir.ParentWorldMatrices(seconds)
	if err != nil {
		t.Fatal(err)
	}
	o := ir.Objects[slices.IndexFunc(ir.Objects, func(o scene.ObjectIR) bool { return o.ID == id })]
	p := scene.Vec3(o.X, o.Y, o.Z)
	apply := func(m []float64) {
		p = scene.Vec3(m[0]*p.X+m[4]*p.Y+m[8]*p.Z+m[12], m[1]*p.X+m[5]*p.Y+m[9]*p.Z+m[13], m[2]*p.X+m[6]*p.Y+m[10]*p.Z+m[14])
	}
	if len(o.ParentMatrix) == 16 {
		apply(o.ParentMatrix)
	}
	if m, ok := matrices[o.ParentNode]; ok {
		apply(m[:])
	}
	return p
}

func TestMovingNodesOutOfRangeAreNotPicked(t *testing.T) {
	ball := scene.SphereGeometry{Radius: 1}
	graph := scene.NewGraph(
		scene.Mesh{ID: "spins", Geometry: ball, Spin: scene.Rotate(math.MaxFloat64, 0, 0), Children: []scene.Node{scene.Mesh{ID: "child", Geometry: ball}}},
		scene.Mesh{ID: "floats", Geometry: ball, Drift: scene.Vec3(1, 0, 0), DriftSpeed: math.MaxFloat64},
		scene.Sprite{ID: "sprite", Src: "s.png", Shift: scene.Vec3(1, 0, 0), DriftSpeed: math.MaxFloat64},
	)
	ray := scene.Ray{Origin: scene.Vec3(0, 0, 5), Direction: scene.Vec3(0, 0, -1)}
	if hits := scene.RaycastAll(graph, ray, scene.AtTime(2)); len(hits) != 0 {
		t.Errorf("walk hits %+v", hits)
	}
	accelerator := scene.NewSceneAccelerator(graph)
	if hits := accelerator.Trace(ray, scene.AtTime(2)).Hits; len(hits) != 0 {
		t.Errorf("accelerator hits %+v", hits)
	}
	if hits := accelerator.Trace(ray, scene.AtTime(0)).Hits; len(hits) == 0 {
		t.Error("the accelerator does not recover at a valid time")
	}
	for _, node := range []scene.Node{
		scene.Mesh{Geometry: ball, Spin: scene.Rotate(math.MaxFloat64, 0, 0)},
		scene.Mesh{Geometry: ball, Drift: scene.Vec3(1, 0, 0), DriftSpeed: math.MaxFloat64},
	} {
		pack, err := scene.PackGraphWithOptions(scene.NewGraph(node), scene.GPUBVHPackOptions{TimeSeconds: 2})
		if err != nil {
			t.Fatal(err)
		}
		if hit, ok := pack.Intersect(ray); ok {
			t.Errorf("packed triangles hit %+v", hit)
		}
	}
	panel := scene.HTMLSurface{ID: "panel", Rotation: scene.Rotate(-math.Pi/2, 0, 0), Spin: scene.Rotate(0, 0, math.MaxFloat64), SurfaceWidth: 2, SurfaceHeight: 1}
	if hit, ok := scene.RaycastHTMLSurface(panel, ray, scene.AtTime(2)); ok {
		t.Errorf("the panel is hit: %+v", hit)
	}
}

// TestSharedIDMeansTheLastMesh: as in the browser, for children and for batches.
func TestSharedIDMeansTheLastMesh(t *testing.T) {
	box := scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}
	graph := scene.NewGraph(
		scene.Mesh{ID: "m", Geometry: box, Position: scene.Vec3(-9, 0, 0), Drift: scene.Vec3(0, 0, 1), DriftSpeed: 1},
		scene.Mesh{ID: "m", Geometry: box, Position: scene.Vec3(4, 0, 0), Drift: scene.Vec3(2, 0, 0), Children: []scene.Node{scene.Mesh{ID: "child", Geometry: box}}},
		scene.InstancedMesh{ID: "batch", ParentNode: "m", Count: 1, Positions: []scene.Vector3{{}}, Geometry: box},
	)
	ir := graph.SceneIR()
	if got := drawnAt(t, ir, "child", 1); got != scene.Vec3(6, 0, 0) {
		t.Errorf("the child is at %v, want x 6", got)
	}
	matrices, err := ir.ParentWorldMatrices(1)
	if err != nil {
		t.Fatal(err)
	}
	if x := matrices["m"][12]; x != 6 {
		t.Errorf("the batch is at x %v, want 6", x)
	}
}

func TestBatchTakesTheScaleOfItsModel(t *testing.T) {
	graph := scene.NewGraph(
		scene.Model{ID: "ship", Src: "/ship.glb", Position: scene.Vec3(0, 1, 0), Scale: scene.Vec3(3, 3, 3)},
		scene.InstancedMesh{ID: "batch", ParentNode: "ship", Count: 1, Positions: []scene.Vector3{scene.Vec3(1, 0, 0)}, Geometry: scene.SphereGeometry{Radius: 0.1}},
	)
	hit, ok := scene.RaycastGraph(graph, scene.Ray{Origin: scene.Vec3(3.2, 1, 5), Direction: scene.Vec3(0, 0, -1)})
	if !ok || hit.ID != "batch" {
		t.Errorf("a ray to the instance hits %+v", hit)
	}
}

func TestHTMLSurfacePickingTurnsWithSpin(t *testing.T) {
	panel := scene.HTMLSurface{ID: "panel", Rotation: scene.Rotate(-math.Pi/2, 0, 0), Spin: scene.Rotate(0, math.Pi/2, 0), SurfaceWidth: 2, SurfaceHeight: 1}
	front, side := scene.Ray{Origin: scene.Vec3(0.5, 0, 3), Direction: scene.Vec3(0, 0, -1)}, scene.Ray{Origin: scene.Vec3(3, 0, 0.5), Direction: scene.Vec3(-1, 0, 0)}
	for _, tc := range []struct {
		name string
		ray  scene.Ray
		time float64
		hit  bool
	}{{"front at the start", front, 0, true}, {"front after a quarter turn", front, 1, false}, {"side after a quarter turn", side, 1, true}} {
		if _, ok := scene.RaycastHTMLSurface(panel, tc.ray, scene.AtTime(tc.time)); ok != tc.hit {
			t.Errorf("%s: hit %v, want %v", tc.name, ok, tc.hit)
		}
	}
}
