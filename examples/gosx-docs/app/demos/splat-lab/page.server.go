package splatlab

import (
	"strings"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
)

func init() {
	docsapp.RegisterStaticDocsPage("Gaussian splat lab", "Generate, deform, and share Gaussian splats.", route.FileModuleOptions{Load: loadSplatLab})
}

func loadSplatLab(ctx *route.RouteContext, _ route.FilePage) (any, error) {
	preset := "chair"
	if ctx != nil && ctx.Request != nil && ctx.Request.URL != nil && strings.EqualFold(ctx.Request.URL.Query().Get("preset"), "lego") {
		preset = "lego"
	}
	id, title, asset := "chair", "A carved wooden chair", "chair.ply"
	if preset == "lego" {
		id, title, asset = "lego", "Colorful building bricks", "lego.ply"
	}
	deform := &scene.SplatDeformConfig{Enabled: true, YoungsModulus: 12000, PoissonRatio: 0.3, Density: 600, FloorY: -0.9, GridRes: 5}
	splat := scene.SplatIR{
		ID:                id,
		Src:               "/assets/" + asset,
		FallbackPosterURL: "/demos/posters/splat-lab.webp",
		UpAxis:            "z",
		Deformable:        deform,
	}
	props := scene.Props{
		Width:              960,
		Height:             600,
		Label:              "Gaussian splat studio",
		AriaLabel:          title + " interactive Gaussian splat scene",
		Background:         "#0b0e14",
		Controls:           "orbit",
		Responsive:         scene.Bool(true),
		FillHeight:         scene.Bool(true),
		PreferWebGPU:       scene.Bool(true),
		ControlTarget:      scene.Vec3(0, 0, 0),
		ControlMinDistance: 1.2,
		ControlMaxDistance: 12,
		MaxFPS:             60,
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0.25, 0.85, 3.3),
			FOV:      45,
			Near:     0.05,
			Far:      50,
		},
		Splats: []scene.SplatIR{splat},
	}
	return map[string]any{
		"preset": preset, "activeSplatID": id, "asset": asset, "title": title,
		"jobStatus": "Ready · local splat assets", "youngsModulus": 12000,
		"scene": props,
	}, nil
}
