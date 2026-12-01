package docs

import (
	"encoding/json"

	"m31labs.dev/gosx"
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
)

func init() {
	docsapp.RegisterStaticDocsPage(
		"Scene3D Bench",
		"Live frame timing and GPU information for Scene3D workloads, including a desert natural history museum.",
		route.FileModuleOptions{
			Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
				workload := workloadLabel(ctx.Query("workload"))
				props := BenchScene(workload)
				poster := "/demos/posters/scene3d-bench.webp"
				posterWidth, posterHeight := 761, 588
				var plan, resolution string
				stressLights := false
				city := workload == "gpu-driven" || workload == "instanced-classic"
				backend := ctx.Query("backend")
				streamed := ctx.Query("detail") != "rgba8" && backend != "webgl"
				if workload == "daylight-interior" || city {
					if ctx.Query("resolution") == "1080p" {
						resolution = "1080p"
						props.Width, props.Height = 1920, 1080
						props.Responsive, props.FillHeight = scene.Bool(false), scene.Bool(false)
						props.MaxDevicePixelRatio = 1
					}
					switch backend {
					case "webgpu":
						props.RequiredCapabilities = scene.RequireWebGPU()
					case "webgl":
						props.PreferWebGPU = scene.Bool(false)
						props.ForceWebGL, props.RequireWebGL = scene.Bool(true), scene.Bool(true)
					}
				}
				if city && ctx.Query("materials") == "stone" {
					if err := applyCityStoneBands(&props, streamed); err != nil {
						return nil, err
					}
				}
				if workload == "daylight-interior" {
					poster = "/demos/posters/scene3d-daylight.webp"
					posterWidth, posterHeight = 768, 432
					if ctx.Query("probes") == "off" {
						props.Environment.Probes = nil
					}
					if ctx.Query("lights") == "stress" {
						stressLights = true
						addMuseumStressLights(&props)
						props.Environment.ClusteredLighting = ctx.Query("clustered") != "off"
					}
					reference := ctx.Query("taa-reference")
					temporalFixtures := reference == "stress" || reference == "4x" || reference == "16x"
					if ctx.Query("taa-motion") == "on" || temporalFixtures {
						addMuseumMotion(&props)
					}
					if temporalFixtures {
						addMuseumTemporalFixtures(&props)
						// Include all sampled models in the first complete frame.
						props.RenderBeforeModels = scene.Bool(false)
					}
					if resolution == "1080p" && ctx.Query("taa-upscale") == "720p" {
						props.PostFX.MaxPixels = scene.PostFXMaxPixels720p
						for i, effect := range props.PostFX.Effects {
							if taa, ok := effect.(scene.TAA); ok {
								taa.Upscale = true
								props.PostFX.Effects[i] = taa
							}
						}
					}
					if resolution == "1080p" && backend == "webgpu" {
						switch reference {
						case "4x":
							setMuseumReferenceResolution(&props, 2)
						case "16x":
							setMuseumReferenceResolution(&props, 4)
						}
					}
					// Both models gate the first complete frame. The runtime
					// already preloads the first model in declaration order.
					ctx.AddHead(gosx.RawHTML(`<link rel="preload" href="` + museumFossils + `" as="fetch" crossorigin="anonymous">`))
					if ctx.Query("detail") == "off" {
						for _, name := range []string{"sandstone.jpg", "sandstone-normal.png"} {
							ctx.AddHead(gosx.RawHTML(`<link rel="preload" href="` + museumAssets + name + `" as="image" crossorigin="anonymous">`))
						}
					} else {
						if err := applyMuseumStoneBands(&props, streamed); err != nil {
							return nil, err
						}
						if !streamed {
							ctx.AddHead(gosx.RawHTML(`<link rel="preload" href="` + museumStoneDetail + `" as="fetch" crossorigin="anonymous">`))
						}
					}
					timeline := galleryTimeline()
					if temporalFixtures {
						timeline = museumTemporalTimeline()
						if ctx.Query("taa-pan") == "on" {
							addMuseumWirePan(timeline)
						}
					}
					encoded, err := json.Marshal(timeline)
					if err != nil {
						return nil, err
					}
					plan = string(encoded)
				}
				docsapp.AddScenePosterPreload(ctx, poster)
				return map[string]any{
					"scene":             props,
					"workload":          workload,
					"poster":            poster,
					"posterWidth":       posterWidth,
					"posterHeight":      posterHeight,
					"galleryTimeline":   plan,
					"galleryResolution": resolution,
					"galleryStress":     stressLights,
					"clientScriptURL":   "/scene3d-bench-client.js?release=" + gosx.Version,
				}, nil
			},
		},
	)
}

// workloadLabel returns a human-readable name for the selected workload,
// defaulting to "mixed" when the query param is empty or unknown. Kept in
// sync with the BenchScene dispatch table in program.go.
func workloadLabel(workload string) string {
	switch workload {
	case "static":
		return "static"
	case "pbr-heavy":
		return "pbr-heavy"
	case "pbr-lobes":
		return "pbr-lobes"
	case "volumetrics":
		return "volumetrics"
	case "thick-lines":
		return "thick-lines"
	case "particles":
		return "particles"
	case "mesh-swarm":
		return "mesh-swarm"
	case "particles-storm":
		return "particles-storm"
	case "gpu-driven":
		return "gpu-driven"
	case "instanced-classic":
		return "instanced-classic"
	case "crowd":
		return "crowd"
	case "terrain":
		return "terrain"
	case "image-quality":
		return "image-quality"
	case "daylight-interior":
		return "daylight-interior"
	case "mixed", "":
		return "mixed"
	default:
		return "mixed"
	}
}
