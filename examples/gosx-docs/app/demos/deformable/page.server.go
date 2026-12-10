package deformable

import (
	"net/url"
	"strconv"

	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
)

type sceneChoice struct {
	Label   string
	Href    string
	Current bool
}

func init() {
	docsapp.RegisterStaticDocsPage(
		"Scene3D Deformables",
		"Explore cloth, soft bodies, and elastoplastic shells with the Eos NeDO optimizer.",
		route.FileModuleOptions{Load: loadDeformableDemo},
	)
}

func loadDeformableDemo(ctx *route.RouteContext, _ route.FilePage) (any, error) {
	model := DefaultOptimizerModel
	if ctx.Query("model") == LiteOptimizerModel {
		model = LiteOptimizerModel
	}

	iterations, _ := strconv.Atoi(ctx.Query("k"))
	opts := DemoOptions{
		Preset:         ctx.Query("preset"),
		OptimizerModel: model,
		Iterations:     iterations,
		Material:       ctx.Query("material"),
		Lighting:       ctx.Query("lighting"),
	}
	config := SceneConfigForOptions(opts)
	config.Scene.Label = config.Title
	config.Scene.AriaLabel = config.Title + ", live Scene3D simulation"
	config.Scene.Deformables[0].Solver.OptimizerModel = config.WeightsURL
	config.Scene.RequiredCapabilities = scene.RequireWebGPU()
	config.Scene.UnsupportedMessage = "Live deformable simulation requires WebGPU."

	selection := func(preset, model string, iterations int) string {
		query := url.Values{
			"preset": {preset},
			"model":  {model},
			"k":      {strconv.Itoa(iterations)},
		}
		return "/demos/deformable?" + query.Encode()
	}
	presets := make([]sceneChoice, 0, len(config.Tabs))
	for _, tab := range config.Tabs {
		presets = append(presets, sceneChoice{
			Label: tab.ShortTitle, Href: selection(tab.Slug, model, config.Iterations), Current: tab.Active,
		})
	}
	budgets := make([]sceneChoice, 0, len(config.TierButtons))
	for _, tier := range config.TierButtons {
		budgets = append(budgets, sceneChoice{
			Label: tier.Label, Href: selection(config.Preset, model, tier.Iterations), Current: tier.Active,
		})
	}

	return map[string]any{
		"scene": config.Scene, "title": config.Title, "summary": config.Summary,
		"model": model, "presets": presets, "budgets": budgets,
		"models": []sceneChoice{
			{Label: "96-wide · 216 KB", Href: selection(config.Preset, DefaultOptimizerModel, config.Iterations), Current: model == DefaultOptimizerModel},
			{Label: "32-wide · 30 KB", Href: selection(config.Preset, LiteOptimizerModel, config.Iterations), Current: model == LiteOptimizerModel},
		},
	}, nil
}
