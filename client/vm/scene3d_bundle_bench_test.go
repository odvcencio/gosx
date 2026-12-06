//go:build !js || !wasm || !(gosx_runtime_core || gosx_tiny_islands_only || gosx_runtime_collab)

package vm

import (
	"math"
	"strconv"
	"testing"

	rootengine "m31labs.dev/gosx/engine"
	islandprogram "m31labs.dev/gosx/island/program"
)

// scene3DBenchProgram builds n mesh nodes (mix of box + sphere) with literal
// props so buildRenderBundle exercises the full 3D vertex-baking path
// (rotation + spin + camera projection), which is what runs in WASM in-browser.
func scene3DBenchProgram(n int, sphereEvery int, segments int) *rootengine.Program {
	prog := &rootengine.Program{Name: "Scene3DBench"}
	exprs := make([]islandprogram.Expr, 0, n*14)
	nodes := make([]rootengine.Node, 0, n)
	addFloat := func(v string) islandprogram.ExprID {
		id := islandprogram.ExprID(len(exprs))
		exprs = append(exprs, islandprogram.Expr{Op: islandprogram.OpLitFloat, Type: islandprogram.TypeFloat, Value: v})
		return id
	}
	addStr := func(v string) islandprogram.ExprID {
		id := islandprogram.ExprID(len(exprs))
		exprs = append(exprs, islandprogram.Expr{Op: islandprogram.OpLitString, Type: islandprogram.TypeString, Value: v})
		return id
	}
	for i := 0; i < n; i++ {
		isSphere := sphereEvery > 0 && i%sphereEvery == 0
		kind := "box"
		if isSphere {
			kind = "sphere"
		}
		props := map[string]islandprogram.ExprID{
			"kind":      addStr(kind),
			"x":         addFloat(strconv.Itoa((i%16)*2 - 16)),
			"y":         addFloat(strconv.Itoa((i/16)%16 - 8)),
			"z":         addFloat(strconv.Itoa(-(i / 256) - 5)),
			"width":     addFloat("1.0"),
			"height":    addFloat("1.0"),
			"depth":     addFloat("1.0"),
			"radius":    addFloat("0.7"),
			"color":     addStr("#8de1ff"),
			"rotationX": addFloat("0.3"),
			"rotationY": addFloat("0.6"),
			"rotationZ": addFloat("0.1"),
			"spinY":     addFloat("0.5"),
		}
		if isSphere {
			props["segments"] = addFloat(strconv.Itoa(segments))
		}
		nodes = append(nodes, rootengine.Node{Kind: "mesh", Geometry: kind, Props: props})
	}
	prog.Exprs = exprs
	prog.EngineNodes = nodes
	return prog
}

func benchScene3D(b *testing.B, n, sphereEvery, segments int) {
	prog := scene3DBenchProgram(n, sphereEvery, segments)
	rt := NewSceneAdapter(prog, `{}`)
	rt.Reconcile()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = rt.RenderBundle(1280, 720, float64(i)/60)
	}
}

// scene3DMultiMaterialBenchProgram builds n boxes spread across distinctMaterials
// distinct material kinds (varying color/roughness/metalness so each yields a
// unique renderMaterialKey). This is the Win B target: the old dedup ran an
// O(distinctMaterials) reflect.DeepEqual scan per object; the keyed map makes it
// O(1) per object.
func scene3DMultiMaterialBenchProgram(n, distinctMaterials int) *rootengine.Program {
	prog := &rootengine.Program{Name: "Scene3DMultiMaterialBench"}
	exprs := make([]islandprogram.Expr, 0, n*14)
	nodes := make([]rootengine.Node, 0, n)
	addFloat := func(v string) islandprogram.ExprID {
		id := islandprogram.ExprID(len(exprs))
		exprs = append(exprs, islandprogram.Expr{Op: islandprogram.OpLitFloat, Type: islandprogram.TypeFloat, Value: v})
		return id
	}
	addStr := func(v string) islandprogram.ExprID {
		id := islandprogram.ExprID(len(exprs))
		exprs = append(exprs, islandprogram.Expr{Op: islandprogram.OpLitString, Type: islandprogram.TypeString, Value: v})
		return id
	}
	palette := []string{
		"#8de1ff", "#ff8de1", "#e1ff8d", "#8dffe1", "#e18dff", "#ffe18d",
		"#ff5555", "#55ff55", "#5555ff", "#ffaa00", "#00ffaa", "#aa00ff",
	}
	for i := 0; i < n; i++ {
		m := i % distinctMaterials
		color := palette[m%len(palette)]
		props := map[string]islandprogram.ExprID{
			"kind":      addStr("box"),
			"x":         addFloat(strconv.Itoa((i%16)*2 - 16)),
			"y":         addFloat(strconv.Itoa((i/16)%16 - 8)),
			"z":         addFloat(strconv.Itoa(-(i / 256) - 5)),
			"width":     addFloat("1.0"),
			"height":    addFloat("1.0"),
			"depth":     addFloat("1.0"),
			"color":     addStr(color),
			"roughness": addFloat(strconv.FormatFloat(0.1+float64(m)*0.05, 'f', 3, 64)),
			"metalness": addFloat(strconv.FormatFloat(float64(m)*0.03, 'f', 3, 64)),
			"rotationX": addFloat("0.3"),
			"rotationY": addFloat("0.6"),
			"rotationZ": addFloat("0.1"),
			"spinY":     addFloat("0.5"),
		}
		nodes = append(nodes, rootengine.Node{Kind: "mesh", Geometry: "box", Props: props})
	}
	prog.Exprs = exprs
	prog.EngineNodes = nodes
	return prog
}

func benchScene3DMultiMaterial(b *testing.B, n, distinctMaterials int) {
	prog := scene3DMultiMaterialBenchProgram(n, distinctMaterials)
	rt := NewSceneAdapter(prog, `{}`)
	rt.Reconcile()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = rt.RenderBundle(1280, 720, float64(i)/60)
	}
}

// BenchmarkScene3D_1000BoxesMultiMaterial is the Win B target: 1000 boxes across
// 10 distinct materials. The old O(materials) DeepEqual dedup scan dominated; the
// keyed map removes reflect.DeepEqual from the per-object hot path.
func BenchmarkScene3D_1000BoxesMultiMaterial(b *testing.B) {
	benchScene3DMultiMaterial(b, 1000, 10)
}

// BenchmarkScene3D_1000Boxes baking 1000 spinning boxes at 1280x720; this is
// the primary CPU target (per-vertex world position + normal + camera projection).
func BenchmarkScene3D_1000Boxes(b *testing.B) { benchScene3D(b, 1000, 0, 0) }

// BenchmarkScene3D_100Boxes is a smaller spinning-box scene.
func BenchmarkScene3D_100Boxes(b *testing.B) { benchScene3D(b, 100, 0, 0) }

// BenchmarkScene3D_100Spheres bakes 100 high-segment spheres (dense vertex
// count per object, so per-vertex rotation trig dominates).
func BenchmarkScene3D_100Spheres(b *testing.B) { benchScene3D(b, 100, 1, 32) }

// BenchmarkScene3D_500Mixed mixes boxes and spheres.
func BenchmarkScene3D_500Mixed(b *testing.B) { benchScene3D(b, 500, 5, 24) }

// Animated solid geometry shares the same frame transform as the line path,
// but emits positions and explicit normals for every triangle vertex.
func BenchmarkScene3D_12SolidSpheres(b *testing.B) {
	prog := scene3DBenchProgram(12, 1, 16)
	id := islandprogram.ExprID(len(prog.Exprs))
	prog.Exprs = append(prog.Exprs, islandprogram.Expr{Op: islandprogram.OpLitBool, Type: islandprogram.TypeBool, Value: "false"})
	for i := range prog.EngineNodes {
		prog.EngineNodes[i].Props["wireframe"] = id
	}
	rt := NewSceneAdapter(prog, `{}`)
	rt.Reconcile()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		bundle := rt.RenderBundle(1280, 720, float64(i)/60)
		if len(bundle.MeshObjects) != 12 || len(bundle.WorldMeshNormals) == 0 {
			b.Fatal("solid fixture did not emit its mesh streams")
		}
	}
}

// scene3DLitBenchProgram builds n box mesh nodes plus a directional and a point
// light so that sceneLitColorRGBAResolved (Win B) exercises real light color math.
func scene3DLitBenchProgram(n int) *rootengine.Program {
	prog := &rootengine.Program{Name: "Scene3DLitBench"}
	exprs := make([]islandprogram.Expr, 0, n*14+8)
	nodes := make([]rootengine.Node, 0, n+2)
	addFloat := func(v string) islandprogram.ExprID {
		id := islandprogram.ExprID(len(exprs))
		exprs = append(exprs, islandprogram.Expr{Op: islandprogram.OpLitFloat, Type: islandprogram.TypeFloat, Value: v})
		return id
	}
	addStr := func(v string) islandprogram.ExprID {
		id := islandprogram.ExprID(len(exprs))
		exprs = append(exprs, islandprogram.Expr{Op: islandprogram.OpLitString, Type: islandprogram.TypeString, Value: v})
		return id
	}
	// Directional light
	nodes = append(nodes, rootengine.Node{Kind: "light", Props: map[string]islandprogram.ExprID{
		"kind":       addStr("directional"),
		"color":      addStr("#ffffff"),
		"intensity":  addFloat("1.2"),
		"directionX": addFloat("0.5"),
		"directionY": addFloat("-1"),
		"directionZ": addFloat("0.3"),
	}})
	// Point light
	nodes = append(nodes, rootengine.Node{Kind: "light", Props: map[string]islandprogram.ExprID{
		"kind":      addStr("point"),
		"color":     addStr("#ff8844"),
		"intensity": addFloat("2.0"),
		"x":         addFloat("0"),
		"y":         addFloat("4"),
		"z":         addFloat("-5"),
	}})
	for i := 0; i < n; i++ {
		nodes = append(nodes, rootengine.Node{Kind: "mesh", Geometry: "box", Props: map[string]islandprogram.ExprID{
			"kind":      addStr("box"),
			"x":         addFloat(strconv.Itoa((i%16)*2 - 16)),
			"y":         addFloat(strconv.Itoa((i/16)%16 - 8)),
			"z":         addFloat(strconv.Itoa(-(i / 256) - 5)),
			"width":     addFloat("1.0"),
			"height":    addFloat("1.0"),
			"depth":     addFloat("1.0"),
			"color":     addStr("#8de1ff"),
			"rotationX": addFloat("0.3"),
			"rotationY": addFloat("0.6"),
			"rotationZ": addFloat("0.1"),
			"spinY":     addFloat("0.5"),
		}})
	}
	prog.Exprs = exprs
	prog.EngineNodes = nodes
	return prog
}

func benchScene3DLit(b *testing.B, n int) {
	prog := scene3DLitBenchProgram(n)
	rt := NewSceneAdapter(prog, `{}`)
	rt.Reconcile()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = rt.RenderBundle(1280, 720, float64(i)/60)
	}
}

// BenchmarkScene3D_1000BoxesLit is the primary Win B target: 1000 spinning boxes
// with 2 lights, exercising per-vertex lighting with pre-resolved color strings.
func BenchmarkScene3D_1000BoxesLit(b *testing.B) { benchScene3DLit(b, 1000) }

// BenchmarkScene3D_100BoxesLit is a smaller lit scene for quick iteration.
func BenchmarkScene3D_100BoxesLit(b *testing.B) { benchScene3DLit(b, 100) }

// scene3DStaticBenchProgram builds n STATIC boxes (Spin=0, no drift) so the baked
// WORLD positions/normals are camera-independent and identical frame-to-frame.
// This is the target of the per-object world-bake cache: with the camera orbiting
// over static geometry, the world bake is pure waste without the cache.
func scene3DStaticBenchProgram(n int) *rootengine.Program {
	prog := &rootengine.Program{Name: "Scene3DStaticBench"}
	exprs := make([]islandprogram.Expr, 0, n*12)
	nodes := make([]rootengine.Node, 0, n)
	addFloat := func(v string) islandprogram.ExprID {
		id := islandprogram.ExprID(len(exprs))
		exprs = append(exprs, islandprogram.Expr{Op: islandprogram.OpLitFloat, Type: islandprogram.TypeFloat, Value: v})
		return id
	}
	addStr := func(v string) islandprogram.ExprID {
		id := islandprogram.ExprID(len(exprs))
		exprs = append(exprs, islandprogram.Expr{Op: islandprogram.OpLitString, Type: islandprogram.TypeString, Value: v})
		return id
	}
	for i := 0; i < n; i++ {
		props := map[string]islandprogram.ExprID{
			"kind":      addStr("box"),
			"x":         addFloat(strconv.Itoa((i%16)*2 - 16)),
			"y":         addFloat(strconv.Itoa((i/16)%16 - 8)),
			"z":         addFloat(strconv.Itoa(-(i / 256) - 5)),
			"width":     addFloat("1.0"),
			"height":    addFloat("1.0"),
			"depth":     addFloat("1.0"),
			"color":     addStr("#8de1ff"),
			"rotationX": addFloat("0.3"),
			"rotationY": addFloat("0.6"),
			"rotationZ": addFloat("0.1"),
			// No spinY/drift: geometry is static across frames.
		}
		nodes = append(nodes, rootengine.Node{Kind: "mesh", Geometry: "box", Props: props})
	}
	prog.Exprs = exprs
	prog.EngineNodes = nodes
	return prog
}

// BenchmarkScene3D_1000StaticOrbit bakes 1000 STATIC boxes while orbiting ONLY the
// camera between iterations. The world positions/normals are camera-independent, so
// the per-object world-bake cache serves them unchanged and only the camera-dependent
// clip/project runs per frame. The cache lives on the SceneAdapter and persists
// across RenderBundle calls (the same adapter is reused for every iteration).
func BenchmarkScene3D_1000StaticOrbit(b *testing.B) {
	prog := scene3DStaticBenchProgram(1000)
	rt := NewSceneAdapter(prog, `{}`)
	rt.Reconcile()
	// Prime: first call bakes + populates the cache.
	_ = rt.RenderBundle(1280, 720, 0)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		// Orbit ONLY the camera; geometry is unchanged so the cache stays hot.
		// The camera stays pulled back and sweeps a small angle so geometry remains
		// in front of the near plane (stable clip survival), isolating the cache's
		// bake-skip from near-plane clip-count variance.
		angle := float64(i%64) * 0.01
		rt.props["camera"] = map[string]any{
			"x":         math.Sin(angle) * 2,
			"z":         18.0,
			"rotationY": angle,
		}
		_ = rt.RenderBundle(1280, 720, 0)
	}
}
