package eulerian

import (
	_ "embed"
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

const tankWidth, tankHeight, tankDepth = cellsX * cellWidth, cellsY * cellWidth, cellsZ * cellWidth

var dyeMaterial = sync.OnceValues(func() (scene.CustomMaterial, error) {
	material, _, err := scene.CompileSelenaMaterial(dyeShader, scene.SelenaMaterialOptions{
		Material: "EulerianDye",
		Standard: scene.StandardMaterial{Color: "#147e82", BlendMode: scene.BlendAlpha},
		Uniforms: map[string]any{
			"densityField": scene.DataTextureRef("eulerian-density"),
			"tankMin":      [3]float64{-tankWidth / 2, 0, -tankDepth / 2},
			"tankMax":      [3]float64{tankWidth / 2, tankHeight, tankDepth / 2},
			"baffleMin":    baffleCorner(baffleLow),
			"baffleMax":    baffleCorner(baffleHigh),
		},
	})
	return material, err
})

func baffleCorner(cell [3]int) [3]float64 {
	return [3]float64{
		float64(cell[0])*cellWidth - tankWidth/2,
		float64(cell[1]) * cellWidth,
		float64(cell[2])*cellWidth - tankDepth/2,
	}
}

func fluidScene(material scene.CustomMaterial) scene.Props {
	low, high := baffleCorner(baffleLow), baffleCorner(baffleHigh)
	baffle := scene.Vec3(
		(low[0]+high[0])/2,
		(low[1]+high[1])/2,
		(low[2]+high[2])/2,
	)
	nodes := fluidApparatus(baffle)
	nodes = append(nodes, scene.Mesh{
		ID: "dye-volume", Position: scene.Vec3(0, tankHeight/2, 0),
		Geometry: scene.BoxGeometry{Width: tankWidth, Height: tankHeight, Depth: tankDepth},
		Material: material, DepthWrite: scene.Bool(false), Pickable: scene.Bool(false),
	})
	return scene.Props{
		Label: "Eulerian fluid scene", AriaLabel: "A live dye plume mixing with water around a submerged baffle",
		Width: 1152, Height: 640, Responsive: scene.Bool(true),
		PreferWebGPU: scene.Bool(true), Controls: "orbit",
		Background:    "#2e464e",
		Camera:        scene.PerspectiveCamera{Position: scene.Vec3(3.45, 3.15, 5.75), FOV: 34, Near: .08, Far: 40},
		ControlTarget: scene.Vec3(0, 1.11, 0),
		// Keep the orbit camera outside the volume proxy.
		ControlMinDistance: 2.75,
		Environment:        scene.Environment{AmbientColor: "#a9ccc9", AmbientIntensity: .42, Exposure: .84, ToneMapping: "aces"},
		Graph:              scene.NewGraph(nodes...),
	}
}
