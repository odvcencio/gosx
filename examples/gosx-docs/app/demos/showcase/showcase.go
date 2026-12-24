package showcase

import (
	"fmt"
	"math"
	"strings"
	"sync"

	"m31labs.dev/gosx/assetpipe/synth"
	"m31labs.dev/gosx/assetpipe/worldstream"
	"m31labs.dev/gosx/dev"
	"m31labs.dev/gosx/game"
	"m31labs.dev/gosx/game/audio"
	"m31labs.dev/gosx/game/audio/worklet"
	"m31labs.dev/gosx/game/navmesh"
	"m31labs.dev/gosx/island/aot"
	"m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/lsp"
	"m31labs.dev/gosx/netplay"
	"m31labs.dev/gosx/physics"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/shadergraph"
	"m31labs.dev/gosx/telemetry"
)

// ShowcaseTab describes one of the four showcase proof tabs/sub-routes.
type ShowcaseTab struct {
	Slug    string
	Title   string
	Summary string
	Href    string
	SubHref string
	Active  bool
}

// ArchipelagoProof holds verified metrics and the Scene3D scene for the 16 km
// procedural archipelago proof.
type ArchipelagoProof struct {
	WorldExtentKM    float64
	CameraWorld      string
	OriginCell       string
	LocalOffset      string
	ShiftCount       uint64
	StreamCells      int
	StreamDigest     string
	SynthBinaryBytes int
	SynthJSONBytes   int
	SynthWithin2KB   bool
	SynthHash        string
	HRTFAzimuthDeg   float64
	HRTFITDMicros    float64
	OcclusionCutoff  float64
	LeftRMS          float64
	RightRMS         float64
	NavCarvedPolys   int
	CrowdAgents      int
	EnabledChunks    []string
	Scene            scene.Props
	LazyFeatureProps map[string]any
}

// ConfiguratorProof holds verified AOT island, HTMLSurface v2, @scene3d v2, and
// opt-in Path Tracer state for the Sub-5 KiB configurator proof.
type ConfiguratorProof struct {
	Variant            string
	VariantColor       string
	PathTracerEnabled  bool
	AOTComponent       string
	AOTRawBytes        uint32
	AOTBrotliBytes     uint32
	AOTUnder5KB        bool
	HTMLRenderMode     string
	HTMLUploadSource   string
	HTMLHitDOMX        float64
	HTMLHitDOMY        float64
	HTMLWheelRouted    bool
	CSSV2BindingsCount int
	EnabledChunks      []string
	Scene              scene.Props
	LazyFeatureProps   map[string]any
}

// ArenaSeat summarises one seat in the 16-player rollback arena proof.
type ArenaSeat struct {
	Seat     int
	Label    string
	Checksum string
	PosX     float64
	PosZ     float64
}

// ArenaProof holds verified N-player deterministic rollback and 128-tick replay
// state for the 16-player arena proof.
type ArenaProof struct {
	PlayerCount           int
	ActiveMaskHex         string
	Ticks                 int
	RollbackAtTick        int
	RollbackDepth         int
	RollbackLabel         string
	FinalHashHex          string
	IdentityHex           string
	ReplayBytes           int
	ReplayChecks          int
	ZeroDivergence        bool
	SpringSuspensionCount int
	CCDBounces            int
	Seats                 []ArenaSeat
	EnabledChunks         []string
	Scene                 scene.Props
	LazyFeatureProps      map[string]any
}

// StudioProof holds verified Inspector two-way writeback, W3C traceparent, Selena
// ABI v3 override composition, and cross-language LSP symbol analysis.
type StudioProof struct {
	CommitEndpoint   string
	Traceparent      string
	TraceID          string
	ParentID         string
	TraceMetaHTML    string
	EditFile         string
	EditNodeID       string
	EditField        string
	EditOldText      string
	EditNewText      string
	EditByteRange    string
	SelenaABI        string
	LSPMaterials     int
	LSPBindings      int
	LSPKernels       int
	LSPDiagnostics   int
	HotSwapValidated bool
	EnabledChunks    []string
	Scene            scene.Props
	LazyFeatureProps map[string]any
}

// HubData backs the /demos/showcase hub route with mode tabs and the active proof.
type HubData struct {
	Mode         string
	Tabs         []ShowcaseTab
	Archipelago  *ArchipelagoProof
	Configurator *ConfiguratorProof
	Arena        *ArenaProof
	Studio       *StudioProof
}

// NormalizeMode returns a canonical Lazy showcase tab slug.
func NormalizeMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "configurator":
		return "configurator"
	case "arena":
		return "arena"
	case "studio":
		return "studio"
	default:
		return "archipelago"
	}
}

// TabsForMode returns fresh ShowcaseTab descriptors with Active set for mode.
func TabsForMode(mode string) []ShowcaseTab {
	active := NormalizeMode(mode)
	tabs := []ShowcaseTab{
		{
			Slug:    "archipelago",
			Title:   "Procedural Archipelago",
			Summary: "16 km 64-bit floating origin, world streaming, <2 KB Elio synth, VSM, GI, and Worklet HRTF audio.",
			Href:    "/demos/showcase?mode=archipelago",
			SubHref: "/demos/showcase/archipelago",
		},
		{
			Slug:    "configurator",
			Title:   "Sub-5 KiB AOT Configurator",
			Summary: "Proved scalar AOT WASM island, interactive HTMLSurface v2, @scene3d v2 uniforms, and opt-in Path Tracer.",
			Href:    "/demos/showcase?mode=configurator",
			SubHref: "/demos/showcase/configurator",
		},
		{
			Slug:    "arena",
			Title:   "16-Player Rollback Arena",
			Summary: "16-seat deterministic simulation, 128-tick binary replay verification, and zero Lazy chunk overhead.",
			Href:    "/demos/showcase?mode=arena",
			SubHref: "/demos/showcase/arena",
		},
		{
			Slug:    "studio",
			Title:   "Motion Studio",
			Summary: "AST-verified literal source writeback, W3C traceparent propagation, Selena ABI v3, and cross-language LSP.",
			Href:    "/demos/showcase?mode=studio",
			SubHref: "/demos/showcase/studio",
		},
	}
	for i := range tabs {
		tabs[i].Active = tabs[i].Slug == active
	}
	return tabs
}

// BuildHubData constructs the view model for /demos/showcase with the selected tab active.
func BuildHubData(mode, variant string, pathTracer bool, ticks int, traceHeader string) HubData {
	active := NormalizeMode(mode)
	data := HubData{
		Mode: active,
		Tabs: TabsForMode(active),
	}
	switch active {
	case "configurator":
		p := BuildConfiguratorProof(variant, pathTracer)
		data.Configurator = &p
	case "arena":
		p := BuildArenaProof(ticks)
		data.Arena = &p
	case "studio":
		p := BuildStudioProof(traceHeader)
		data.Studio = &p
	default:
		p := BuildArchipelagoProof()
		data.Archipelago = &p
	}
	return data
}

// BuildArchipelagoProof builds the 16 km floating-origin, worldstream, Elio synth,
// VSM+GI, and Worklet HRTF audio proof.
func BuildArchipelagoProof() ArchipelagoProof {
	camWorld := [3]float64{15840.0, 14.5, -14320.0}
	fo := scene.NewFloatingOriginState(scene.DefaultFloatingOriginConfig())
	shifted, _ := fo.Update(camWorld)
	_ = shifted

	islandAnchors := []struct {
		id       string
		worldPos [3]float64
		radius   float64
		color    string
		height   float64
	}{
		{"caldera-peak", [3]float64{15836.0, 0.0, -14328.0}, 18.0, "#3b424c", 4.2},
		{"atoll-reef", [3]float64{15847.0, -0.4, -14322.0}, 12.0, "#c8b08a", 1.4},
		{"beacon-spire", [3]float64{15832.0, 0.5, -14315.0}, 8.0, "#8f6144", 6.0},
		{"far-islet", [3]float64{11200.0, 0.0, -9800.0}, 42.0, "#4c5f52", 3.5},
	}

	streamObjs := make([]worldstream.WorldObject, 0, len(islandAnchors))
	for _, anchor := range islandAnchors {
		streamObjs = append(streamObjs, worldstream.WorldObject{
			ID:            anchor.id,
			AssetURI:      "/assets/archipelago/" + anchor.id + ".glb",
			Position:      anchor.worldPos,
			Radius:        anchor.radius,
			TriangleCount: 4200,
			ByteSize:      96 * 1024,
			Importance:    1.0,
		})
	}
	manifest, err := worldstream.BuildWorldStreamManifest(streamObjs, worldstream.PartitionOptions{
		CellSize:         512,
		ReferencePoint:   camWorld,
		LoadRadius:       2048,
		UnloadRadius:     2560,
		HLODDistance:     512,
		ImpostorDistance: 1536,
	})
	if err != nil {
		manifest = worldstream.Manifest{DigestHex: "invalid"}
	}

	recipe := synth.Recipe{
		Version:    synth.RecipeSchemaVersion,
		Name:       "archipelago-basalt",
		Kind:       synth.KindTerrain,
		Resolution: [2]int{512, 512},
		Seed:       42,
		Tileable:   true,
		Nodes: []synth.Node{
			{ID: "base_fbm", Op: synth.OpFBM, Scale: 6, Octaves: 5, Lacunarity: 2.1, Gain: 0.52},
			{ID: "cracks", Op: synth.OpVoronoi, Scale: 10, Jitter: 0.85, Metric: "f2_f1"},
			{ID: "height", Op: synth.OpBlend, Inputs: []string{"base_fbm", "cracks"}, Weight: 0.35, Mode: "mix"},
			{
				ID:     "albedo",
				Op:     synth.OpColorRamp,
				Inputs: []string{"height"},
				Stops: []synth.ColorStop{
					{Pos: 0.0, Color: [4]float32{0.10, 0.12, 0.14, 1.0}},
					{Pos: 0.55, Color: [4]float32{0.25, 0.27, 0.30, 1.0}},
					{Pos: 1.0, Color: [4]float32{0.62, 0.56, 0.45, 1.0}},
				},
			},
		},
		Outputs: synth.OutputsSpec{
			HeightNode:     "height",
			AlbedoNode:     "albedo",
			NormalStrength: 2.2,
			RoughnessRange: [2]float32{0.42, 0.92},
			AORadius:       0.06,
			AOStrength:     0.85,
		},
	}
	basalt := scene.SynthTexture(recipe.Name)
	compiledSynth, err := synth.Compile(&recipe)
	if err != nil {
		compiledSynth = &synth.CompiledRecipe{Hash: "compile-error"}
	}

	azRad := 65.0 * math.Pi / 180.0
	elRad := 8.0 * math.Pi / 180.0
	occSolver := audio.NewOcclusionSolver(audio.OcclusionConfig{})
	occRes := occSolver.Solve(
		game.Vec3{X: 0, Y: 1.7, Z: 0},
		game.Vec3{X: 9.0, Y: 2.8, Z: -4.2},
		func(origin, dir game.Vec3, maxDist float64) (audio.RaycastHit, bool) {
			if dir.X > 0.3 && maxDist > 4.0 {
				return audio.RaycastHit{Distance: 4.0, Normal: game.Vec3{X: -1, Y: 0, Z: 0}, Transmittance: 0.25, Absorption: 0.35}, true
			}
			return audio.RaycastHit{}, false
		},
	)
	panner := worklet.NewHRTFPanner(worklet.DefaultSampleRate)
	panner.SetDirection(worklet.HRTFDirection{
		AzimuthRad:        azRad,
		ElevationRad:      elRad,
		Gain:              occRes.DirectGain,
		OcclusionCutoffHz: occRes.CutoffHz,
	})
	var mono, left, right [worklet.QuantumFrames]float32
	for i := range mono {
		mono[i] = float32(0.45 * math.Sin(2*math.Pi*220*float64(i)/worklet.DefaultSampleRate))
	}
	panner.ProcessQuantum(&mono, &left, &right)
	leftRMS, rightRMS := rmsPair(left[:], right[:])
	itdMicros := worklet.ComputeITDSeconds(azRad, elRad) * 1e6

	localCam := fo.RebasePoint(camWorld)
	_ = fo.ComputeLocalModelMatrix(islandAnchors[0].worldPos, scene.Euler{}, scene.Vec3(1, 1, 1))
	_ = fo.ComputeLocalViewMatrix(scene.CameraPose64{Position: camWorld, FOV: 52, Near: 0.2, Far: 2500})

	calderaLocal := fo.RebasePoint(islandAnchors[0].worldPos)
	reefLocal := fo.RebasePoint(islandAnchors[1].worldPos)
	spireLocal := fo.RebasePoint(islandAnchors[2].worldPos)

	// Build a coastal navmesh around the caldera and carve the beacon spire dynamically,
	// then run a 4-agent RVO2 crowd patrol along the shoreline.
	archMesh := &navmesh.NavMesh{
		Version:     1,
		AgentRadius: 0.35,
		AgentHeight: 1.8,
		Verts: []navmesh.Vec3{
			{X: float64(calderaLocal[0]) - 14, Y: 0.2, Z: float64(calderaLocal[2]) - 14},
			{X: float64(calderaLocal[0]) + 14, Y: 0.2, Z: float64(calderaLocal[2]) - 14},
			{X: float64(calderaLocal[0]) + 14, Y: 0.2, Z: float64(calderaLocal[2]) + 14},
			{X: float64(calderaLocal[0]) - 14, Y: 0.2, Z: float64(calderaLocal[2]) + 14},
		},
		Polys: []navmesh.Poly{{
			Verts:              []int32{0, 1, 2, 3},
			Area:               1,
			Flags:              1,
			MinClearanceHeight: 4.0,
		}},
	}
	archMesh.RecomputeBoundsAndAdjacency()
	dynArchNav := navmesh.NewDynamicNavMesh(archMesh)
	dynArchNav.AddObstacle(navmesh.Obstacle{
		Kind:   navmesh.ObstacleCylinder,
		Center: navmesh.Vec3{X: float64(spireLocal[0]), Y: 0.2, Z: float64(spireLocal[2])},
		Radius: 1.2,
		Height: 6.0,
	})
	archCrowd := navmesh.NewCrowd(navmesh.CrowdConfig{CellSize: 4.0})
	archCrowd.SyncObstaclesFromDynamicNavMesh(dynArchNav)
	patrolNodes := make([]scene.Node, 0, 4)
	for i := 0; i < 4; i++ {
		ang := float64(i) * (math.Pi * 0.5)
		px := float64(reefLocal[0]) + 3.2*math.Cos(ang)
		pz := float64(reefLocal[2]) + 3.2*math.Sin(ang)
		archCrowd.AddAgent(navmesh.CrowdAgent{
			Position:          navmesh.Vec3{X: px, Y: 0.3, Z: pz},
			PreferredVelocity: navmesh.Vec3{X: -math.Sin(ang) * 1.4, Z: math.Cos(ang) * 1.4},
			Radius:            0.35,
			MaxSpeed:          2.0,
		})
	}
	archCrowd.Step(1.0 / 30.0)
	for idx, ag := range archCrowd.Agents() {
		patrolNodes = append(patrolNodes, scene.Mesh{
			ID:       fmt.Sprintf("archipelago-scout-%d", idx),
			Geometry: scene.SphereGeometry{Radius: 0.22, Segments: 10},
			Position: scene.Vec3(ag.Position.X, 0.55, ag.Position.Z),
			Material: scene.StandardMaterial{Color: "#38bdf8", Roughness: 0.25, Metalness: 0.45},
		})
	}

	graphNodes := []scene.Node{
		scene.DirectionalLight{
			ID:             "archipelago-sun",
			Color:          "#fff0d2",
			Intensity:      2.1,
			Direction:      scene.Vec3(-0.55, -0.82, -0.35),
			CastShadow:     true,
			ShadowBias:     -0.001,
			ShadowSize:     2048,
			ShadowCascades: 3,
			ShadowDistance: 96,
		},
		scene.PointLight{
			ID:        "beacon-inspector",
			Color:     "#ffb347",
			Intensity: 8.5,
			Range:     28,
			Position:  scene.Vec3(float64(spireLocal[0]), 6.2, float64(spireLocal[2])),
		},
		scene.Mesh{
			ID:            "sea-plane",
			Geometry:      scene.BoxGeometry{Width: 96, Height: 0.3, Depth: 96},
			Position:      scene.Vec3(float64(calderaLocal[0]), -0.4, float64(calderaLocal[2])),
			Material:      scene.StandardMaterial{Color: "#0f3448", Roughness: 0.14, Metalness: 0.12, Clearcoat: 0.7},
			ReceiveShadow: true,
		},
		scene.Mesh{
			ID:            "caldera-peak",
			Geometry:      scene.CylinderGeometry{RadiusTop: 0.6, RadiusBottom: 6.5, Height: 4.8, Segments: 24},
			Position:      scene.Vec3(float64(calderaLocal[0]), 2.1, float64(calderaLocal[2])),
			Material:      scene.StandardMaterial{Color: "#3b424c", Roughness: 0.84, Metalness: 0.08},
			CastShadow:    true,
			ReceiveShadow: true,
		},
		scene.Mesh{
			ID:            "atoll-reef",
			Geometry:      scene.CylinderGeometry{RadiusTop: 4.2, RadiusBottom: 5.0, Height: 1.2, Segments: 28},
			Position:      scene.Vec3(float64(reefLocal[0]), 0.3, float64(reefLocal[2])),
			Material:      scene.StandardMaterial{Color: "#c8b08a", Roughness: 0.78, Metalness: 0.02},
			CastShadow:    true,
			ReceiveShadow: true,
		},
		scene.Mesh{
			ID:            "beacon-spire",
			Geometry:      scene.CylinderGeometry{RadiusTop: 0.45, RadiusBottom: 0.85, Height: 6.0, Segments: 16},
			Position:      scene.Vec3(float64(spireLocal[0]), 2.8, float64(spireLocal[2])),
			Material:      scene.StandardMaterial{Color: "#8f6144", Roughness: 0.62, Metalness: 0.18},
			CastShadow:    true,
			ReceiveShadow: true,
		},
		scene.Mesh{
			ID:            "harbor-dock",
			Geometry:      scene.BoxGeometry{Width: 3.6, Height: 0.25, Depth: 1.4},
			Position:      scene.Vec3(float64(reefLocal[0])-4.5, 0.22, float64(reefLocal[2])),
			Material:      scene.StandardMaterial{Color: "#d8c4a8", Roughness: 0.72, Metalness: 0.05, Texture: basalt, NormalMap: basalt, RoughnessMap: basalt},
			CastShadow:    true,
			ReceiveShadow: true,
		},
	}
	graphNodes = append(graphNodes, patrolNodes...)

	sceneProps := scene.Props{
		Width:        1080,
		Height:       620,
		Label:        "Procedural Archipelago 16 km Floating Origin Stage",
		AriaLabel:    "Procedural Archipelago 3D scene with VSM, GI, and Elio procedural materials",
		Background:   "#08131d",
		Responsive:   scene.Bool(true),
		FillHeight:   scene.Bool(true),
		PreferWebGPU: scene.Bool(true),
		Controls:     "orbit",
		AutoRotate:   scene.Bool(true),
		Stats:        scene.Bool(false),
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(float64(localCam[0])+8, 12.5, float64(localCam[2])+22),
			FOV:      50,
			Near:     0.2,
			Far:      1800,
		},
		ControlTarget: scene.Vec3(float64(calderaLocal[0]), 2.0, float64(calderaLocal[2])),
		Environment: scene.Environment{
			AmbientColor:     "#9fc2d8",
			AmbientIntensity: 0.26,
			Sky:              &scene.Sky{Mode: "gradient", TopColor: "#0a1724", HorizonColor: "#3e6985", BottomColor: "#142736"},
		},
		Graph: scene.NewGraph(graphNodes...),
	}

	lazyFeatureProps := map[string]any{
		"vsm": scene.VSMConfig{
			Enabled:           true,
			VirtualResolution: 8192,
			PageSize:          128,
			PhysicalPages:     512,
			StaticPageCache:   true,
			ClipmapLevels:     4,
		},
		"gi": scene.GIConfig{
			Enabled:          true,
			Mode:             "radiance-cascades+ddgi",
			CascadeCount:     4,
			ProbeSpacing:     4.0,
			RaysPerProbe:     64,
			Hysteresis:       0.94,
			IndirectStrength: 0.85,
		},
		"elioSynth": scene.ElioSynthConfig{
			Enabled:      true,
			Resolution:   512,
			Format:       "rgba8unorm",
			GenerateMips: true,
			NormalMap:    true,
			ORMMap:       true,
			Recipes:      []any{recipe},
		},
	}

	return ArchipelagoProof{
		WorldExtentKM:    16.0,
		CameraWorld:      fmt.Sprintf("(%.1f, %.1f, %.1f) m", camWorld[0], camWorld[1], camWorld[2]),
		OriginCell:       fmt.Sprintf("[%d, %d, %d]", fo.OriginCell[0], fo.OriginCell[1], fo.OriginCell[2]),
		LocalOffset:      fmt.Sprintf("(%.3f, %.3f, %.3f) m", localCam[0], localCam[1], localCam[2]),
		ShiftCount:       fo.ShiftCount,
		StreamCells:      len(manifest.Cells),
		StreamDigest:     manifest.DigestHex,
		SynthBinaryBytes: compiledSynth.BinaryBytes,
		SynthJSONBytes:   compiledSynth.JSONBytes,
		SynthWithin2KB:   compiledSynth.Within2KB,
		SynthHash:        compiledSynth.Hash,
		HRTFAzimuthDeg:   65.0,
		HRTFITDMicros:    itdMicros,
		OcclusionCutoff:  occRes.CutoffHz,
		LeftRMS:          leftRMS,
		RightRMS:         rightRMS,
		NavCarvedPolys:   len(dynArchNav.Mesh().Polys),
		CrowdAgents:      len(archCrowd.Agents()),
		EnabledChunks:    []string{scene.LazyFeatureVSM, scene.LazyFeatureGI, scene.LazyFeatureElioSynth},
		Scene:            sceneProps,
		LazyFeatureProps: lazyFeatureProps,
	}
}

var (
	aotReceiptOnce sync.Once
	aotReceiptVal  aot.SizeReceipt
)

func cachedConfiguratorAOTReceipt() aot.SizeReceipt {
	aotReceiptOnce.Do(func() {
		u := buildConfiguratorAOTUnit()
		if artifact, err := aot.Link([]aot.Unit{u}); err == nil {
			aotReceiptVal = artifact.Receipt
		}
	})
	return aotReceiptVal
}

func buildConfiguratorAOTUnit() aot.Unit {
	p := &program.Program{
		Name:    "ConfiguratorControl",
		Surface: program.SurfaceDOM,
		Props:   []program.PropDef{{Name: "InitialPreset", Type: program.TypeInt}},
		Exprs: []program.Expr{
			{Op: program.OpPropGet, Type: program.TypeInt, Value: "InitialPreset"},
			{Op: program.OpLitInt, Type: program.TypeInt, Value: "1"},
			{Op: program.OpSignalGet, Type: program.TypeInt, Value: "preset"},
		},
		Signals:    []program.SignalDef{{Name: "preset", Type: program.TypeInt, Init: 0}},
		Handlers:   []program.Handler{{Name: "next", Body: []program.ExprID{3}}},
		StaticMask: []bool{false, true, false},
		Root:       0,
	}
	p.Exprs = append(p.Exprs, program.Expr{Op: program.OpAdd, Type: program.TypeInt, Operands: []program.ExprID{2, 1}})
	p.Exprs = append(p.Exprs, program.Expr{Op: program.OpSignalSet, Type: program.TypeAny, Value: "preset", Operands: []program.ExprID{3}})
	p.Handlers[0].Body = []program.ExprID{4}
	p.Nodes = []program.Node{
		{
			Kind: program.NodeElement,
			Tag:  "button",
			Attrs: []program.Attr{
				{Kind: program.AttrStatic, Name: "type", Value: "button"},
				{Kind: program.AttrEvent, Name: "onClick", Event: "next"},
			},
			Children: []program.NodeID{1, 2},
		},
		{Kind: program.NodeText, Text: "Preset #"},
		{Kind: program.NodeExpr, Expr: 2},
	}

	c := aot.ScalarContract{
		Version:   1,
		Component: "examples/gosx-docs/app/demos/showcase.ConfiguratorControl",
		Expressions: []aot.ExpressionContract{
			{Expr: 0, Kind: aot.Int, Pure: true},
			{Expr: 1, Kind: aot.Int, Pure: true},
			{Expr: 2, Kind: aot.Int, Pure: true},
			{Expr: 3, Kind: aot.Int, Pure: true},
			{Expr: 4, Kind: aot.AnyZero, Pure: false},
		},
		Inputs: []aot.InputContract{
			{ID: 0, Source: "prop", Root: "InitialPreset", Path: []string{}, Kind: aot.Int, Exprs: []program.ExprID{0}},
		},
		Signals:   []aot.StateContract{{Slot: 0, Name: "preset", Kind: aot.Int}},
		Computeds: []aot.StateContract{},
	}
	if bindings, err := aot.ContractBindings(p); err == nil {
		c.Bindings = bindings
	}
	u, err := aot.NewUnit(c.Component, p, c)
	if err != nil {
		return aot.Unit{}
	}
	return u
}

// BuildConfiguratorProof builds the Sub-5 KiB AOT island, HTMLSurface v2,
// @scene3d v2, and opt-in Path Tracer proof.
func BuildConfiguratorProof(variant string, pathTracer bool) ConfiguratorProof {
	variant = strings.ToLower(strings.TrimSpace(variant))
	variantColor := "#1e293b"
	variantLabel := "Obsidian"
	switch variant {
	case "titanium":
		variantColor = "#8b9bb0"
		variantLabel = "Titanium"
	case "copper":
		variantColor = "#b8734d"
		variantLabel = "Copper"
	default:
		variant = "obsidian"
	}

	receipt := cachedConfiguratorAOTReceipt()

	surface := scene.HTMLSurface{
		ID:               "configurator-hud",
		Position:         scene.Vec3(0, 1.45, -1.65),
		Rotation:         scene.Euler{X: -math.Pi / 2},
		SurfaceWidth:     2.4,
		SurfaceHeight:    1.35,
		TextureWidth:     640,
		TextureHeight:    360,
		MaxTexturePixels: scene.HTMLTextureMaxPixels1024,
		Interactive:      true,
		WheelScroll:      true,
		RenderMode:       scene.HTMLSurfaceRenderSVGForeignObject,
		ClassName:        "showcase-surface-panel",
		Markup: fmt.Sprintf(
			`<div class="showcase-surface-panel__inner"><strong>Material: %s</strong><span>AOT Brotli: %d B</span></div>`,
			variantLabel, receipt.BrotliBytes,
		),
	}
	uploadPlan := scene.PlanHTMLSurfaceUpload(surface)
	hitEvent, _ := scene.RouteHTMLSurfacePointer(
		surface,
		scene.Ray{Origin: scene.Vec3(0, 1.45, 1.0), Direction: scene.Vec3(0, 0, -1)},
		"wheel",
		0,
		24,
	)

	sceneProps := scene.Props{
		Width:        1080,
		Height:       600,
		Label:        "Sub-5 KiB AOT Material Configurator",
		AriaLabel:    "Interactive 3D material configurator with HTMLSurface v2 and @scene3d v2 styling",
		Background:   "#0b1118",
		Responsive:   scene.Bool(true),
		FillHeight:   scene.Bool(true),
		PreferWebGPU: scene.Bool(true),
		Controls:     "orbit",
		Stats:        scene.Bool(false),
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 1.85, 4.4),
			FOV:      46,
			Near:     0.1,
			Far:      120,
		},
		Environment: scene.Environment{
			AmbientColor:     "#c7d6e6",
			AmbientIntensity: 0.35,
		},
		Graph: scene.NewGraph(
			scene.DirectionalLight{
				ID:         "studio-key",
				Color:      "#fff5e6",
				Intensity:  1.8,
				Direction:  scene.Vec3(-0.4, -0.8, -0.5),
				CastShadow: true,
			},
			scene.PointLight{
				ID:        "studio-rim",
				Color:     "#7dd3fc",
				Intensity: 4.5,
				Range:     12,
				Position:  scene.Vec3(-2.6, 2.4, -2.0),
			},
			scene.Mesh{
				ID:       "configurator-specimen",
				Geometry: scene.TorusKnotGeometry{Radius: 0.85, Tube: 0.24, TubularSegments: 96, RadialSegments: 20},
				Position: scene.Vec3(0, 1.25, 0.35),
				Spin:     scene.Rotate(0.002, 0.004, 0),
				Material: scene.StandardMaterial{
					Color:              variantColor,
					Roughness:          0.22,
					Metalness:          0.88,
					Clearcoat:          0.65,
					ClearcoatRoughness: 0.08,
				},
				CastShadow: true,
			},
			scene.Mesh{
				ID:            "configurator-collar",
				Geometry:      scene.CylinderGeometry{RadiusTop: 1.15, RadiusBottom: 1.25, Height: 0.12, Segments: 36},
				Position:      scene.Vec3(0, 0.18, 0.35),
				Material:      scene.StandardMaterial{Color: "#263241", Roughness: 0.25, Metalness: 0.82},
				ReceiveShadow: true,
			},
			scene.Mesh{
				ID:            "configurator-plinth",
				Geometry:      scene.CylinderGeometry{RadiusTop: 1.9, RadiusBottom: 2.1, Height: 0.25, Segments: 48},
				Position:      scene.Vec3(0, 0, 0),
				Material:      scene.StandardMaterial{Color: "#141c24", Roughness: 0.3, Metalness: 0.15},
				ReceiveShadow: true,
			},
			surface,
		),
	}

	var lazyFeatureProps map[string]any
	var enabledChunks []string
	if pathTracer {
		lazyFeatureProps = map[string]any{
			"pathTracer": scene.PathTracerConfig{
				Enabled:         true,
				MaxBounces:      4,
				SamplesPerPixel: 2,
				MaxFrames:       128,
				ReSTIRDI:        true,
				ReSTIRGI:        true,
				SVGF:            true,
			},
		}
		enabledChunks = []string{scene.LazyFeaturePathTracer}
	}

	return ConfiguratorProof{
		Variant:            variant,
		VariantColor:       variantColor,
		PathTracerEnabled:  pathTracer,
		AOTComponent:       "examples/gosx-docs/app/demos/showcase.ConfiguratorControl",
		AOTRawBytes:        receipt.RawBytes,
		AOTBrotliBytes:     receipt.BrotliBytes,
		AOTUnder5KB:        receipt.BrotliBytes > 0 && receipt.BrotliBytes < 5*1024,
		HTMLRenderMode:     uploadPlan.RenderMode,
		HTMLUploadSource:   uploadPlan.UploadSource,
		HTMLHitDOMX:        hitEvent.DOMX,
		HTMLHitDOMY:        hitEvent.DOMY,
		HTMLWheelRouted:    hitEvent.WheelRouted,
		CSSV2BindingsCount: 6,
		EnabledChunks:      enabledChunks,
		Scene:              sceneProps,
		LazyFeatureProps:   lazyFeatureProps,
	}
}

// BuildArenaProof executes a deterministic 16-player simulation over up to 128
// ticks with a 4-tick rollback/resimulation step and verifies the packed netplay
// Replay checksums.
func BuildArenaProof(ticks int) ArenaProof {
	if ticks <= 0 {
		ticks = 128
	}
	if ticks > 128 {
		ticks = 128
	}
	const playerCount = 16
	const rollbackTick = 48
	const rollbackDepth = 4
	const checkInterval = 32
	const inputSize = 2

	identity, err := netplay.ComputeIdentity("go1.26", "det1", []netplay.IdentityFile{
		{Name: "arena.go", Data: []byte("16-player-deterministic-arena-v1")},
	}, nil)
	if err != nil {
		identity = [32]byte{1}
	}

	runArena := func(injectRollback bool) ([playerCount][2]int64, []netplay.ReplayCheck, []byte) {
		var pos [playerCount][2]int64
		var snap [playerCount][2]int64
		var checks []netplay.ReplayCheck
		inputs := make([]byte, ticks*2*inputSize)

		stepTick := func(t int) {
			for p := 0; p < playerCount; p++ {
				dx := int64(((t+p)%5)-2) * 10
				dz := int64(((t*3+p)%5)-2) * 10
				pos[p][0] += dx
				pos[p][1] += dz
			}
		}

		for t := 0; t < ticks; t++ {
			if t == rollbackTick-rollbackDepth {
				snap = pos
			}
			if injectRollback && t == rollbackTick {
				pos = snap
				for rt := rollbackTick - rollbackDepth; rt < rollbackTick; rt++ {
					stepTick(rt)
				}
			}
			stepTick(t)
			off := t * 2 * inputSize
			inputs[off] = byte(t)
			inputs[off+2] = byte(t ^ 0x5a)
			if (t+1)%checkInterval == 0 || t == ticks-1 {
				checks = append(checks, netplay.ReplayCheck{
					Frame: uint32(t + 1),
					Sum:   checksumArenaPositions(pos),
				})
			}
		}
		return pos, checks, inputs
	}

	finalBaseline, checksBaseline, inputs := runArena(false)
	finalRollback, checksRollback, _ := runArena(true)
	zeroDivergence := len(checksBaseline) == len(checksRollback)
	if zeroDivergence {
		for i := range checksBaseline {
			if checksBaseline[i] != checksRollback[i] {
				zeroDivergence = false
				break
			}
		}
	}

	replay := &netplay.Replay{
		Identity:  identity,
		InputSize: inputSize,
		Interval:  checkInterval,
		Frames:    ticks,
		Inputs:    inputs,
		Checks:    checksRollback,
	}
	wireReplay := replay.Marshal()
	if decoded, err := netplay.UnmarshalReplay(wireReplay); err != nil || decoded.Frames != ticks {
		zeroDivergence = false
	}

	// Deterministic arena physics: spring-suspended arena pods + fast CCD projectile check.
	arenaWorld := physics.NewWorld(physics.WorldConfig{Gravity: physics.Vec3{Y: -9.81}, FixedTimestep: 1.0 / 60.0, SolverIterations: 8})
	arenaWorld.SetDynamicCCD(true)
	arenaAnchor := arenaWorld.AddBody(physics.BodyConfig{Mass: 0, Position: physics.Vec3{Y: 2}})
	springCount := 0
	for i := 0; i < 4; i++ {
		ang := float64(i) * (math.Pi * 0.5)
		pod := arenaWorld.AddBody(physics.BodyConfig{Mass: 1, Position: physics.Vec3{X: 3.0 * math.Cos(ang), Y: 0.5, Z: 3.0 * math.Sin(ang)}})
		pod.AddCollider(physics.ColliderConfig{Shape: physics.ShapeSphere, Radius: 0.25})
		arenaWorld.AddConstraint(&physics.SpringConstraint{
			BodyA: arenaAnchor, BodyB: pod, RestLength: 3.2, Stiffness: 120, Damping: 14,
		})
		springCount++
	}
	wall := arenaWorld.AddBody(physics.BodyConfig{Mass: 0, Position: physics.Vec3{X: 0, Y: 0.5, Z: 0}, Restitution: 0.9})
	wall.AddCollider(physics.ColliderConfig{Shape: physics.ShapeBox, Width: 0.04, Height: 2, Depth: 2})
	shot := arenaWorld.AddBody(physics.BodyConfig{Mass: 1, Position: physics.Vec3{X: -2.0, Y: 0.5, Z: 0}, Velocity: physics.Vec3{X: 160}, Restitution: 0.9})
	shot.AddCollider(physics.ColliderConfig{Shape: physics.ShapeSphere, Radius: 0.15})
	ccdBounces := 0
	for i := 0; i < 4; i++ {
		prevVX := shot.Velocity.X
		arenaWorld.StepFixed()
		if prevVX > 0 && shot.Velocity.X < 0 {
			ccdBounces++
		}
	}

	seats := make([]ArenaSeat, 0, playerCount)
	nodes := make([]scene.Node, 0, playerCount+6)
	nodes = append(nodes,
		scene.DirectionalLight{
			ID:        "arena-key",
			Color:     "#e6f0ff",
			Intensity: 1.5,
			Direction: scene.Vec3(-0.3, -1.0, -0.4),
		},
		scene.PointLight{
			ID:        "arena-core-glow",
			Color:     "#38bdf8",
			Intensity: 6.0,
			Range:     18,
			Position:  scene.Vec3(0, 2.6, 0),
		},
		scene.Mesh{
			ID:       "arena-ring",
			Geometry: scene.CylinderGeometry{RadiusTop: 9.5, RadiusBottom: 9.8, Height: 0.25, Segments: 48},
			Position: scene.Vec3(0, -0.25, 0),
			Material: scene.StandardMaterial{Color: "#141d26", Roughness: 0.48, Metalness: 0.2},
		},
		scene.Mesh{
			ID:       "arena-core-pylon",
			Geometry: scene.CylinderGeometry{RadiusTop: 0.65, RadiusBottom: 1.0, Height: 2.2, Segments: 16},
			Position: scene.Vec3(0, 1.0, 0),
			Material: scene.StandardMaterial{Color: "#1e293b", Roughness: 0.35, Metalness: 0.65},
		},
	)
	for p := 0; p < playerCount; p++ {
		angle := (2 * math.Pi * float64(p)) / float64(playerCount)
		px := 6.5*math.Cos(angle) + float64(finalRollback[p][0])*0.002
		pz := 6.5*math.Sin(angle) + float64(finalRollback[p][1])*0.002
		seatSum := netplay.Checksum([]byte(fmt.Sprintf("%d:%d:%d", p, finalBaseline[p][0], finalBaseline[p][1])))
		seats = append(seats, ArenaSeat{
			Seat:     p,
			Label:    fmt.Sprintf("P%02d", p+1),
			Checksum: fmt.Sprintf("%016x", seatSum),
			PosX:     px,
			PosZ:     pz,
		})
		color := "#38bdf8"
		if p%2 == 1 {
			color = "#f97316"
		}
		nodes = append(nodes, scene.Mesh{
			ID:       fmt.Sprintf("arena-pod-%02d", p),
			Geometry: scene.BoxGeometry{Width: 0.65, Height: 0.9, Depth: 0.65},
			Position: scene.Vec3(px, 0.45, pz),
			Material: scene.StandardMaterial{Color: color, Roughness: 0.32, Metalness: 0.4},
		})
	}

	sceneProps := scene.Props{
		Width:        1080,
		Height:       580,
		Label:        "16-Player Rollback Arena",
		AriaLabel:    "16-player deterministic rollback arena with zero Lazy lazy chunks",
		Background:   "#090f17",
		Responsive:   scene.Bool(true),
		FillHeight:   scene.Bool(true),
		PreferWebGPU: scene.Bool(true),
		Controls:     "orbit",
		Stats:        scene.Bool(false),
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 11.5, 16.5),
			FOV:      48,
			Near:     0.1,
			Far:      150,
		},
		Environment: scene.Environment{
			AmbientColor:     "#98b4d0",
			AmbientIntensity: 0.35,
		},
		Graph: scene.NewGraph(nodes...),
	}

	rollbackExecuted := ticks > rollbackTick
	proofRollbackTick, proofRollbackDepth := rollbackTick, rollbackDepth
	rollbackLabel := fmt.Sprintf("tick %d (depth %d)", rollbackTick, rollbackDepth)
	if !rollbackExecuted {
		proofRollbackTick, proofRollbackDepth = 0, 0
		rollbackLabel = "not run (needs more than 48 ticks)"
	}

	return ArenaProof{
		PlayerCount:           playerCount,
		ActiveMaskHex:         "0xffff",
		Ticks:                 ticks,
		RollbackAtTick:        proofRollbackTick,
		RollbackDepth:         proofRollbackDepth,
		RollbackLabel:         rollbackLabel,
		FinalHashHex:          fmt.Sprintf("%016x", checksumArenaPositions(finalRollback)),
		IdentityHex:           fmt.Sprintf("%x", identity[:8]),
		ReplayBytes:           len(wireReplay),
		ReplayChecks:          len(checksRollback),
		ZeroDivergence:        zeroDivergence,
		SpringSuspensionCount: springCount,
		CCDBounces:            ccdBounces,
		Seats:                 seats,
		Scene:                 sceneProps,
	}
}

func checksumArenaPositions(pos [16][2]int64) uint64 {
	var b strings.Builder
	for i := range pos {
		fmt.Fprintf(&b, "%d:%d,%d;", i, pos[i][0], pos[i][1])
	}
	return netplay.Checksum([]byte(b.String()))
}

// BuildStudioProof demonstrates Inspector two-way literal source writeback, W3C
// traceparent propagation, Selena ABI v3 override specs, and cross-language LSP
// indexing.
func BuildStudioProof(traceHeader string) StudioProof {
	tc, err := telemetry.ParseTraceparent(traceHeader)
	if err != nil || !tc.IsValid() {
		tc, _ = telemetry.ParseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
	}

	sampleGo := []byte(`package demo

import "m31labs.dev/gosx/scene"

func StudioRig() scene.Node {
	return scene.Mesh{
		ID:       "beacon-core",
		Position: scene.Vec3(0, 1.2, 0),
	}
}
`)
	_, editRes, err := dev.ApplySourceEdit(sampleGo, ".go", dev.StudioEdit{
		File:   "studio_rig.go",
		NodeID: "beacon-core",
		Field:  "Position",
		Kind:   "vector3",
		Value:  []float64{2.5, 1.8, -1.25},
	})
	if err != nil {
		editRes = dev.StudioEditResult{Field: "Position", OldText: "err", NewText: err.Error()}
	}

	selSrc := []byte("material StudioGlass {\n  param tint : color = rgb(0.4, 0.7, 0.9)\n  surface(geo) -> color {\n    return tint\n  }\n}\n")
	elioSrc := []byte("struct SimParams {\n  dt: f32;\n}\n@group(0) @binding(0) uniform params: SimParams;\n@workgroup(8, 8) kernel step(gid: global_invocation_id) {\n}\n")
	idx := lsp.BuildCrossLanguageIndex("studio.sel", selSrc, lsp.CrossLanguageDoc{Path: "sim.elio", Source: elioSrc})
	diags := lsp.AnalyzeCrossLanguage("studio.sel", selSrc, lsp.CrossLanguageDoc{Path: "sim.elio", Source: elioSrc})

	overrideSpec := []shadergraph.OverrideSpec{
		{Name: "STUDIO_SPECULAR_BOOST", Type: shadergraph.OverrideF32, Default: 1.25, Stage: shadergraph.StageFragment},
	}
	abiLabel := shadergraph.SurfaceABIv3
	if err := shadergraph.ValidateOverrideSpecs(overrideSpec); err != nil {
		abiLabel = err.Error()
	}
	hotSwapValid := dev.ValidateSelenaBatch([]dev.SelenaUpdate{{
		Source: "studio.sel",
		Materials: []map[string]any{{
			"material":       "StudioGlass",
			"customFragment": "void main() { gl_FragColor = vec4(0.4, 0.7, 0.9, 1.0); }",
		}},
	}}) == nil

	sceneProps := scene.Props{
		Width:        1080,
		Height:       580,
		Label:        "Motion Studio Stage",
		AriaLabel:    "motion studio inspector target stage",
		Background:   "#0d1117",
		Responsive:   scene.Bool(true),
		FillHeight:   scene.Bool(true),
		PreferWebGPU: scene.Bool(true),
		Controls:     "orbit",
		Stats:        scene.Bool(false),
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 2.2, 6.2),
			FOV:      48,
			Near:     0.1,
			Far:      120,
		},
		Environment: scene.Environment{
			AmbientColor:     "#b8cadc",
			AmbientIntensity: 0.34,
		},
		Graph: scene.NewGraph(
			scene.DirectionalLight{
				ID:        "studio-dir",
				Color:     "#fff4df",
				Intensity: 1.6,
				Direction: scene.Vec3(-0.4, -0.9, -0.5),
			},
			scene.PointLight{
				ID:        "studio-beacon-light",
				Color:     "#64b5f6",
				Intensity: 5.0,
				Range:     14,
				Position:  scene.Vec3(2.5, 3.4, -1.25),
			},
			scene.Mesh{
				ID:       "beacon-core",
				Geometry: scene.BoxGeometry{Width: 1.4, Height: 1.4, Depth: 1.4},
				Position: scene.Vec3(2.5, 1.8, -1.25),
				Spin:     scene.Rotate(0, 0.004, 0),
				Material: scene.StandardMaterial{Color: "#64b5f6", Roughness: 0.25, Metalness: 0.72},
			},
			scene.Mesh{
				ID:       "studio-pedestal",
				Geometry: scene.CylinderGeometry{RadiusTop: 1.05, RadiusBottom: 1.25, Height: 0.35, Segments: 32},
				Position: scene.Vec3(2.5, 0.05, -1.25),
				Material: scene.StandardMaterial{Color: "#263140", Roughness: 0.38, Metalness: 0.55},
			},
			scene.Mesh{
				ID:       "studio-grid-floor",
				Geometry: scene.BoxGeometry{Width: 8, Height: 0.16, Depth: 6},
				Position: scene.Vec3(0, -0.2, 0),
				Material: scene.StandardMaterial{Color: "#19202a", Roughness: 0.65, Metalness: 0.1},
			},
		),
	}

	return StudioProof{
		CommitEndpoint:   dev.StudioCommitPath,
		Traceparent:      tc.Traceparent(),
		TraceID:          tc.TraceID.String(),
		ParentID:         tc.ParentID.String(),
		TraceMetaHTML:    telemetry.HTMLTraceMetaTags(tc),
		EditFile:         "studio_rig.go",
		EditNodeID:       "beacon-core",
		EditField:        editRes.Field,
		EditOldText:      editRes.OldText,
		EditNewText:      editRes.NewText,
		EditByteRange:    fmt.Sprintf("%d..%d (line %d)", editRes.ByteStart, editRes.ByteEnd, editRes.Line),
		SelenaABI:        abiLabel,
		LSPMaterials:     len(idx.Materials),
		LSPBindings:      len(idx.Bindings),
		LSPKernels:       len(idx.Kernels),
		LSPDiagnostics:   len(diags),
		HotSwapValidated: hotSwapValid,
		Scene:            sceneProps,
	}
}

func rmsPair(left, right []float32) (float64, float64) {
	if len(left) == 0 || len(right) == 0 {
		return 0, 0
	}
	var sumL, sumR float64
	for i := range left {
		sumL += float64(left[i]) * float64(left[i])
		sumR += float64(right[i]) * float64(right[i])
	}
	n := float64(len(left))
	return math.Sqrt(sumL / n), math.Sqrt(sumR / n)
}
