package eulerian

import (
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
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
	ctx.Runtime().BindHub("eulerian", "/demos/eulerian/ws", nil)
	return map[string]any{"scene": fluidScene(simulation.latest.Load())}, nil
}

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
	brass := scene.StandardMaterial{Color: "#ba8252", Roughness: .43, Metalness: .42}
	return scene.Props{
		Label: "Eulerian fluid scene", AriaLabel: "Live three-dimensional dye plume rising around a brass baffle",
		Width: 1056, Height: 586, Responsive: scene.Bool(true),
		PreferWebGPU: scene.Bool(true), Controls: "orbit",
		Background:    "#050e17",
		Camera:        scene.PerspectiveCamera{Position: scene.Vec3(3.75, 2.85, 4.85), FOV: 36, Near: .08, Far: 40},
		ControlTarget: scene.Vec3(0, .72, 0),
		Environment:   scene.Environment{AmbientColor: "#9fcbdc", AmbientIntensity: .65, Exposure: 1.1, ToneMapping: "aces"},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "warm-key", Color: "#ffe5cb", Intensity: 2.1, Direction: scene.Vec3(-.5, -.9, -.5)},
			scene.DirectionalLight{ID: "cool-rim", Color: "#89d9fe", Intensity: 1.2, Direction: scene.Vec3(.4, -.4, .7)},
			scene.Mesh{
				ID: "basin", Geometry: scene.BoxGeometry{Width: 2.83, Height: .15, Depth: 2.11},
				Position: scene.Vec3(0, -.075, 0), Material: scene.StandardMaterial{Color: "#264555", Roughness: .56, Metalness: .22},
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
				Color: "#60f0ca", Style: scene.PointStyleGlow, Opacity: .7, Size: 8, MinPixelSize: 3, MaxPixelSize: 28,
			},
		),
	}
}
