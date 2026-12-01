package docs

import (
	"encoding/json"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestFibonacciSpherePoints_Count verifies the helper returns exactly n
// points, or nil/empty for non-positive n.
func TestFibonacciSpherePoints_Count(t *testing.T) {
	cases := []int{0, -3, 1, 2, 5, 100}
	for _, n := range cases {
		points := fibonacciSpherePoints(n, 4.5)
		want := n
		if n <= 0 {
			want = 0
		}
		if len(points) != want {
			t.Errorf("fibonacciSpherePoints(%d, 4.5) len = %d, want %d", n, len(points), want)
		}
	}
}

// TestFibonacciSpherePoints_OnSphereSurface verifies every returned point
// lies (within floating point tolerance) on the surface of the requested
// sphere radius — i.e. the distribution is a shell, not a solid ball.
func TestFibonacciSpherePoints_OnSphereSurface(t *testing.T) {
	const radius = 4.5
	const n = 100
	points := fibonacciSpherePoints(n, radius)
	if len(points) != n {
		t.Fatalf("len(points) = %d, want %d", len(points), n)
	}
	const tolerance = 1e-6
	for i, p := range points {
		dist := math.Sqrt(p.X*p.X + p.Y*p.Y + p.Z*p.Z)
		if math.Abs(dist-radius) > tolerance {
			t.Errorf("point %d distance from origin = %v, want %v (+/- %v)", i, dist, radius, tolerance)
		}
	}
}

// TestFibonacciSpherePoints_Spread verifies the points are not degenerate
// (all identical or collinear) — a cheap smoke test that the golden-angle
// spiral is actually spreading points around the sphere rather than
// clustering them.
func TestFibonacciSpherePoints_Spread(t *testing.T) {
	points := fibonacciSpherePoints(100, 4.5)
	seen := map[[3]float64]bool{}
	for _, p := range points {
		key := [3]float64{
			math.Round(p.X*1e6) / 1e6,
			math.Round(p.Y*1e6) / 1e6,
			math.Round(p.Z*1e6) / 1e6,
		}
		if seen[key] {
			t.Fatalf("duplicate point found at %v; distribution is degenerate", key)
		}
		seen[key] = true
	}

	minY, maxY := math.Inf(1), math.Inf(-1)
	for _, p := range points {
		if p.Y < minY {
			minY = p.Y
		}
		if p.Y > maxY {
			maxY = p.Y
		}
	}
	// The lattice should span close to the full [-radius, radius] range on Y.
	const radius = 4.5
	if maxY-minY < radius*1.5 {
		t.Errorf("Y spread = %v, want at least %v (points look clustered)", maxY-minY, radius*1.5)
	}
}

// TestFibonacciSpherePoints_SinglePoint verifies the n=1 edge case returns
// a single point on the +Z pole rather than dividing by zero.
func TestFibonacciSpherePoints_SinglePoint(t *testing.T) {
	points := fibonacciSpherePoints(1, 4.5)
	if len(points) != 1 {
		t.Fatalf("len(points) = %d, want 1", len(points))
	}
	if points[0].X != 0 || points[0].Y != 0 || points[0].Z != 4.5 {
		t.Errorf("single point = %+v, want {0 0 4.5}", points[0])
	}
}

// TestBenchScene_Dispatch verifies every known workload name reaches its
// dedicated scene builder (rather than silently falling back to "mixed"),
// and that unknown names do fall back to "mixed" as documented.
func TestBenchScene_Dispatch(t *testing.T) {
	cases := []struct {
		workload  string
		wantNodes int
	}{
		{"static", len(BenchStaticScene().Graph.Nodes)},
		{"pbr-heavy", len(BenchPBRHeavyScene().Graph.Nodes)},
		{"pbr-lobes", len(BenchPBRLobesScene().Graph.Nodes)},
		{"volumetrics", len(BenchVolumetricsScene().Graph.Nodes)},
		{"thick-lines", len(BenchThickLinesScene().Graph.Nodes)},
		{"particles", len(BenchParticlesScene().Graph.Nodes)},
		{"mesh-swarm", len(BenchMeshSwarmScene().Graph.Nodes)},
		{"particles-storm", len(BenchParticlesStormScene().Graph.Nodes)},
		{"gpu-driven", len(BenchGPUDrivenScene().Graph.Nodes)},
		{"instanced-classic", len(BenchInstancedClassicScene().Graph.Nodes)},
		{"crowd", len(BenchCrowdScene().Graph.Nodes)},
		{"terrain", len(BenchTerrainScene().Graph.Nodes)},
		{"image-quality", len(BenchImageQualityScene().Graph.Nodes)},
		{"daylight-interior", len(benchDaylightScene().Graph.Nodes)},
		{"mixed", len(BenchMixedScene().Graph.Nodes)},
		{"", len(BenchMixedScene().Graph.Nodes)},
		{"not-a-real-workload", len(BenchMixedScene().Graph.Nodes)},
	}
	for _, tc := range cases {
		got := BenchScene(tc.workload)
		if len(got.Graph.Nodes) != tc.wantNodes {
			t.Errorf("BenchScene(%q) node count = %d, want %d", tc.workload, len(got.Graph.Nodes), tc.wantNodes)
		}
	}
}

func TestBenchMixedSceneHasThirtyThickLineSegments(t *testing.T) {
	segments := 0
	for _, node := range BenchMixedScene().Graph.Nodes {
		mesh, ok := node.(scene.Mesh)
		if !ok {
			continue
		}
		lines, ok := mesh.Geometry.(scene.LinesGeometry)
		if ok {
			segments += len(lines.Segments)
		}
	}
	if segments != 30 {
		t.Fatalf("mixed workload has %d thick-line segments, want 30", segments)
	}
}

// TestBenchMeshSwarmScene_HeavierThanPBRHeavy is a guardrail that the swarm
// workload actually stays meaningfully heavier (by node count) than the
// existing pbr-heavy baseline, since that separation is the entire point
// of the workload.
func TestBenchMeshSwarmScene_HeavierThanPBRHeavy(t *testing.T) {
	heavy := len(BenchPBRHeavyScene().Graph.Nodes)
	swarm := len(BenchMeshSwarmScene().Graph.Nodes)
	if swarm <= heavy {
		t.Errorf("BenchMeshSwarmScene node count (%d) should exceed BenchPBRHeavyScene (%d)", swarm, heavy)
	}
}

// TestBenchParticlesStormScene_HeavierThanParticles is a guardrail that the
// storm workload actually requests more particles than the baseline
// particles workload.
func TestBenchParticlesStormScene_HeavierThanParticles(t *testing.T) {
	base := BenchParticlesScene()
	storm := BenchParticlesStormScene()
	baseCount := computeParticlesCount(t, base)
	stormCount := computeParticlesCount(t, storm)
	if stormCount <= baseCount {
		t.Errorf("particles-storm Count (%d) should exceed particles Count (%d)", stormCount, baseCount)
	}
}

// computeParticlesCount extracts the ComputeParticles.Count from the first
// matching node in a scene graph, failing the test if none is found.
func computeParticlesCount(t *testing.T, props scene.Props) int {
	t.Helper()
	for _, node := range props.Graph.Nodes {
		if cp, ok := node.(scene.ComputeParticles); ok {
			return cp.Count
		}
	}
	t.Fatal("no scene.ComputeParticles node found in graph")
	return 0
}

// TestBenchGPUDrivenScene_PairsWithClassic proves the two city workloads draw
// the same scene and differ only in the GPU-driven mode, so comparing their
// frame times measures the mode and nothing else.
func TestBenchGPUDrivenScene_PairsWithClassic(t *testing.T) {
	driven := BenchGPUDrivenScene()
	classic := BenchInstancedClassicScene()
	if driven.GPUDriven == nil || !driven.GPUDriven.Occlusion {
		t.Fatalf("gpu-driven workload GPUDriven = %#v, want occlusion on", driven.GPUDriven)
	}
	if classic.GPUDriven != nil {
		t.Fatalf("instanced-classic workload must not set GPUDriven, got %#v", classic.GPUDriven)
	}
	drivenIR := driven.SceneIR()
	classicIR := classic.SceneIR()
	if len(drivenIR.InstancedMeshes) != benchCityBatches+1 || len(classicIR.InstancedMeshes) != len(drivenIR.InstancedMeshes) {
		t.Fatalf("instanced batches = %d / %d, want %d", len(drivenIR.InstancedMeshes), len(classicIR.InstancedMeshes), benchCityBatches+1)
	}
	instances := 0
	for _, mesh := range drivenIR.InstancedMeshes {
		instances += mesh.Count
	}
	if want := benchCityBatches*benchCityPerBatch + benchCityTowers; instances != want {
		t.Fatalf("instances = %d, want %d", instances, want)
	}
	drivenIR.GPUDriven = nil
	if !sceneRecordsEqual(t, drivenIR, classicIR) {
		t.Fatal("the two city workloads differ in more than the GPU-driven mode")
	}
}

func sceneRecordsEqual(t *testing.T, a, b scene.SceneIR) bool {
	t.Helper()
	left, err := json.Marshal(a)
	if err != nil {
		t.Fatal(err)
	}
	right, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	return string(left) == string(right)
}

// TestBenchCrowdSceneStaysBelowTheCullingLimit keeps the stadium well under
// 10,000 fans, where GPU-driven crowd culling is known to lose the Metal
// device (GoSX #829), and checks the scene lowers without error.
func TestBenchCrowdSceneStaysBelowTheCullingLimit(t *testing.T) {
	props := BenchCrowdScene()
	crowds := props.Environment.Crowds
	if len(crowds) != 1 {
		t.Fatalf("crowds = %d, want 1", len(crowds))
	}
	layout, err := crowds[0].Layout()
	if err != nil {
		t.Fatalf("crowd layout: %v", err)
	}
	if n := len(layout.Seats); n < 1000 || n > benchCrowdSeatCeiling {
		t.Fatalf("seats = %d, want between 1000 and %d", n, benchCrowdSeatCeiling)
	}
	if _, err := json.Marshal(props.SceneIR()); err != nil {
		t.Fatalf("lower crowd scene: %v", err)
	}
}

// TestBenchTerrainSceneLowersTerrainAndScatter proves the terrain workload
// carries a terrain, a wind field and scatter batches, and that the scatter
// stays on its distance bands.
func TestBenchTerrainSceneLowersTerrainAndScatter(t *testing.T) {
	props := BenchTerrainScene()
	if props.Environment.Terrain == nil || props.Environment.Wind == nil {
		t.Fatalf("terrain workload needs Environment.Terrain and Wind, got %#v", props.Environment)
	}
	ir := props.SceneIR()
	if len(ir.InstancedMeshes) == 0 {
		t.Fatal("terrain workload lowered no scatter batches")
	}
	if props.GPUDriven == nil {
		t.Fatal("terrain workload should let WebGPU cull scatter on the GPU")
	}
}

// TestBenchImageQualitySceneUsesTheFullChain proves the workload declares each
// effect the page advertises, with TAA last as the renderer requires.
func TestBenchImageQualitySceneUsesTheFullChain(t *testing.T) {
	props := BenchImageQualityScene()
	effects := props.PostFX.Effects
	if len(effects) == 0 {
		t.Fatal("no post effects")
	}
	if _, ok := effects[len(effects)-1].(scene.TAA); !ok {
		t.Fatalf("last effect = %T, want scene.TAA", effects[len(effects)-1])
	}
	var dof, blur bool
	for _, effect := range effects {
		switch effect.(type) {
		case scene.DOF:
			dof = true
		case scene.MotionBlur:
			blur = true
		}
	}
	if !dof || !blur || props.Environment.AutoExposure == nil {
		t.Fatalf("dof=%v motionBlur=%v autoExposure=%v, want all three", dof, blur, props.Environment.AutoExposure != nil)
	}
}

// TestBenchPBRLobesSceneExercisesAllExtendedLobes verifies the pbr-lobes
// workload exercises dispersion, transmission, iridescence, anisotropy, sheen,
// clearcoat, and GTAO, and lowers cleanly into SceneIR.
func TestBenchPBRLobesSceneExercisesAllExtendedLobes(t *testing.T) {
	props := BenchPBRLobesScene()
	var hasTransmission, hasDispersion, hasIridescence, hasAnisotropy, hasSheen, hasClearcoat bool
	for _, node := range props.Graph.Nodes {
		mesh, ok := node.(scene.Mesh)
		if !ok {
			continue
		}
		mat, ok := mesh.Material.(scene.StandardMaterial)
		if !ok {
			continue
		}
		if mat.Transmission > 0 {
			hasTransmission = true
		}
		if mat.Dispersion > 0 {
			hasDispersion = true
		}
		if mat.Iridescence > 0 {
			hasIridescence = true
		}
		if mat.Anisotropy > 0 {
			hasAnisotropy = true
		}
		if mat.Sheen > 0 {
			hasSheen = true
		}
		if mat.Clearcoat > 0 {
			hasClearcoat = true
		}
	}
	if !hasTransmission || !hasDispersion || !hasIridescence || !hasAnisotropy || !hasSheen || !hasClearcoat {
		t.Fatalf("missing extended PBR lobes: transmission=%v dispersion=%v iridescence=%v anisotropy=%v sheen=%v clearcoat=%v",
			hasTransmission, hasDispersion, hasIridescence, hasAnisotropy, hasSheen, hasClearcoat)
	}
	var hasGTAO bool
	for _, effect := range props.PostFX.Effects {
		if _, ok := effect.(scene.GTAO); ok {
			hasGTAO = true
		}
	}
	if !hasGTAO {
		t.Fatal("pbr-lobes workload should declare scene.GTAO")
	}
	if _, err := json.Marshal(props.SceneIR()); err != nil {
		t.Fatalf("marshal pbr-lobes SceneIR: %v", err)
	}
}

// TestBenchVolumetricsSceneDeclaresAtlasGTAOHazeAndFroxelGraph verifies the
// volumetrics workload exercises multi-light shadow atlas requests, GTAO, haze,
// physical sky, and the 3D froxel RenderGraph.
func TestBenchVolumetricsSceneDeclaresAtlasGTAOHazeAndFroxelGraph(t *testing.T) {
	props := BenchVolumetricsScene()
	if props.Environment.Haze == nil || props.Environment.Sky == nil || props.Environment.Sky.Mode != "physical" {
		t.Fatalf("volumetrics workload needs Haze and physical Sky, got %#v", props.Environment)
	}
	var hasGTAO, hasGodRays bool
	for _, effect := range props.PostFX.Effects {
		switch effect.(type) {
		case scene.GTAO:
			hasGTAO = true
		case scene.GodRays:
			hasGodRays = true
		}
	}
	if !hasGTAO || !hasGodRays {
		t.Fatalf("volumetrics workload requires GTAO and GodRays, got gtao=%v godRays=%v", hasGTAO, hasGodRays)
	}
	ir := props.SceneIR()
	if _, err := json.Marshal(ir); err != nil {
		t.Fatalf("marshal volumetrics SceneIR: %v", err)
	}
	requests := scene.BuildShadowAtlasRequests(ir.Lights, props.Camera.Position)
	if len(requests) < 4 {
		t.Fatalf("shadow atlas requests = %d, want at least 4 (sun + 3 spots)", len(requests))
	}
	plan := scene.NewShadowAtlasAllocator(scene.ShadowAtlasDefaultSize).Plan(requests, props.Shadows.MaxPixels)
	if plan.AllocatedLights < 4 || plan.DroppedLights != 0 {
		t.Fatalf("shadow atlas plan allocated=%d dropped=%d, want all >=4 lights allocated", plan.AllocatedLights, plan.DroppedLights)
	}
	volCfg := BenchVolumetricFogConfig()
	if err := volCfg.Validate(); err != nil {
		t.Fatalf("BenchVolumetricFogConfig invalid: %v", err)
	}
	graph, err := scene.BuildVolumetricRenderGraph(volCfg, 1280, 720)
	if err != nil {
		t.Fatalf("BuildVolumetricRenderGraph failed: %v", err)
	}
	compiled, err := graph.Compile(1280, 720)
	if err != nil {
		t.Fatalf("compile volumetric RenderGraph failed: %v", err)
	}
	if len(compiled.OrderedPasses) != 4 {
		t.Fatalf("volumetric RenderGraph ordered passes = %d, want 4", len(compiled.OrderedPasses))
	}
}
