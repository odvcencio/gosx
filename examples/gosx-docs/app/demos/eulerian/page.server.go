package eulerian

import (
	_ "embed"
	"log"
	"sync"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
)

var Hub = hub.New("eulerian")
var simulation = startRecording()

func init() {
	Hub.MaxClients = 32
	Hub.RequireOrigin = true
	Hub.MaxMessagesPerSecond = 5
	Hub.MaxMessageBurst = 10
	Hub.On("join", func(ctx *hub.Context) {
		simulation.start(ctx.Hub)
	})
	docsapp.RegisterStaticDocsPage("Eulerian Fluid", "Explore a rising dye plume in the native Scene3D fluid simulation.", route.FileModuleOptions{Load: load})
}

func load(ctx *route.RouteContext, _ route.FilePage) (any, error) {
	asset, err := pointStreamAsset()
	if err != nil {
		return nil, err
	}
	ctx.AddHead(server.LifecycleScript("/demos/eulerian/points.js?v=" + asset.hash))
	ctx.Runtime().BindHub("eulerian", "/demos/eulerian/ws", nil)
	return map[string]any{"scene": fluidScene(simulation.latest.Load())}, nil
}

//go:embed dye.sel
var dyeShader []byte

var dyeMaterial = sync.OnceValue(func() *scene.CustomMaterial {
	material, _, err := scene.CompileSelenaPoints(dyeShader, scene.SelenaMaterialOptions{Material: "EulerianDye"})
	if err != nil {
		log.Printf("eulerian demo Selena material: %v", err)
		return nil
	}
	// WebGL draws the native glow splats.
	material.VertexGLSL = ""
	material.FragmentGLSL = ""
	return &material
})

func fluidScene(frame *dyeFrame) scene.Props {
	positions := make([]scene.Vector3, frame.Count)
	sizes := make([]float64, frame.Count)
	for i := range positions {
		p := frame.Positions[3*i : 3*i+3]
		positions[i] = scene.Vec3(float64(p[0]), float64(p[1]), float64(p[2]))
		sizes[i] = float64(frame.Sizes[i])
	}
	baffle := scene.Vec3(
		(float64(baffleLow[0]+baffleHigh[0])*.5-cellsX*.5)*cellWidth,
		float64(baffleLow[1]+baffleHigh[1])*.5*cellWidth,
		(float64(baffleLow[2]+baffleHigh[2])*.5-cellsZ*.5)*cellWidth,
	)
	brass := scene.StandardMaterial{Color: "#d29a5b", Roughness: .38, Metalness: .48}
	return scene.Props{
		Label: "Eulerian fluid scene", AriaLabel: "Live three-dimensional dye plume rising around a brass baffle",
		Width: 1152, Height: 640, Responsive: scene.Bool(true),
		PreferWebGPU: scene.Bool(true), Controls: "orbit",
		Background:    "#030a10",
		Camera:        scene.PerspectiveCamera{Position: scene.Vec3(3.05, 1.55, 4.35), FOV: 42, Near: .08, Far: 40},
		ControlTarget: scene.Vec3(0, .78, 0),
		Environment:   scene.Environment{AmbientColor: "#7fb6c9", AmbientIntensity: .5, Exposure: .98, ToneMapping: "aces"},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "warm-key", Color: "#ffe5cb", Intensity: 1.7, Direction: scene.Vec3(-.5, -.9, -.4)},
			scene.DirectionalLight{ID: "cool-rim", Color: "#89d9fe", Intensity: 1.0, Direction: scene.Vec3(.5, -.35, .65)},
			scene.DirectionalLight{ID: "baffle-rim", Color: "#ffb36b", Intensity: .9, Direction: scene.Vec3(.2, .8, .35)},
			scene.Mesh{
				ID: "basin", Geometry: scene.BoxGeometry{Width: 3.3, Height: .14, Depth: 2.45},
				Position: scene.Vec3(0, -.07, 0), Material: scene.StandardMaterial{Color: "#0a1a24", Roughness: .68, Metalness: .12},
			},
			scene.Mesh{
				ID: "pressure-baffle", Position: baffle, Material: brass,
				Geometry: scene.BoxGeometry{
					Width:  float64(baffleHigh[0]-baffleLow[0]) * cellWidth,
					Height: float64(baffleHigh[1]-baffleLow[1]) * cellWidth,
					Depth:  float64(baffleHigh[2]-baffleLow[2]) * cellWidth,
				},
			},
			scene.Mesh{
				ID: "inlet", Geometry: scene.CylinderGeometry{RadiusTop: .25, RadiusBottom: .25, Height: .08, Segments: 28},
				Position: scene.Vec3(-.18, .04, .06), Material: brass,
			},
			scene.Points{
				ID: "dye", Count: frame.Count, Positions: positions, Sizes: sizes, Live: []string{dyeEvent},
				Color: "#45ddef", Style: scene.PointStyleGlow, Opacity: .5, Size: 6, MaxPixelSize: 14,
				Material: dyeMaterial(),
			},
		),
	}
}
