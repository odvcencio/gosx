package scene3d_bench

import (
	"encoding/json"
	"fmt"
	"math"

	"m31labs.dev/gosx/scene"
)

// WorkloadID identifies one of the canonical Scene3D vs Three.js workloads.
type WorkloadID string

const (
	// WorkloadUniqueMeshes renders 1,000 distinct non-instanced meshes.
	WorkloadUniqueMeshes WorkloadID = "1k-unique-meshes"
	// Workload100KInstances renders 100,000 instanced / GPU-driven objects.
	Workload100KInstances WorkloadID = "100k-instances"
	// Workload500SkinnedRigs animates 500 skeletal rigs / crowd characters.
	Workload500SkinnedRigs WorkloadID = "500-skinned-rigs"
	// WorkloadPBRPostFXHero renders a hero PBR scene with clustered lights,
	// cascaded shadow maps, SSAO, bloom, tonemapping, and TAA.
	WorkloadPBRPostFXHero WorkloadID = "pbr-postfx-hero"
	// WorkloadColdStartFirstFrame measures bundle parse through the first
	// complete rendered frame.
	WorkloadColdStartFirstFrame WorkloadID = "cold-start-first-frame"
)

// WorkloadSpec describes a single benchmark workload shared by GoSX Scene3D
// and the Three.js reference harness.
type WorkloadSpec struct {
	ID                WorkloadID `json:"id"`
	Name              string     `json:"name"`
	Description       string     `json:"description"`
	Width             int        `json:"width"`
	Height            int        `json:"height"`
	WarmupFrames      int        `json:"warmupFrames"`
	MeasuredFrames    int        `json:"measuredFrames"`
	MeshCount         int        `json:"meshCount"`
	InstanceCount     int        `json:"instanceCount"`
	RigCount          int        `json:"rigCount"`
	LightCount        int        `json:"lightCount"`
	ShadowCascades    int        `json:"shadowCascades"`
	GPUDriven         bool       `json:"gpuDriven"`
	Occlusion         bool       `json:"occlusion"`
	ClusteredLighting bool       `json:"clusteredLighting"`
	PostFX            []string   `json:"postfx,omitempty"`
	PreferWebGPU      bool       `json:"preferWebGPU"`
}

var canonicalWorkloadList = []WorkloadSpec{
	{
		ID:             WorkloadUniqueMeshes,
		Name:           "1K Unique Meshes",
		Description:    "1,000 distinct draw calls with varied materials and transforms",
		Width:          1280,
		Height:         720,
		WarmupFrames:   30,
		MeasuredFrames: 180,
		MeshCount:      1000,
		LightCount:     2,
		ShadowCascades: 1,
		PreferWebGPU:   true,
	},
	{
		ID:             Workload100KInstances,
		Name:           "100K Instances",
		Description:    "100,000 instanced meshes under GPU-driven frustum and occlusion culling",
		Width:          1280,
		Height:         720,
		WarmupFrames:   30,
		MeasuredFrames: 180,
		InstanceCount:  100000,
		LightCount:     2,
		ShadowCascades: 2,
		GPUDriven:      true,
		Occlusion:      true,
		PreferWebGPU:   true,
	},
	{
		ID:             Workload500SkinnedRigs,
		Name:           "500 Skinned Rigs",
		Description:    "500 animated skeletal crowd figures with per-frame skinning",
		Width:          1280,
		Height:         720,
		WarmupFrames:   30,
		MeasuredFrames: 180,
		RigCount:       500,
		LightCount:     2,
		ShadowCascades: 2,
		PreferWebGPU:   true,
	},
	{
		ID:                WorkloadPBRPostFXHero,
		Name:              "PBR PostFX Hero",
		Description:       "Clustered lights, 3-cascade CSM, SSAO, mip bloom, ACES tonemap, and TAA",
		Width:             1280,
		Height:            720,
		WarmupFrames:      30,
		MeasuredFrames:    180,
		MeshCount:         48,
		LightCount:        25,
		ShadowCascades:    3,
		ClusteredLighting: true,
		PostFX:            []string{"ssao", "bloom", "tonemap", "taa"},
		PreferWebGPU:      true,
	},
	{
		ID:             WorkloadColdStartFirstFrame,
		Name:           "Cold Start First Frame",
		Description:    "Bundle parse and pipeline creation through first complete rendered frame",
		Width:          1280,
		Height:         720,
		WarmupFrames:   0,
		MeasuredFrames: 1,
		MeshCount:      128,
		InstanceCount:  2000,
		LightCount:     3,
		ShadowCascades: 2,
		PostFX:         []string{"bloom", "tonemap"},
		PreferWebGPU:   true,
	},
}

// CanonicalWorkloads returns a fresh copy of the five canonical workloads in
// deterministic order.
func CanonicalWorkloads() []WorkloadSpec {
	out := make([]WorkloadSpec, len(canonicalWorkloadList))
	for i, w := range canonicalWorkloadList {
		out[i] = w
		if len(w.PostFX) > 0 {
			out[i].PostFX = append([]string(nil), w.PostFX...)
		}
	}
	return out
}

// LookupWorkload finds a canonical workload specification by ID.
func LookupWorkload(id WorkloadID) (WorkloadSpec, bool) {
	for _, w := range canonicalWorkloadList {
		if w.ID == id {
			if len(w.PostFX) > 0 {
				w.PostFX = append([]string(nil), w.PostFX...)
			}
			return w, true
		}
	}
	return WorkloadSpec{}, false
}

// Validate checks that a workload specification has coherent positive bounds.
func (w WorkloadSpec) Validate() error {
	if w.ID == "" {
		return fmt.Errorf("workload id must not be empty")
	}
	if w.Width <= 0 || w.Height <= 0 {
		return fmt.Errorf("workload %q viewport must be positive, got %dx%d", w.ID, w.Width, w.Height)
	}
	if w.WarmupFrames < 0 {
		return fmt.Errorf("workload %q warmup frames must be non-negative, got %d", w.ID, w.WarmupFrames)
	}
	if w.MeasuredFrames <= 0 {
		return fmt.Errorf("workload %q measured frames must be positive, got %d", w.ID, w.MeasuredFrames)
	}
	if w.MeshCount < 0 || w.InstanceCount < 0 || w.RigCount < 0 {
		return fmt.Errorf("workload %q geometry counts must be non-negative", w.ID)
	}
	if w.MeshCount+w.InstanceCount+w.RigCount == 0 {
		return fmt.Errorf("workload %q must declare at least one mesh, instance, or rig", w.ID)
	}
	if w.ShadowCascades < 0 || w.ShadowCascades > 4 {
		return fmt.Errorf("workload %q shadow cascades out of [0..4]: %d", w.ID, w.ShadowCascades)
	}
	return nil
}

// BuildSceneProps constructs the deterministic GoSX scene.Props corresponding
// to spec.
func BuildSceneProps(spec WorkloadSpec) (scene.Props, error) {
	if err := spec.Validate(); err != nil {
		return scene.Props{}, err
	}
	switch spec.ID {
	case WorkloadUniqueMeshes:
		return buildUniqueMeshesProps(spec), nil
	case Workload100KInstances:
		return build100KInstancesProps(spec), nil
	case Workload500SkinnedRigs:
		return build500SkinnedRigsProps(spec), nil
	case WorkloadPBRPostFXHero:
		return buildPBRPostFXHeroProps(spec), nil
	case WorkloadColdStartFirstFrame:
		return buildColdStartProps(spec), nil
	default:
		return buildGenericProps(spec), nil
	}
}

func baseProps(spec WorkloadSpec, pos, target scene.Vector3) scene.Props {
	return scene.Props{
		Width:               spec.Width,
		Height:              spec.Height,
		Background:          "#070b12",
		Responsive:          scene.Bool(false),
		PreferWebGPU:        scene.Bool(spec.PreferWebGPU),
		MaxDevicePixelRatio: 1,
		ControlTarget:       target,
		Camera: scene.PerspectiveCamera{
			Position: pos,
			FOV:      55,
			Near:     0.2,
			Far:      400,
		},
	}
}

func buildUniqueMeshesProps(spec WorkloadSpec) scene.Props {
	count := spec.MeshCount
	if count <= 0 {
		count = 1000
	}
	nodes := make([]scene.Node, 0, count+2)
	nodes = append(nodes,
		scene.AmbientLight{Color: "#ffffff", Intensity: 0.3},
		scene.DirectionalLight{
			ID: "bench-unique-sun", Color: "#fff4e0", Intensity: 1.5,
			Direction: scene.Vec3(-0.4, -1, -0.5), CastShadow: spec.ShadowCascades > 0, ShadowSize: 1024,
		},
	)
	palette := []string{"#d4af37", "#5fa3ff", "#e06f8b", "#7ae0c9", "#f2a65a", "#9bd46a"}
	cols := 32
	for i := 0; i < count; i++ {
		x := float64(i%cols-cols/2) * 1.4
		z := -float64(i/cols) * 1.4
		var geom scene.Geometry = scene.BoxGeometry{Width: 0.7, Height: 0.7, Depth: 0.7}
		if i%3 == 1 {
			geom = scene.SphereGeometry{Radius: 0.4, Segments: 16}
		} else if i%3 == 2 {
			geom = scene.CylinderGeometry{RadiusTop: 0.25, RadiusBottom: 0.4, Height: 0.8, Segments: 12}
		}
		nodes = append(nodes, scene.Mesh{
			ID:       fmt.Sprintf("unique-mesh-%04d", i),
			Geometry: geom,
			Material: scene.StandardMaterial{
				Color:     palette[i%len(palette)],
				Roughness: 0.15 + 0.08*float64(i%10),
				Metalness: 0.1 * float64((i/10)%10),
			},
			Position:      scene.Vec3(x, 0.4, z),
			ReceiveShadow: true,
		})
	}
	p := baseProps(spec, scene.Vec3(0, 22, 24), scene.Vec3(0, 0, -20))
	p.Graph = scene.NewGraph(nodes...)
	return p
}

func build100KInstancesProps(spec WorkloadSpec) scene.Props {
	total := spec.InstanceCount
	if total <= 0 {
		total = 100000
	}
	const batches = 4
	perBatch := total / batches
	rem := total % batches
	palette := []string{"#f2a65a", "#6fb7e0", "#9bd46a", "#e06f8b"}
	nodes := []scene.Node{
		scene.AmbientLight{Color: "#ffffff", Intensity: 0.35},
		scene.DirectionalLight{
			ID: "bench-inst-sun", Color: "#fff4e0", Intensity: 1.6,
			Direction: scene.Vec3(-0.4, -1, -0.6), CastShadow: spec.ShadowCascades > 0,
			ShadowSize: 2048, ShadowCascades: max(1, spec.ShadowCascades),
		},
	}
	offset := 0
	for b := 0; b < batches; b++ {
		n := perBatch
		if b == batches-1 {
			n += rem
		}
		if n <= 0 {
			continue
		}
		positions := make([]scene.Vector3, n)
		colors := make([]string, n)
		for i := 0; i < n; i++ {
			idx := offset + i
			positions[i] = scene.Vec3(float64(idx%320)-160, 0.3, -float64(idx/320)*1.2)
			colors[i] = palette[(idx/13)%len(palette)]
		}
		offset += n
		var geom scene.Geometry = scene.BoxGeometry{Width: 0.55, Height: 0.55, Depth: 0.55}
		if b%2 == 1 {
			geom = scene.SphereGeometry{Radius: 0.32, Segments: 12}
		}
		nodes = append(nodes, scene.InstancedMesh{
			ID:            fmt.Sprintf("bench-inst-batch-%d", b),
			Count:         n,
			Geometry:      geom,
			Positions:     positions,
			Colors:        colors,
			CastShadow:    true,
			ReceiveShadow: true,
		})
	}
	p := baseProps(spec, scene.Vec3(0, 18, 22), scene.Vec3(0, 0, -140))
	if spec.GPUDriven {
		p.GPUDriven = &scene.GPUDriven{Occlusion: spec.Occlusion}
	}
	p.Graph = scene.NewGraph(nodes...)
	return p
}

func build500SkinnedRigsProps(spec WorkloadSpec) scene.Props {
	rigs := spec.RigCount
	if rigs <= 0 {
		rigs = 500
	}
	cols := 25
	rows := max(1, (rigs+cols-1)/cols)
	halfW := float64(cols) * 0.5
	halfD := float64(rows) * 0.5
	p := baseProps(spec, scene.Vec3(0, 10, 22), scene.Vec3(0, 1, 0))
	p.Environment = scene.Environment{
		AmbientColor:     "#ffffff",
		AmbientIntensity: 0.35,
		Crowds: []scene.Crowd{{
			ID:     "bench-500-rigs",
			Seed:   17,
			Figure: scene.CrowdFigurePerson,
			Stands: []scene.CrowdStand{{
				ID:        "floor",
				Shape:     scene.CrowdShapeFloor,
				HalfWidth: halfW,
				HalfDepth: halfD,
				Density:   1.0,
				Sections: []scene.CrowdSection{{
					ID:         "main",
					Action:     scene.CrowdCheer,
					Excitement: 0.8,
					Standing:   true,
					Colors:     []scene.CrowdColor{{Color: "#c8102e", Weight: 2}, {Color: "#ffffff", Weight: 1}},
				}},
			}},
		}},
	}
	p.Graph = scene.NewGraph(
		scene.DirectionalLight{
			ID: "bench-rigs-sun", Color: "#fff4e0", Intensity: 1.5,
			Direction: scene.Vec3(-0.3, -1, -0.5), CastShadow: spec.ShadowCascades > 0,
			ShadowSize: 2048, ShadowCascades: max(1, spec.ShadowCascades),
		},
		scene.Mesh{
			ID:       "bench-rigs-floor",
			Geometry: scene.PlaneGeometry{Width: 40, Height: 40},
			Material: scene.StandardMaterial{Color: "#28323c", Roughness: 0.85},
			Rotation: scene.Rotate(-math.Pi/2, 0, 0), ReceiveShadow: true,
		},
	)
	return p
}

func buildPBRPostFXHeroProps(spec WorkloadSpec) scene.Props {
	nodes := []scene.Node{
		scene.DirectionalLight{
			ID: "hero-sun", Color: "#fff1d6", Intensity: 2.2,
			Direction: scene.Vec3(0.35, -1, -0.45), CastShadow: true,
			ShadowSize: 2048, ShadowCascades: max(1, spec.ShadowCascades), ShadowDistance: 60, ShadowBias: 0.002,
		},
		scene.HemisphereLight{ID: "hero-hemi", SkyColor: "#8fb3c8", GroundColor: "#2a2e36", Intensity: 0.45},
		scene.Mesh{
			ID: "hero-floor", Geometry: scene.PlaneGeometry{Width: 40, Height: 40},
			Material: scene.StandardMaterial{Color: "#333c48", Roughness: 0.55, Metalness: 0.1},
			Rotation: scene.Rotate(-math.Pi/2, 0, 0), ReceiveShadow: true,
		},
	}
	pointLights := max(0, spec.LightCount-1)
	for i := 0; i < pointLights; i++ {
		angle := float64(i) / float64(max(1, pointLights)) * 2 * math.Pi
		r := 3.5 + float64(i%3)*3.0
		nodes = append(nodes, scene.PointLight{
			ID:        fmt.Sprintf("hero-pt-%02d", i),
			Color:     []string{"#5fa3ff", "#ff8844", "#7ae0c9", "#f2a65a"}[i%4],
			Intensity: 1.4,
			Position:  scene.Vec3(math.Cos(angle)*r, 2.2, math.Sin(angle)*r),
			Range:     9,
		})
	}
	meshes := max(1, spec.MeshCount)
	for i := 0; i < meshes; i++ {
		angle := float64(i) / float64(meshes) * 2 * math.Pi
		ring := 2.0 + float64(i%4)*2.2
		nodes = append(nodes, scene.Mesh{
			ID:       fmt.Sprintf("hero-orb-%02d", i),
			Geometry: scene.SphereGeometry{Radius: 0.55, Segments: 32},
			Material: scene.StandardMaterial{
				Color:     "#d4af37",
				Roughness: 0.08 + 0.12*float64(i%6),
				Metalness: 0.85,
			},
			Position:      scene.Vec3(math.Cos(angle)*ring, 0.7+0.3*float64(i%3), math.Sin(angle)*ring),
			CastShadow:    true,
			ReceiveShadow: true,
		})
	}
	p := baseProps(spec, scene.Vec3(0, 6.5, 14), scene.Vec3(0, 1, 0))
	p.Environment = scene.Environment{
		AmbientColor:      "#ffffff",
		AmbientIntensity:  0.2,
		ClusteredLighting: spec.ClusteredLighting,
		LightModel:        "physical",
	}
	p.PostFX = scene.PostFX{
		MaxPixels: scene.PostFXMaxPixels720p,
		Effects: []scene.PostEffect{
			scene.SSAO{Radius: 4, Intensity: 0.6},
			scene.Bloom{Mode: "mip", Threshold: 0.9, Strength: 0.25, Radius: 8, Scale: 0.5},
			scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.05},
			scene.TAA{},
		},
	}
	p.Graph = scene.NewGraph(nodes...)
	return p
}

func buildColdStartProps(spec WorkloadSpec) scene.Props {
	p := buildUniqueMeshesProps(WorkloadSpec{
		ID:             spec.ID,
		Width:          spec.Width,
		Height:         spec.Height,
		MeshCount:      max(1, spec.MeshCount),
		ShadowCascades: spec.ShadowCascades,
		PreferWebGPU:   spec.PreferWebGPU,
	})
	if spec.InstanceCount > 0 {
		positions := make([]scene.Vector3, spec.InstanceCount)
		for i := range positions {
			positions[i] = scene.Vec3(float64(i%50)-25, 0.2, -float64(i/50)-4)
		}
		p.Graph.Nodes = append(p.Graph.Nodes, scene.InstancedMesh{
			ID:        "cold-start-instances",
			Count:     spec.InstanceCount,
			Geometry:  scene.BoxGeometry{Width: 0.4, Height: 0.4, Depth: 0.4},
			Positions: positions,
		})
	}
	p.PostFX = scene.PostFX{
		MaxPixels: scene.PostFXMaxPixels720p,
		Effects: []scene.PostEffect{
			scene.Bloom{Mode: "mip", Threshold: 0.9, Strength: 0.2, Radius: 6, Scale: 0.5},
			scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.0},
		},
	}
	return p
}

func buildGenericProps(spec WorkloadSpec) scene.Props {
	if spec.InstanceCount > 0 {
		return build100KInstancesProps(spec)
	}
	if spec.RigCount > 0 {
		return build500SkinnedRigsProps(spec)
	}
	return buildUniqueMeshesProps(spec)
}

// ReferenceConfigJSON marshals spec as deterministic JSON for the Three.js
// reference harness page.
func (w WorkloadSpec) ReferenceConfigJSON() ([]byte, error) {
	if err := w.Validate(); err != nil {
		return nil, err
	}
	return json.Marshal(w)
}
