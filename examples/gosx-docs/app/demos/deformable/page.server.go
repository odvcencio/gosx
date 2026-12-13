package deformable

import (
	"net/url"
	"strconv"

	"m31labs.dev/gosx"
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
)

type sceneChoice struct {
	Label   string
	Slug    string
	Href    string
	Current bool
}

func shortLabel(slug, fallback string) string {
	switch slug {
	case MaterialVelvetSheen:
		return "Velvet"
	case MaterialBacklitSilk:
		return "Silk"
	case MaterialHeavyWool:
		return "Wool"
	case MaterialBrushedAlloy:
		return "Alloy"
	case LightingAtelier:
		return "Daylight"
	case LightingChiaroscuro:
		return "Amber"
	case LightingCyberSilk:
		return "Neon"
	default:
		return fallback
	}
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
	// A selected K is a fixed comparison budget. Adaptive tiers would
	// silently change the experiment as the browser frame rate fluctuates.
	config.Scene.QualityLadder = nil
	config.Scene.QualityStartRung = 0
	config.Scene.Deformables[0].Solver.TierIterations = nil
	config.Scene.Label = config.Title
	config.Scene.AriaLabel = config.Title + ", live Scene3D simulation"
	config.Scene.Deformables[0].Solver.OptimizerModel = config.WeightsURL
	config.Scene.Deformables[0].Solver.WaitForOptimizer = true
	ctx.AddHead(gosx.RawHTML(`<link rel="preload" href="` + config.WeightsURL + `" as="fetch" crossorigin="anonymous">`))
	config.Scene.RequiredCapabilities = scene.RequireWebGPU()
	config.Scene.UnsupportedMessage = "Live deformable simulation requires WebGPU."

	material := ""
	if opts.Material != "" {
		material = NormalizeMaterialPreset(opts.Material, config.Preset)
	}
	lighting := NormalizeLightingMood(opts.Lighting)
	configureStudio(&config.Scene, config.Preset, lighting)
	if err := applyStudioMaterial(&config.Scene, config.Preset, NormalizeMaterialPreset(material, config.Preset)); err != nil {
		return nil, err
	}
	selection := func(preset, model string, iterations int, surface, light string) string {
		query := url.Values{
			"preset": {preset},
			"model":  {model},
			"k":      {strconv.Itoa(iterations)},
		}
		if surface != "" {
			query.Set("material", surface)
		}
		query.Set("lighting", light)
		return "/demos/deformable?" + query.Encode()
	}
	presets := make([]sceneChoice, 0, len(config.Tabs))
	for _, tab := range config.Tabs {
		presets = append(presets, sceneChoice{
			Label:   tab.ShortTitle,
			Href:    selection(tab.Slug, model, config.Iterations, material, lighting),
			Current: tab.Active,
		})
	}
	budgets := make([]sceneChoice, 0, len(config.TierButtons))
	for _, tier := range config.TierButtons {
		budgets = append(budgets, sceneChoice{
			Label:   strconv.Itoa(tier.Iterations),
			Href:    selection(config.Preset, model, tier.Iterations, material, lighting),
			Current: tier.Active,
		})
	}

	var surfaces, lights []sceneChoice
	for _, surface := range MaterialButtonsForPreset(NormalizeMaterialPreset(material, config.Preset)) {
		surfaces = append(surfaces, sceneChoice{
			Label:   shortLabel(surface.Slug, surface.Label),
			Slug:    surface.Slug,
			Href:    selection(config.Preset, model, config.Iterations, surface.Slug, lighting),
			Current: surface.Active,
		})
	}
	for _, light := range LightingButtonsForMood(lighting) {
		lights = append(lights, sceneChoice{
			Label:   shortLabel(light.Slug, light.Label),
			Slug:    light.Slug,
			Href:    selection(config.Preset, model, config.Iterations, material, light.Slug),
			Current: light.Active,
		})
	}

	modelWidth := "96"
	if model == LiteOptimizerModel {
		modelWidth = "32"
	}
	solverSummary := "Solver settings · " + strconv.Itoa(config.Iterations) + " iterations · " + modelWidth + "-wide"

	return map[string]any{
		"solverSummary": solverSummary,
		"replay":        selection(config.Preset, model, config.Iterations, material, lighting),
		"surfaces":      surfaces,
		"lights":        lights,
		"scene":         config.Scene,
		"title":         config.Title,
		"summary":       config.Summary,
		"preset":        config.Preset,
		"model":         model,
		"presets":       presets,
		"budgets":       budgets,
		"models": []sceneChoice{
			{
				Label:   "96-wide · 216 KB",
				Href:    selection(config.Preset, DefaultOptimizerModel, config.Iterations, material, lighting),
				Current: model == DefaultOptimizerModel,
			},
			{
				Label:   "32-wide · 30 KB",
				Href:    selection(config.Preset, LiteOptimizerModel, config.Iterations, material, lighting),
				Current: model == LiteOptimizerModel,
			},
		},
	}, nil
}
