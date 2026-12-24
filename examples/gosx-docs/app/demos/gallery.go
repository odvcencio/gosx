package docs

import (
	"fmt"
	"sort"
	"strings"

	beaconDemo "m31labs.dev/gosx/examples/gosx-docs/app/demos/beacon"
	checkersDemo "m31labs.dev/gosx/examples/gosx-docs/app/demos/checkers"
	deformableDemo "m31labs.dev/gosx/examples/gosx-docs/app/demos/deformable"
	eulerianDemo "m31labs.dev/gosx/examples/gosx-docs/app/demos/eulerian"
	htmlSurfaceDemo "m31labs.dev/gosx/examples/gosx-docs/app/demos/html-surface"
	orreryDemo "m31labs.dev/gosx/examples/gosx-docs/app/demos/orrery"
	scene3dDemo "m31labs.dev/gosx/examples/gosx-docs/app/demos/scene3d"
	scene3dBenchDemo "m31labs.dev/gosx/examples/gosx-docs/app/demos/scene3d-bench"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/capability"
)

var demoSummaries = map[string]string{
	"eulerian":      "Paint smoke into a rising plume and change the crosswind.",
	"deformable":    "Orbit a moving collider and compare cloth, gel and shell behavior.",
	"showreel":      "Orbit a compact Physical PBR sculpture assembled from typed Go scene data.",
	"checkers":      "Play a two-seat Chinese Checkers match with Go-checked moves, Selena optics, and CPU turns.",
	"beacon":        "Walk a volcanic shoreline with physical sky, SSR ocean, and volumetric haze, then sail from the jetty.",
	"water":         "Draw ripples and watch Selena Surface v2 bend light through Elio-simulated water.",
	"playground":    "Edit a GoSX component and compile its browser preview as you type.",
	"fluid":         "Drag through a server-computed velocity field and trace its flow.",
	"livesim":       "Drop circles into a physics world shared by every open tab.",
	"collab":        "Edit one Markdown document from two tabs and watch changes converge.",
	"scene3d":       "Turn seven Physical PBR materials under one composed Scene3D light rig.",
	"scene3d-bench": "Compare RenderGraph workloads—clustered lights, GPU culling, and image quality—with measured frame times.",
	"html-surface":  "Orbit HTML panels textured onto geometry inside a 3D scene.",
	"cms":           "Build a block page, inspect its live preview, and publish a validated draft.",
	"rooms":         "Steer a body in a 30 second round against a bot, then see the results.",
	"orrery":        "Pause a 24-second star-system animation and orbit its keyframed scene.",
	"splat-lab":     "Switch between z-up chair and Lego splats, deform them, and generate local PLY jobs.",
}

// demoShows is the one-line "what this shows" on every gallery card. It names
// the capability, not the interaction (demoSummaries covers the interaction).
var demoShows = map[string]string{
	"eulerian":      "A Go fluid solver feeds a Selena density texture in Scene3D.",
	"deformable":    "WebGPU simulates soft bodies with two served Eos NeDO checkpoints.",
	"showreel":      "Typed Go scene data becomes a Physical PBR, post-processed 3D scene with no asset files.",
	"checkers":      "A hub that owns the turn order, with Go-checked rules, Selena materials, bounded CPU search, and replay.",
	"beacon":        "One Go program generates terrain, physical sky, volumetric haze, and SSR/planar open ocean.",
	"water":         "Elio ComputeGraph wave simulation and Selena Surface v2 water optics on WebGPU or WebGL2.",
	"playground":    "The GoSX compiler running on demand, with the result hydrated beside the source.",
	"fluid":         "A server-computed 3D field streamed to the browser as six-bit deltas.",
	"livesim":       "One authoritative simulation timeline shared by every open browser tab.",
	"collab":        "A shared document and live presence synchronized through a hub.",
	"scene3d":       "Lights, clearcoat, and a five-step roughness ladder declared as typed Go for Physical PBR.",
	"scene3d-bench": "RenderGraph workloads—clustered lights, GPU-driven occlusion, and post chains—selected by URL.",
	"html-surface":  "Live HTML and CSS rendered as a textured quad inside a 3D scene.",
	"cms":           "A client-side block editor and a CSRF-protected server action on one page.",
	"rooms":         "A server-run room with lobby, countdown, bots, prediction and reconnect.",
	"orrery":        "Animation channels and material keyframes declared as deterministic data.",
	"splat-lab":     "Scene3D Gaussian splats with low-resolution deformation and an optional Microcosm generation backend.",
}

// demoDocPages names the site doc page that teaches each demo's subject. A
// test checks every href against the docs catalog.
var demoDocPages = map[string]string{
	"eulerian":      "/docs/guides/smoke",
	"deformable":    "/docs/guides/deformables",
	"showreel":      "/docs/scene3d",
	"checkers":      "/docs/hubs",
	"beacon":        "/docs/scene3d",
	"water":         "/docs/scene3d",
	"playground":    "/docs/compiler",
	"fluid":         "/docs/hubs",
	"livesim":       "/docs/hubs",
	"collab":        "/docs/hubs",
	"scene3d":       "/docs/scene3d",
	"scene3d-bench": "/docs/scene3d-performance",
	"html-surface":  "/docs/scene3d",
	"cms":           "/docs/forms",
	"orrery":        "/docs/scene3d",
	"rooms":         "/docs/guides/rooms",
	"splat-lab":     "/docs/guides/splats",
}

var demoGroups = map[string]string{
	"eulerian":      "Live systems",
	"deformable":    "Scenes and materials",
	"showreel":      "Scenes and materials",
	"scene3d":       "Scenes and materials",
	"html-surface":  "Scenes and materials",
	"orrery":        "Scenes and materials",
	"splat-lab":     "Scenes and materials",
	"checkers":      "Games and interaction",
	"rooms":         "Games and interaction",
	"fluid":         "Live systems",
	"livesim":       "Live systems",
	"collab":        "Live systems",
	"playground":    "Application patterns",
	"cms":           "Application patterns",
	"beacon":        "Engine studies",
	"scene3d-bench": "Engine studies",
	"water":         "",
}

var demoSources = map[string][]string{
	"eulerian": {
		"examples/gosx-docs/app/demos/eulerian/flow.go",
		"examples/gosx-docs/app/demos/eulerian/dye.sel",
		"examples/gosx-docs/app/demos/eulerian/density-stream.ts",
		"examples/gosx-docs/cmd/smoke-worker/main.go",
	},
	"deformable": {
		"examples/gosx-docs/app/demos/deformable/scene.go",
		"examples/gosx-docs/app/demos/deformable/page.server.go",
	},
	"showreel": {
		"examples/gosx-docs/app/demos/showreel.go",
		"examples/gosx-docs/app/demos/showreel/page.gsx",
		"examples/gosx-docs/app/demos/showreel/page.server.go",
		"examples/gosx-docs/app/demos/showreel/page.css",
	},
	"checkers": {
		"examples/gosx-docs/app/demos/checkers/compute.go",
		"examples/gosx-docs/app/demos/checkers/generate.go",
		"examples/gosx-docs/app/demos/checkers/match.go",
		"examples/gosx-docs/app/demos/checkers/materials/sources/brushed-steel.sel",
		"examples/gosx-docs/app/demos/checkers/materials/sources/carved-wood.sel",
		"examples/gosx-docs/app/demos/checkers/materials/sources/imperial-jade.sel",
		"examples/gosx-docs/app/demos/checkers/materials/sources/midnight-lacquer.sel",
		"examples/gosx-docs/app/demos/checkers/materials/sources/moon-porcelain.sel",
		"examples/gosx-docs/app/demos/checkers/materials/materials.go",
		"examples/gosx-docs/app/demos/checkers/page.css",
		"examples/gosx-docs/app/demos/checkers/page.gsx",
		"examples/gosx-docs/app/demos/checkers/page.server.go",
		"examples/gosx-docs/app/demos/checkers/policy/policy.go",
		"examples/gosx-docs/app/demos/checkers/previewgen/main.go",
		"examples/gosx-docs/app/demos/checkers/program.go",
		"examples/gosx-docs/app/demos/checkers/policy/checkers-policy.arb",
		"examples/gosx-docs/app/demos/checkers/replay.go",
		"examples/gosx-docs/app/demos/checkers/rules.go",
		"examples/gosx-docs/app/demos/checkers/search.go",
		"examples/gosx-docs/app/demos/checkers/topology.go",
		"examples/gosx-docs/client/checkers-client.ts",
	},
	"beacon": {
		"examples/gosx-docs/app/demos/beacon/beach.go",
		"examples/gosx-docs/app/demos/beacon/ibl-beach/golden-hour.json",
		"examples/gosx-docs/internal/beachgen/beachgen.go",
		"examples/gosx-docs/internal/beachgen/skyibl.go",
		"examples/gosx-docs/app/demos/beacon/page.css",
		"examples/gosx-docs/app/demos/beacon/page.gsx",
		"examples/gosx-docs/app/demos/beacon/page.server.go",
		"examples/gosx-docs/app/demos/beacon/route.config.json",
	},
	"water": {
		"examples/gosx-docs/app/demos/water/cmd/generate-selena-fixtures/main.go",
		"examples/gosx-docs/app/demos/water/diag.go",
		"examples/gosx-docs/app/demos/water/page.css",
		"examples/gosx-docs/app/demos/water/page.gsx",
		"examples/gosx-docs/app/demos/water/page.server.go",
		"examples/gosx-docs/app/demos/water/program.go",
		"examples/gosx-docs/app/demos/water/route.config.json",
		"examples/gosx-docs/app/demos/water/selena_glsl.go",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/caustics.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/compound-shadow.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/displacement.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/drop.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/duck-material.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/normal.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/object-material.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/object-mesh-shadow.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/object-shadow.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/pool.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/seed.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/simulation.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/surface-below.sel",
		"examples/gosx-docs/app/demos/water/shaders/jeantimex-water.selena/surface.sel",
		"examples/gosx-docs/client/water-diag.ts",
	},
	"playground": {
		"examples/gosx-docs/app/demos/playground/cache.go",
		"examples/gosx-docs/app/demos/playground/compile_handler.go",
		"examples/gosx-docs/app/demos/playground/page.css",
		"examples/gosx-docs/app/demos/playground/page.gsx",
		"examples/gosx-docs/app/demos/playground/page.server.go",
		"examples/gosx-docs/app/demos/playground/presets.go",
		"examples/gosx-docs/app/demos/playground/preview_policy.go",
		"examples/gosx-docs/app/demos/playground/route.config.json",
		"examples/gosx-docs/client/playground-editor.ts",
	},
	"fluid": {
		"examples/gosx-docs/app/demos/fluid/page.css",
		"examples/gosx-docs/app/demos/fluid/page.gsx",
		"examples/gosx-docs/app/demos/fluid/page.server.go",
		"examples/gosx-docs/app/demos/fluid/sim.go",
		"examples/gosx-docs/app/demos/fluid/route.config.json",
		"examples/gosx-docs/client/fluid-client.ts",
	},
	"livesim": {
		"examples/gosx-docs/app/demos/livesim/game.go",
		"examples/gosx-docs/app/demos/livesim/page.css",
		"examples/gosx-docs/app/demos/livesim/page.gsx",
		"examples/gosx-docs/app/demos/livesim/page.server.go",
		"examples/gosx-docs/app/demos/livesim/route.config.json",
		"examples/gosx-docs/client/livesim-client.ts",
	},
	"collab": {
		"examples/gosx-docs/app/demos/collab/doc.go",
		"examples/gosx-docs/app/demos/collab/page.css",
		"examples/gosx-docs/app/demos/collab/page.gsx",
		"examples/gosx-docs/app/demos/collab/page.server.go",
		"examples/gosx-docs/app/demos/collab/presence.go",
		"examples/gosx-docs/app/demos/collab/route.config.json",
		"hydrate/hub_document.go",
		"client/runtime/host/hub-document.ts",
	},
	"scene3d": {
		"examples/gosx-docs/app/demos/scene3d/page.css",
		"examples/gosx-docs/app/demos/scene3d/page.gsx",
		"examples/gosx-docs/app/demos/scene3d/page.server.go",
		"examples/gosx-docs/app/demos/scene3d/program.go",
	},
	"scene3d-bench": {
		"examples/gosx-docs/app/demos/scene3d-bench/daylight.go",
		"examples/gosx-docs/app/demos/scene3d-bench/gpu_driven.go",
		"examples/gosx-docs/app/demos/scene3d-bench/page.css",
		"examples/gosx-docs/app/demos/scene3d-bench/page.gsx",
		"examples/gosx-docs/app/demos/scene3d-bench/page.server.go",
		"examples/gosx-docs/app/demos/scene3d-bench/program.go",
		"examples/gosx-docs/app/demos/scene3d-bench/route.config.json",
		"examples/gosx-docs/client/scene3d-bench-client.ts",
	},
	"html-surface": {
		"examples/gosx-docs/app/demos/html-surface/page.css",
		"examples/gosx-docs/app/demos/html-surface/page.gsx",
		"examples/gosx-docs/app/demos/html-surface/page.server.go",
		"examples/gosx-docs/app/demos/html-surface/program.go",
	},
	"cms": {
		"examples/gosx-docs/app/demos/cms/page.css",
		"examples/gosx-docs/app/demos/cms/page.gsx",
		"examples/gosx-docs/app/demos/cms/page.server.go",
		"examples/gosx-docs/app/demos/cms/route.config.json",
		"examples/gosx-docs/client/cms-client.ts",
	},
	"rooms": {
		"examples/gosx-docs/app/demos/rooms/assets.go",
		"examples/gosx-docs/app/demos/rooms/client.html",
		"examples/gosx-docs/app/demos/rooms/page.css",
		"examples/gosx-docs/app/demos/rooms/page.gsx",
		"examples/gosx-docs/app/demos/rooms/page.server.go",
		"examples/gosx-docs/app/demos/rooms/rooms.go",
		"examples/gosx-docs/app/demos/rooms/route.config.json",
		"examples/rooms/client/main_js.go",
		"room/roomtest/bodies.go",
	},
	"splat-lab": {
		"examples/gosx-docs/app/demos/splat-lab/page.gsx",
		"examples/gosx-docs/app/demos/splat-lab/page.server.go",
		"examples/gosx-docs/app/demos/splat-lab/page.css",
		"client/runtime/scene3d/splat-mount-bridge.ts",
		"server/scene_splat_handler.go",
	},
	"orrery": {
		"examples/gosx-docs/app/demos/orrery/page.css",
		"examples/gosx-docs/app/demos/orrery/page.gsx",
		"examples/gosx-docs/app/demos/orrery/page.server.go",
		"examples/gosx-docs/app/demos/orrery/program.go",
	},
}

type DemoGroup struct {
	ID          string
	Title       string
	Description string
	Demos       []DemoDefinition
}

var orderedDemoGroups = []DemoGroup{
	{ID: "scenes-and-materials", Title: "Scenes and materials", Description: "Study Physical PBR, Dispersion-ready optics, lighting rigs, keyframed animation, and HTML textures."},
	{ID: "games-and-interaction", Title: "Games and interaction", Description: "Play a Go-checked board game with Selena materials, or a server-run room against a bot."},
	{ID: "live-systems", Title: "Live systems", Description: "Follow server-owned simulations, shared documents, and presence."},
	{ID: "application-patterns", Title: "Application patterns", Description: "Compile components, edit content, and publish through server actions."},
	{ID: "engine-studies", Title: "Engine studies", Description: "Explore Blackglass Coast (GTAO / SSR, Volumetrics) and benchmark RenderGraph & Clustered lights workloads."},
}

var nonSceneBackends = map[string][]string{
	"playground": {"Server and browser"},
	"fluid":      {"Server and Canvas 2D"},
	"livesim":    {"Server and Canvas 2D"},
	"collab":     {"Server and browser DOM"},
	"cms":        {"Server and browser DOM"},
	"rooms":      {"Server and Canvas 2D"},
}

func GalleryDemos() ([]DemoDefinition, error) {
	demos := Demos()
	for i := range demos {
		props, isScene := scenePropsForDemo(demos[i].Slug)
		if !isScene {
			backends := nonSceneBackends[demos[i].Slug]
			if len(backends) == 0 {
				return nil, fmt.Errorf("demo %q has no backend description", demos[i].Slug)
			}
			demos[i].Backends = append([]string(nil), backends...)
			continue
		}
		verdict := props.SceneIR().BackendCaps
		if verdict == nil || len(verdict.Capable) == 0 {
			return nil, fmt.Errorf("demo %q produced no capable Scene3D backend verdict", demos[i].Slug)
		}
		for _, backend := range verdict.Capable {
			if label := backendLabel(backend); label != "" {
				demos[i].Backends = append(demos[i].Backends, label)
			}
		}
	}
	return demos, nil
}

// CapabilityTag is one capability facet and every demo that covers it.
type CapabilityTag struct {
	Name  string
	Slug  string
	Demos []DemoDefinition
}

// CapabilityIndex inverts the demos' Facets into a catalog of capabilities.
// Tags are ordered by how many demos cover them, then by name, so the index is
// stable and the broad tags come first.
func CapabilityIndex(demos []DemoDefinition) []CapabilityTag {
	byName := map[string]*CapabilityTag{}
	var order []string
	for _, demo := range demos {
		for _, facet := range demo.Facets {
			tag, ok := byName[facet]
			if !ok {
				tag = &CapabilityTag{Name: facet, Slug: capabilitySlug(facet)}
				byName[facet] = tag
				order = append(order, facet)
			}
			tag.Demos = append(tag.Demos, demo)
		}
	}
	sort.SliceStable(order, func(i, j int) bool {
		a, b := byName[order[i]], byName[order[j]]
		if len(a.Demos) != len(b.Demos) {
			return len(a.Demos) > len(b.Demos)
		}
		return a.Name < b.Name
	})
	tags := make([]CapabilityTag, 0, len(order))
	for _, name := range order {
		tags = append(tags, *byName[name])
	}
	return tags
}

func capabilitySlug(name string) string {
	var b strings.Builder
	dash := false
	for _, r := range strings.ToLower(name) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			dash = false
		} else if !dash && b.Len() > 0 {
			b.WriteByte('-')
			dash = true
		}
	}
	return strings.TrimSuffix(b.String(), "-")
}

func FeaturedGalleryDemos(demos []DemoDefinition) []DemoDefinition {
	return galleryShowcaseDemos(demos)
}

func galleryShowcaseDemos(demos []DemoDefinition) []DemoDefinition {
	// An explicitly featured, unranked demo is the new flagship. This lets a
	// focused demo land without editing the existing ranked catalog entries.
	for _, demo := range demos {
		if demo.Status == "featured" && demo.ShowcaseRank == 0 {
			return []DemoDefinition{demo}
		}
	}

	featured := make([]DemoDefinition, 0, 4)
	for rank := 1; rank <= 4; rank++ {
		for _, demo := range demos {
			if demo.ShowcaseRank == rank {
				featured = append(featured, demo)
				break
			}
		}
	}
	return featured
}

func galleryAdditionalDemos(demos []DemoDefinition) []DemoDefinition {
	featured := make(map[string]bool)
	for _, demo := range galleryShowcaseDemos(demos) {
		featured[demo.Slug] = true
	}

	additional := make([]DemoDefinition, 0, len(demos)-len(featured))
	for _, demo := range demos {
		if featured[demo.Slug] {
			continue
		}
		if demo.Status == "featured" {
			demo.Status = "live"
		}
		additional = append(additional, demo)
	}
	return additional
}

func GroupedGalleryDemos(demos []DemoDefinition) []DemoGroup {
	groups := make([]DemoGroup, len(orderedDemoGroups))
	for i, group := range orderedDemoGroups {
		groups[i] = DemoGroup{ID: group.ID, Title: group.Title, Description: group.Description}
	}
	groupIndex := make(map[string]int, len(groups))
	for i, group := range groups {
		groupIndex[group.Title] = i
	}
	featured := make(map[string]bool)
	for _, demo := range galleryShowcaseDemos(demos) {
		featured[demo.Slug] = true
	}
	for _, demo := range demos {
		if featured[demo.Slug] {
			continue
		}
		if demo.Status == "featured" {
			demo.Status = "live"
		}
		index, ok := groupIndex[demo.Group]
		if !ok {
			continue
		}
		groups[index].Demos = append(groups[index].Demos, demo)
	}
	result := make([]DemoGroup, 0, len(groups))
	for _, group := range groups {
		if len(group.Demos) > 0 {
			result = append(result, group)
		}
	}
	return result
}

func scenePropsForDemo(slug string) (scene.Props, bool) {
	switch slug {
	case "deformable":
		props := deformableDemo.SceneConfigForOptions(deformableDemo.DemoOptions{}).Scene
		props.RequiredCapabilities = scene.RequireWebGPU()
		return props, true
	case "eulerian":
		props, err := eulerianDemo.SmokeScene()
		return props, err == nil
	case "showreel":
		return DemoShowreelProgram(), true
	case "checkers":
		return checkersDemo.ShowcaseScene(), true
	case "beacon":
		return beaconDemo.BlackglassBeachProgram("shore", "golden-hour"), true
	case "water":
		// The Water page authors Scene3D with typed JSX elements. This matching
		// capability probe carries the same WaterSystem passes into SceneIR.
		return scene.Props{Graph: scene.NewGraph(scene.WaterSystem{
			ID: "water-main", Resolution: 256, SurfaceResolution: 48,
			ObjectTextureResolutionMode: "viewport", ObjectTexturePixelBudget: 786432,
			ObjectShadowResolution: 512, ActiveObject: "Sphere", ObjectKind: "sphere",
			Caustics: true, Reflection: true, Refraction: true,
		})}, true
	case "scene3d":
		return scene3dDemo.GeometryZooProgram(), true
	case "scene3d-bench":
		return scene3dBenchDemo.BenchPBRHeavyScene(), true
	case "html-surface":
		return htmlSurfaceDemo.HTMLSurfaceProgram(), true
	case "splat-lab":
		return scene.Props{}, true
	case "orrery":
		return orreryDemo.LodestarMeridianProgram(), true
	default:
		return scene.Props{}, false
	}
}

func backendLabel(backend capability.Backend) string {
	switch backend {
	case capability.BackendWebGPU:
		return "WebGPU"
	case capability.BackendWebGL:
		return "WebGL2"
	case capability.BackendCanvas2D:
		return "Canvas 2D"
	default:
		return ""
	}
}
