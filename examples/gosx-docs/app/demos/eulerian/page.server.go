package eulerian

import (
	_ "embed"
	"math"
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
	Hub.Latch(dyeEvent)
	Hub.Broadcast(dyeEvent, simulation.dyeFrame())
	Hub.On("join", func(ctx *hub.Context) {
		simulation.start(ctx.Hub)
	})
	docsapp.RegisterStaticDocsPage("Eulerian Fluid", "Watch a rising smoke plume shed vortices around a cylinder in Scene3D.", route.FileModuleOptions{Load: load})
}

func load(ctx *route.RouteContext, _ route.FilePage) (any, error) {
	asset, err := densityStreamAsset()
	if err != nil {
		return nil, err
	}
	material, err := dyeMaterial()
	if err != nil {
		return nil, err
	}
	ctx.AddHead(server.LifecycleScript("/demos/eulerian/density.js?v=" + asset.hash))
	ctx.Runtime().BindHub("eulerian", "/demos/eulerian/ws", nil)
	return map[string]any{"scene": fluidScene(material)}, nil
}

//go:embed dye.sel
var dyeShader []byte

var dyeMaterial = sync.OnceValues(func() (scene.CustomMaterial, error) {
	material, _, err := scene.CompileSelenaMaterial(dyeShader, scene.SelenaMaterialOptions{
		Material: "EulerianDye",
		Uniforms: map[string]any{
			"densityField": scene.DataTextureRef("eulerian-smoke"),
			"fieldSize":    [2]float64{cellsX, cellsY},
			"obstacle":     [3]float64{cylinderX, cylinderY, cylinderRadius},
		},
	})
	return material, err
})

func fluidScene(material scene.CustomMaterial) scene.Props {
	return scene.Props{
		Label: "Cylinder wake", AriaLabel: "False color view of live smoke curling around a fixed circular obstacle",
		Width: cellsX * 10, Height: cellsY * 10, Responsive: scene.Bool(true),
		PreferWebGPU: scene.Bool(true), Background: "#090816",
		// The plane fills the viewport and Selena filters the obstacle edge.
		MSAASamples: 1,
		OrthographicCamera: &scene.OrthographicCamera{
			Position: scene.Vec3(0, 0, 8), Left: -cellsX / 2.0, Right: cellsX / 2.0,
			Bottom: -cellsY / 2.0, Top: cellsY / 2.0, Near: .1, Far: 20,
		},
		Graph: scene.NewGraph(scene.Mesh{
			ID: "smoke-density", Geometry: scene.PlaneGeometry{Width: cellsX, Height: cellsY},
			Rotation: scene.Euler{X: math.Pi / 2}, Material: material, Pickable: scene.Bool(false),
		}),
	}
}
