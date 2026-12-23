package docs

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"sync"

	"m31labs.dev/gosx/scene"
)

const modelURL = "/models/nedo/gosx-nedo-32.mll"

const (
	studyCloth  = "cloth"
	studyGel    = "gel"
	studyShell  = "shell"
	pedestalTop = 0.23
	railHeight  = 2.64
	railDepth   = 0.06
	sheetWidth  = 2.22
	sheetSlices = 24
)

type study struct {
	Slug        string
	Name        string
	Title       string
	Description string
	Action      string
	Recovery    string
	Shader      string
	Kind        scene.DeformableKind
}

var studies = []study{
	{studyCloth, "Cloth", "Vermilion velvet", "A pinned velvet sheet opens into folds as air pushes through it.", "Increase airflow", "Restore airflow", "VermilionVelvet", scene.DeformableCloth},
	{studyGel, "Soft body", "Celadon gel", "A translucent gel block drops onto porcelain and compresses under its own weight.", "Raise the drop", "Use the low drop", "CeladonGel", scene.DeformableSoftBody},
	{studyShell, "Shell", "Drawn bronze", "A ribbed bronze foil bends under load. Brushed highlights follow the changing surface.", "Increase load", "Restore load", "DrawnBronze", scene.DeformableShell},
}

func findStudy(slug string) study {
	for _, item := range studies {
		if item.Slug == slug {
			return item
		}
	}
	return study{}
}

//go:generate go run ./lightgen

//go:embed deformable.sel
var deformableSource []byte

//go:embed deformable-lighting.json
var deformableLighting []byte

var deformableIBL = sync.OnceValues(func() (scene.EnvironmentIBL, error) {
	var lighting scene.EnvironmentIBL
	if err := json.Unmarshal(deformableLighting, &lighting); err != nil {
		return scene.EnvironmentIBL{}, fmt.Errorf("Geometry Zoo lighting: %w", err)
	}
	return lighting, nil
})

var deformableMaterials = sync.OnceValues(func() (map[string]scene.CustomMaterial, error) {
	materials := make(map[string]scene.CustomMaterial, 6)
	for _, name := range []string{"VermilionVelvet", "CeladonGel", "DrawnBronze", "Porcelain", "SatinSteel", "Cyclorama"} {
		options := scene.SelenaSurfaceV3Options{SelenaSurfaceV2Options: scene.SelenaSurfaceV2Options{
			SelenaMaterialOptions: scene.SelenaMaterialOptions{
				Material: name,
				Standard: scene.StandardMaterial{BlendMode: scene.BlendOpaque},
			},
		}}
		switch name {
		case "VermilionVelvet":
			options.Lobes.SheenColor = scene.SelenaSurfaceVec3(0.96, 0.55, 0.40)
			options.Lobes.SheenRoughness = scene.SelenaSurfaceFloat(0.49)
		case "DrawnBronze":
			options.Lobes.Anisotropy = scene.SelenaSurfaceFloat(0.62)
		case "SatinSteel":
			options.Lobes.Anisotropy = scene.SelenaSurfaceFloat(0.45)
		case "CeladonGel":
			options.Standard.Thickness = 0.78
			options.Standard.IOR = scene.Float(1.42)
			options.Standard.AttenuationDistance = 0.7
			options.Standard.AttenuationColor = &[3]float64{0.32, 0.88, 0.65}
		}
		var material scene.CustomMaterial
		var err error
		switch name {
		case "VermilionVelvet", "DrawnBronze", "SatinSteel":
			material, _, err = scene.CompileSelenaSurfaceV3(deformableSource, options)
		default:
			material, _, err = scene.CompileSelenaMaterial(deformableSource, options.SelenaMaterialOptions)
		}
		if err != nil {
			return nil, fmt.Errorf("Geometry Zoo material %s: %w", name, err)
		}
		materials[name] = material
	}
	return materials, nil
})

func deformableScene(specimen study, raised bool) (scene.Props, error) {
	materials, err := deformableMaterials()
	if err != nil {
		return scene.Props{}, err
	}

	lighting, err := deformableIBL()
	if err != nil {
		return scene.Props{}, err
	}
	var wind *scene.Wind
	mesh := scene.Mesh{
		ID: "specimen", Material: materials[specimen.Shader], CastShadow: true,
	}
	simulation := scene.Deformable{
		ID: "specimen-solver", TargetObjectID: mesh.ID, Kind: specimen.Kind,
		Solver: scene.DeformableSolverConfig{
			OptimizerModel: modelURL, CollisionMode: scene.DeformableCollisionDAT,
			Substeps: 2, Iterations: 10, ContactRadius: 0.016, QueryRadius: 0.052, DATRelaxation: 0.84,
		},
	}
	targetY := 1.34
	horizon := "#13263a"
	camera := scene.Vec3(1.50, 2.23, 6.60)
	switch specimen.Kind {
	case scene.DeformableSoftBody:
		simulation.UsePhysicsColliders = true
		horizon = "#112e31"
		height := 1.44
		if raised {
			height = 2.23
		}
		mesh.Geometry = scene.BoxGeometry{Width: 1.3, Height: 0.94, Depth: 1.08}
		mesh.Position = scene.Vec3(0, height, 0)
		simulation.Material = scene.DeformableMaterial{Density: 18, Mu: 2600, Lambda: 7200, Friction: 0.50, Damping: 0.40}
		targetY = 0.90
		camera = scene.Vec3(1.26, 1.87, 5.1)
	case scene.DeformableShell:
		horizon = "#2d212d"
		mesh.Geometry = hangingSheet(true)
		mesh.DoubleSided = true
		simulation.PinnedVertices = railPins()
		simulation.WindCoupling = 1.0
		simulation.Material = scene.DeformableMaterial{
			Density: 185, Thickness: 0.0035, Mu: 5000, Lambda: 7500, BendingStiffness: 0.30,
			Friction: 0.45, Damping: 0.32, PlasticYieldAngle: 0.18, PlasticHardening: 0.35,
		}
		wind = deformationWind(raised, 2.0, 8.5)
	default:
		mesh.Geometry = hangingSheet(false)
		mesh.DoubleSided = true
		simulation.PinnedVertices = railPins()
		simulation.WindCoupling = 0.85
		simulation.Material = scene.DeformableMaterial{
			Density: 94, Thickness: 0.0026, Mu: 2300, Lambda: 1450, BendingStiffness: 0.13,
			Friction: 0.40, Damping: 0.28,
		}
		wind = deformationWind(raised, 1.7, 6.6)
	}

	nodes := []scene.Node{
		scene.DirectionalLight{
			ID: "key", Color: "#fff2e2", Intensity: 2.55, Direction: scene.Vec3(-0.52, -0.76, -0.53),
			CastShadow: true, ShadowSize: 2048, ShadowBias: 0.0008, ShadowDistance: 14, ShadowSoftness: 1.5,
		},
		scene.DirectionalLight{ID: "rim", Color: "#99beff", Intensity: 1.45, Direction: scene.Vec3(0.39, -0.33, 0.84)},
		scene.DirectionalLight{ID: "fill", Color: "#ffcbb3", Intensity: 0.37, Direction: scene.Vec3(0.69, -0.39, -0.68)},
		scene.Mesh{
			ID: "studio-floor", Geometry: scene.BoxGeometry{Width: 190, Height: 0.12, Depth: 190},
			Position: scene.Vec3(0, -0.16, 0), Material: materials["Cyclorama"], ReceiveShadow: true,
		},
		scene.Mesh{
			ID: "porcelain-plinth", Geometry: deformablePlinth(),
			Material: materials["Porcelain"], CastShadow: true, ReceiveShadow: true,
		},
		scene.Mesh{
			ID: "plinth-band", Geometry: scene.BoxGeometry{Width: 2.96, Height: 0.07, Depth: 2.31},
			Position: scene.Vec3(0, -0.035, 0), Material: materials["SatinSteel"], ReceiveShadow: true,
		},
		mesh,
	}
	if specimen.Kind != scene.DeformableSoftBody {
		nodes = append(nodes, supportFrame(materials["SatinSteel"])...)
	}

	return scene.Props{
		Width: 1120, Height: 675, Responsive: scene.Bool(true), FillHeight: scene.Bool(true),
		Background: "#080f1c", AriaLabel: specimen.Title + " in the Geometry Zoo",
		UnsupportedMessage: "Live deformation requires WebGPU.",
		Controls:           "orbit", ControlTarget: scene.Vec3(0, targetY, 0), ControlZoom: scene.Bool(true),
		DragToRotate: scene.Bool(true), AutoRotate: scene.Bool(false), ControlMinDistance: 3.2, ControlMaxDistance: 9,
		PreferWebGPU: scene.Bool(true), RequiredCapabilities: scene.RequireWebGPU(),
		MaxFrameRate: 60, MaxDevicePixelRatio: 1.5,
		Camera: scene.PerspectiveCamera{Position: camera, FOV: 35, Near: 0.1, Far: 110},
		Environment: scene.Environment{
			IBL: lighting, EnvIntensity: 0.55, AmbientColor: "#a1c4eb", AmbientIntensity: 0.19,
			SkyColor: "#bdd8ff", SkyIntensity: 0.24, GroundColor: "#61769d", GroundIntensity: 0.10,
			Sky:  &scene.Sky{Mode: "gradient", TopColor: "#091324", HorizonColor: horizon, BottomColor: horizon, Intensity: 1},
			Wind: wind, LightModel: "physical", ToneMapping: "agx", Exposure: 0.91,
			FogColor: horizon, FogDensity: 0.055,
		},
		Graph:       scene.NewGraph(nodes...),
		Deformables: []scene.Deformable{simulation},
	}, nil
}

func deformablePlinth() scene.BufferGeometry {
	const x, z, edge = 1.55, 1.24, 0.19
	outline := []float64{-x + edge, -z, x - edge, -z, x, -z + edge, x, z - edge, x - edge, z, -x + edge, z, -x, z - edge, -x, -z + edge}
	return scene.ExtrudeGeometry(scene.Shape{Outline: outline}, scene.ExtrudeOptions{
		Depth: pedestalTop, Bevel: true, BevelThickness: 0.025, BevelSize: 0.055, BevelSegments: 3,
	})
}

func deformationWind(raised bool, regular, higher float64) *scene.Wind {
	if raised {
		regular = higher
	}
	return &scene.Wind{Direction: 24, Speed: regular}
}

func hangingSheet(metal bool) scene.BufferGeometry {
	return scene.ParametricGeometry(func(u, v float64) scene.Vector3 {
		x := (u - 0.5) * sheetWidth
		if metal {
			y := railHeight - (1.64+0.09*math.Cos((u-0.5)*math.Pi))*v
			arch := 2*u - 1
			z := railDepth + v*(0.37*arch*arch+0.13*math.Cos(u*math.Pi*4)-0.15*v)
			return scene.Vec3(x*(1-0.13*v), y, z)
		}
		y := railHeight - (1.58+0.29*math.Sin(u*math.Pi))*v
		z := railDepth + v*(0.19*math.Cos((u-0.5)*math.Pi*7)+0.22*math.Sin(v*1.7))
		return scene.Vec3(x, y, z)
	}, sheetSlices, 24)
}

// ParametricGeometry emits its v=0 row first. Pin that full edge to the rail.
func railPins() []int {
	pins := make([]int, sheetSlices+1)
	for i := range pins {
		pins[i] = i
	}
	return pins
}

func supportFrame(material scene.CustomMaterial) []scene.Node {
	return []scene.Node{
		scene.Mesh{
			ID: "clamp-rail", Geometry: scene.CylinderGeometry{RadiusTop: 0.044, RadiusBottom: 0.044, Height: sheetWidth + 0.76, Segments: 28},
			Position: scene.Vec3(0, railHeight, railDepth), Rotation: scene.Euler{Z: math.Pi / 2},
			Material: material, CastShadow: true, ReceiveShadow: true,
		},
		scene.Mesh{
			ID: "frame-left", Geometry: scene.CylinderGeometry{RadiusTop: 0.031, RadiusBottom: 0.036, Height: railHeight - pedestalTop, Segments: 24},
			Position: scene.Vec3(-1.47, (railHeight+pedestalTop)/2, railDepth), Material: material, CastShadow: true,
		},
		scene.Mesh{
			ID: "frame-right", Geometry: scene.CylinderGeometry{RadiusTop: 0.031, RadiusBottom: 0.036, Height: railHeight - pedestalTop, Segments: 24},
			Position: scene.Vec3(1.47, (railHeight+pedestalTop)/2, railDepth), Material: material, CastShadow: true,
		},
	}
}
