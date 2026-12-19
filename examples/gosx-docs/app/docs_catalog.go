package docs

import (
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

// DocEntry is one public documentation guide. The catalog is the source of
// truth for search, persistent navigation, and sitemap generation.
type DocEntry struct {
	Title       string
	Href        string
	Description string
	Section     string
	Source      string
	Keywords    []string
	// Demo, when non-empty, is the slug of the catalog demo that proves this
	// guide's subject live in the browser. The docs shell renders a "See it
	// live" link from it, and the demos index mirrors it back as related
	// guides. Only set it when the demo genuinely exercises the capability
	// the guide documents; the cross-link tests enforce the pairing.
	Demo string
}

// DocSection groups guides into a stable learning path.
type DocSection struct {
	ID          string
	Title       string
	Description string
	Entries     []DocEntry
}

// DocSearchResult is a catalog entry ranked for a server-rendered query.
type DocSearchResult struct {
	Entry DocEntry
	Score int
}

var docsCatalog = []DocSection{
	{
		ID:          "start",
		Title:       "Start & foundations",
		Description: "Install GoSX, learn both component styles, and understand the compiler contract.",
		Entries: []DocEntry{
			{
				Title:       "Getting started",
				Href:        "/docs/getting-started",
				Description: "Create, run, and understand a GoSX project from the first command.",
				Section:     "start",
				Source:      "examples/gosx-docs/app/docs/getting-started/page.gsx",
				Keywords:    []string{"install", "quickstart", "init", "setup", "project"},
			},
			{
				Title:       "Your first GoSX app",
				Href:        "/docs/your-first-app",
				Description: "Add server data, an island, a realtime hub, and a lit Scene3D in four short steps.",
				Section:     "start",
				Source:      "examples/gosx-docs/app/docs/your-first-app/page.gsx",
				Keywords:    []string{"tutorial", "server data", "counter", "hub", "scene3d", "first app"},
			},
			{
				Title:       "Typed component proof",
				Href:        "/docs/typed-live",
				Description: "The production-rendered strict component route behind this site.",
				Section:     "start",
				Source:      "examples/gosx-docs/app/docs/typed-live/page.gsx",
				Keywords:    []string{"strict", "typed", "tsx", "production", "proof", "props"},
			},
			{
				Title:       "Components",
				Href:        "/docs/components",
				Description: "Choose between strict typed components and the established Go-function style.",
				Section:     "start",
				Source:      "examples/gosx-docs/app/docs/components/page.gsx",
				Keywords:    []string{"component", "props", "strict", "tsx", "legacy", "markup"},
				Demo:        "playground",
			},
			{
				Title:       "Compiler",
				Href:        "/docs/compiler",
				Description: "Follow GSX through parsing, validation, lowering, type checks, and rendering.",
				Section:     "start",
				Source:      "examples/gosx-docs/app/docs/compiler/page.gsx",
				Keywords:    []string{"compiler", "grammar", "parser", "tree-sitter", "ir", "diagnostics"},
				Demo:        "playground",
			},
		},
	},
	{
		ID:          "server",
		Title:       "Server applications",
		Description: "Route requests, mutate data, protect users, stream work, and ship the result.",
		Entries: []DocEntry{
			{
				Title:       "Routing",
				Href:        "/docs/routing",
				Description: "File routes, layouts, dynamic parameters, loaders, actions, and route configuration.",
				Section:     "server",
				Source:      "examples/gosx-docs/app/docs/routing/page.gsx",
				Keywords:    []string{"routes", "layouts", "params", "loaders", "navigation", "metadata"},
			},
			{
				Title:       "Forms & actions",
				Href:        "/docs/forms",
				Description: "Handle server mutations with validation, field errors, CSRF, and redirects.",
				Section:     "server",
				Source:      "examples/gosx-docs/app/docs/forms/page.gsx",
				Keywords:    []string{"forms", "actions", "validation", "csrf", "redirect", "errors"},
				Demo:        "cms",
			},
			{
				Title:       "Auth",
				Href:        "/docs/auth",
				Description: "Sessions, magic links, passkeys, OAuth providers, and route guards.",
				Section:     "server",
				Source:      "examples/gosx-docs/app/docs/auth/page.gsx",
				Keywords:    []string{"auth", "sessions", "magic link", "passkeys", "webauthn", "oauth"},
			},
			{
				Title:       "Streaming",
				Href:        "/docs/streaming",
				Description: "Render visible fallbacks, defer slow regions, and replace them over one response.",
				Section:     "server",
				Source:      "examples/gosx-docs/app/docs/streaming/page.gsx",
				Keywords:    []string{"streaming", "defer", "suspense", "fallback", "ssr", "progressive"},
			},
			{
				Title:       "Runtime",
				Href:        "/docs/runtime",
				Description: "Managed navigation, script roles, prefetch, telemetry, and page disposal.",
				Section:     "server",
				Source:      "examples/gosx-docs/app/docs/runtime/page.gsx",
				Keywords:    []string{"runtime", "navigation", "prefetch", "telemetry", "lifecycle", "observability"},
			},
		},
	},
	{
		ID:          "interactive",
		Title:       "Interactive & realtime",
		Description: "Add reactive browser regions and shared multi-user state only where the app needs them.",
		Entries: []DocEntry{
			{
				Title:       "Signals",
				Href:        "/docs/signals",
				Description: "Use Go reactive values and the explicit signal subset compiled into islands.",
				Section:     "interactive",
				Source:      "examples/gosx-docs/app/docs/signals/page.gsx",
				Keywords:    []string{"signals", "derive", "watch", "batch", "reactive", "state"},
			},
			{
				Title:       "Islands",
				Href:        "/docs/islands",
				Description: "Hydrate explicit interactive regions on the shared GoSX browser VM.",
				Section:     "interactive",
				Source:      "examples/gosx-docs/app/docs/islands/page.gsx",
				Keywords:    []string{"islands", "hydration", "events", "handlers", "wasm", "vm"},
				Demo:        "playground",
			},
			{
				Title:       "Hubs & CRDT",
				Href:        "/docs/hubs",
				Description: "Coordinate presence, fanout, shared state, and conflict-free documents over WebSockets.",
				Section:     "interactive",
				Source:      "examples/gosx-docs/app/docs/hubs/page.gsx",
				Keywords:    []string{"hubs", "websocket", "presence", "crdt", "sync", "collaboration"},
				Demo:        "collab",
			},
		},
	},
	{
		ID:          "visual",
		Title:       "Visual systems",
		Description: "Manage media, motion, rendering surfaces, GPU scenes, and their operational limits.",
		Entries: []DocEntry{
			{
				Title:       "Images",
				Href:        "/docs/images",
				Description: "Resize local images and emit responsive markup through the managed asset surface.",
				Section:     "visual",
				Source:      "examples/gosx-docs/app/docs/images/page.gsx",
				Keywords:    []string{"images", "resize", "responsive", "cache", "assets", "media"},
			},
			{
				Title:       "Motion",
				Href:        "/docs/motion",
				Description: "Apply server-authored motion presets with reduced-motion behavior.",
				Section:     "visual",
				Source:      "examples/gosx-docs/app/docs/motion/page.gsx",
				Keywords:    []string{"animation", "motion", "transitions", "reduced motion", "accessibility"},
			},
			{
				Title:       "Text layout",
				Href:        "/docs/text-layout",
				Description: "Approximate text layout on the server and refine browser metrics when needed.",
				Section:     "visual",
				Source:      "examples/gosx-docs/app/docs/text-layout/page.gsx",
				Keywords:    []string{"text", "layout", "line breaking", "measurement", "font", "typography"},
			},
			{
				Title:       "Engines",
				Href:        "/docs/engines",
				Description: "Mount managed worker, surface, video, and GPU runtimes with explicit capabilities.",
				Section:     "visual",
				Source:      "examples/gosx-docs/app/docs/engines/page.gsx",
				Keywords:    []string{"engines", "surface", "worker", "webgpu", "wasm", "capabilities"},
			},
			{
				Title:       "3D engine",
				Href:        "/docs/scene3d",
				Description: "Declare typed scenes, materials, lighting, animation, and managed backend fallback in Go.",
				Section:     "visual",
				Source:      "examples/gosx-docs/app/docs/scene3d/page.gsx",
				Keywords:    []string{"3d", "scene3d", "webgpu", "webgl", "pbr", "scene graph", "selena"},
				Demo:        "scene3d",
			},
			{
				Title:       "Simulate smoke in Scene3D",
				Href:        "/docs/guides/smoke",
				Description: "Paint a plume, step a Go fluid grid and turn density into color with a Selena data texture.",
				Section:     "visual",
				Source:      "docs/scene3d-smoke.md",
				Keywords:    []string{"smoke", "fluids", "Eulerian", "dye", "vorticity", "pressure", "sim/fluid", "WASM", "worker", "WebGL2", "WebGPU"},
				Demo:        "eulerian",
			},
			{
				Title:       "Scene3D deformable materials",
				Href:        "/docs/guides/deformables",
				Description: "Explore cloth contact and soft bodies, compare Eos checkpoints and add orbit controls to a scene.",
				Section:     "visual",
				Source:      "docs/scene3d-deformables.md",
				Keywords:    []string{"deformables", "cloth", "NeDO", "Eos", "collision", "lighting", "camera", "orbit", "WebGPU", "simulation", "gel"},
				Demo:        "deformable",
			},
			{
				Title:       "Gaussian splats",
				Href:        "/docs/guides/splats",
				Description: "Render SH3 3D Gaussian splats in WebGPU and WebGL2 with NeDO tetrahedral soft-body deformation and EOS Microcosm workflows.",
				Section:     "visual",
				Source:      "docs/scene3d-splats.md",
				Keywords:    []string{"splats", "gaussian splatting", "3dgs", "ply", "point cloud", "microcosm", "nedo", "deformable", "webgpu", "scene3d"},
				Demo:        "splat-lab",
			},
			{
				Title:       "Scene3D performance",
				Href:        "/docs/scene3d-performance",
				Description: "Separate command, bundle, WebGPU submission and GPU costs. Measure Blackglass Coast and compare 129 material, light and environment changes against an idle scene.",
				Section:     "visual",
				Source:      "examples/gosx-docs/app/docs/scene3d-performance/page.gsx",
				Keywords:    []string{"scene3d", "performance", "bottleneck", "webgpu cpu", "webgpu", "cpu", "frame time", "blackglass", "material updates", "patch transforms", "diffscene", "first load", "preload", "webgl", "mobile", "/demos/beacon", "benchmark"},
			},
			{
				Title:       "Debugging Scene3D",
				Href:        "/docs/debugging-scene3d",
				Description: "Diagnose invisible geometry, capture failures, fallback, and GPU compositor bugs.",
				Section:     "visual",
				Source:      "examples/gosx-docs/app/docs/debugging-scene3d/page.gsx",
				Keywords:    []string{"scene3d", "debug", "webgpu", "webgl", "telemetry", "visual regression"},
				Demo:        "scene3d-bench",
			},
			{
				Title:       "Scene3D vs three.js",
				Href:        "/docs/scene3d-vs-threejs",
				Description: "Compare overlap, tradeoffs, browser bytes, and intentional surface-area differences.",
				Section:     "visual",
				Source:      "examples/gosx-docs/app/docs/scene3d-vs-threejs/page.gsx",
				Keywords:    []string{"scene3d", "three.js", "comparison", "bundle size", "webgpu", "tradeoffs"},
			},
			{
				Title:       "Terrain & scatter",
				Href:        "/docs/guides/terrain",
				Description: "Heightmap ground with continuous level of detail, splat layers, scatter, wind and shorelines.",
				Section:     "visual",
				Source:      "docs/scene3d-terrain.md",
				Keywords:    []string{"terrain", "heightmap", "scatter", "wind", "shoreline", "lod", "outdoor"},
			},
			{
				Title:       "Crowds",
				Href:        "/docs/guides/crowds",
				Description: "Fill a stadium with tens of thousands of animated fans that the GPU animates from a small action library.",
				Section:     "visual",
				Source:      "docs/scene3d-crowd.md",
				Keywords:    []string{"crowd", "stadium", "fans", "instancing", "gpu animation"},
			},
			{
				Title:       "Animation graph",
				Href:        "/docs/guides/animation-graph",
				Description: "Layered state machines, blend spaces, masks, footstep events and foot IK for skinned characters.",
				Section:     "visual",
				Source:      "docs/scene3d-animation.md",
				Keywords:    []string{"animgraph", "animation", "state machine", "blend space", "ik", "skinning", "character"},
			},
			{
				Title:       "Shadows",
				Href:        "/docs/guides/shadows",
				Description: "Cascaded shadow maps for directional lights across large scenes.",
				Section:     "visual",
				Source:      "docs/scene3d-shadows.md",
				Keywords:    []string{"shadows", "cascades", "csm", "light", "directional"},
			},
			{
				Title:       "Image quality",
				Href:        "/docs/guides/image-quality",
				Description: "Temporal anti-aliasing, auto exposure and depth of field, loaded only when a scene declares them.",
				Section:     "visual",
				Source:      "docs/scene3d-image-quality.md",
				Keywords:    []string{"taa", "anti-aliasing", "exposure", "depth of field", "dof", "post"},
			},
			{
				Title:       "Decals",
				Href:        "/docs/guides/decals",
				Description: "Project textures such as bullet holes, scorch marks and ground markers onto any surface.",
				Section:     "visual",
				Source:      "docs/scene3d-decals.md",
				Keywords:    []string{"decals", "projection", "markings", "surface"},
			},
			{
				Title:       "Ribbons",
				Href:        "/docs/guides/ribbons",
				Description: "Draw a tapered, fading trail behind a moving object, with its points replaced each frame by one command.",
				Section:     "visual",
				Source:      "docs/scene3d-ribbons.md",
				Keywords:    []string{"ribbon", "trail", "tail", "line", "projectile"},
			},
			{
				Title:       "Overlays",
				Href:        "/docs/guides/overlays",
				Description: "Keep a ground marker or ring visible through characters and other nearer geometry.",
				Section:     "visual",
				Source:      "docs/scene3d-overlay.md",
				Keywords:    []string{"overlay", "depth", "marker", "ring", "always on top", "depth bias"},
			},
			{
				Title:       "Vessels",
				Href:        "/docs/guides/vessels",
				Description: "Sail a model across the ocean: deterministic ship motion with walkable decks.",
				Section:     "visual",
				Source:      "docs/scene3d-vessel.md",
				Keywords:    []string{"vessel", "ship", "ocean", "boat", "deck", "walk"},
			},
		},
	},
	{
		ID:          "games",
		Title:       "Games & simulation",
		Description: "Build, sync, replay and ship games: the game kit, rooms, netplay, determinism, physics, AI and audio.",
		Entries: []DocEntry{
			{
				Title:       "Game kit",
				Href:        "/docs/guides/game-kit",
				Description: "Input actions, state flow, loading gate, settings, camera, save slots and the screens that go with them.",
				Section:     "games",
				Source:      "docs/game-kit.md",
				Keywords:    []string{"game", "kit", "input", "flow", "settings", "save", "loop"},
			},
			{
				Title:       "Rooms",
				Href:        "/docs/guides/rooms",
				Description: "Online multiplayer with server-authoritative rooms, bots in every empty seat, and client prediction.",
				Section:     "games",
				Source:      "docs/rooms.md",
				Keywords:    []string{"rooms", "multiplayer", "bots", "prediction", "netsync", "online"},
				Demo:        "rooms",
			},
			{
				Title:       "Netplay",
				Href:        "/docs/guides/netplay",
				Description: "Rollback netcode for two-player deterministic simulations, with a relay and WebRTC transport.",
				Section:     "games",
				Source:      "docs/netplay.md",
				Keywords:    []string{"netplay", "rollback", "relay", "webrtc", "two-player", "netcode"},
			},
			{
				Title:       "Deterministic simulation",
				Href:        "/docs/guides/deterministic-simulation",
				Description: "Get the same bits on wasm, amd64 and arm64 with the det package, the lint and the parity check.",
				Section:     "games",
				Source:      "docs/deterministic-simulation.md",
				Keywords:    []string{"determinism", "det", "parity", "lint", "bits", "simulation"},
			},
			{
				Title:       "Physics & characters",
				Href:        "/docs/guides/physics",
				Description: "Shape casts, overlap queries, character controller and triggers for action games.",
				Section:     "games",
				Source:      "docs/physics-character.md",
				Keywords:    []string{"physics", "character", "controller", "shape cast", "trigger", "collision"},
			},
			{
				Title:       "Ragdoll director",
				Href:        "/docs/guides/physics-ragdoll",
				Description: "Send a character physical on a hit, blend the body over a clip pose, recover, and save or restore it exactly.",
				Section:     "games",
				Source:      "docs/physics-ragdoll.md",
				Keywords:    []string{"ragdoll", "physics", "blend", "recovery", "snapshot", "rollback"},
			},
			{
				Title:       "Team AI",
				Href:        "/docs/guides/team-ai",
				Description: "Formations, timed paths, steering, interception and assignments for squad and sports AI.",
				Section:     "games",
				Source:      "docs/team-ai.md",
				Keywords:    []string{"ai", "team", "squad", "formation", "steering", "bots"},
			},
			{
				Title:       "Replay",
				Href:        "/docs/guides/replay",
				Description: "Record a deterministic game cheaply and play it back with scrub, pause, step and camera controls.",
				Section:     "games",
				Source:      "docs/game-replay.md",
				Keywords:    []string{"replay", "record", "scrub", "playback", "camera"},
			},
			{
				Title:       "Audio",
				Href:        "/docs/guides/audio",
				Description: "One mixer with five buses for clips, synth cues, streams and Go game audio.",
				Section:     "games",
				Source:      "docs/audio.md",
				Keywords:    []string{"audio", "mixer", "webaudio", "buses", "sound", "music"},
			},
			{
				Title:       "Speech",
				Href:        "/docs/guides/speech",
				Description: "Stitched play-by-play commentary built from pre-recorded fragments.",
				Section:     "games",
				Source:      "docs/audio-speech.md",
				Keywords:    []string{"speech", "commentary", "voice", "takes", "timeline"},
			},
			{
				Title:       "Static export",
				Href:        "/docs/guides/static-game",
				Description: "Export a GoSX game as plain files that any static host or game jam platform can serve.",
				Section:     "games",
				Source:      "docs/static-game.md",
				Keywords:    []string{"export", "static", "itch", "jam", "zip", "offline"},
			},
			{
				Title:       "Game performance",
				Href:        "/docs/guides/performance",
				Description: "Measure and budget a 60 fps frame across your simulation, the renderer and the garbage collector.",
				Section:     "games",
				Source:      "docs/game-performance.md",
				Keywords:    []string{"performance", "frame budget", "60fps", "profiling", "gc"},
			},
		},
	},
	{
		ID:          "operations",
		Title:       "Operations & proof",
		Description: "Inspect what the framework ships, how this site uses it, and how the result reaches production.",
		Entries: []DocEntry{
			{
				Title:       "How this site works",
				Href:        "/docs/site",
				Description: "The routes, runtime surfaces, source, and deployment behind the documentation site.",
				Section:     "operations",
				Source:      "examples/gosx-docs/app/docs/site/page.gsx",
				Keywords:    []string{"dogfood", "architecture", "site", "routes", "runtime", "source", "deployment"},
			},
			{
				Title:       "Deployment",
				Href:        "/docs/deployment",
				Description: "Build, export, inspect, and operate a staged GoSX deployment bundle.",
				Section:     "operations",
				Source:      "examples/gosx-docs/app/docs/deployment/page.gsx",
				Keywords:    []string{"build", "deploy", "container", "static", "ssr", "isr", "offline"},
			},
			{
				Title:       "Desktop packaging & signing",
				Href:        "/docs/guides/desktop-signing",
				Description: "Package a desktop app and sign it with Azure Artifact Signing.",
				Section:     "operations",
				Source:      "docs/desktop-code-signing.md",
				Keywords:    []string{"desktop", "windows", "signing", "installer", "package"},
			},
		},
	},
}

// DocsCatalog returns an isolated copy so callers cannot mutate site-wide
// navigation or sitemap state.
func DocsCatalog() []DocSection {
	sections := make([]DocSection, len(docsCatalog))
	for i, section := range docsCatalog {
		sections[i] = section
		sections[i].Entries = make([]DocEntry, len(section.Entries))
		for j, entry := range section.Entries {
			sections[i].Entries[j] = cloneDocEntry(entry)
		}
	}
	return sections
}

// DocsCatalogRoutes returns every public catalog route in stable learning
// order, including the searchable documentation index itself.
func DocsCatalogRoutes() []string {
	routes := []string{"/docs"}
	for _, section := range docsCatalog {
		for _, entry := range section.Entries {
			routes = append(routes, entry.Href)
		}
	}
	return routes
}

// DocsPageLinks returns render-safe provenance and learning-path links for the
// current guide. The searchable index participates as the first step so every
// documentation page has a way forward and backward.
func DocsPageLinks(currentPath string) map[string]any {
	type catalogPage struct {
		title  string
		href   string
		source string
	}
	pages := []catalogPage{{
		title:  "Documentation",
		href:   "/docs",
		source: "examples/gosx-docs/app/docs/page.gsx",
	}}
	for _, section := range docsCatalog {
		for _, entry := range section.Entries {
			pages = append(pages, catalogPage{title: entry.Title, href: entry.Href, source: entry.Source})
		}
	}
	links := map[string]any{}
	for index, page := range pages {
		if page.href != currentPath {
			continue
		}
		if index > 0 {
			links["previous"] = map[string]any{
				"href":  pages[index-1].href,
				"label": pages[index-1].title,
			}
		}
		if index+1 < len(pages) {
			links["next"] = map[string]any{
				"href":  pages[index+1].href,
				"label": pages[index+1].title,
			}
		}
		if page.source != "" {
			ref := SiteBuildInfo()["revision"]
			if ref == "unknown" {
				ref = "main"
			}
			links["sourceURL"] = "https://github.com/odvcencio/gosx/blob/" + ref + "/" + page.source
			links["sourcePath"] = page.source
		}
		break
	}
	return links
}

// searchField holds precomputed lowercase raw text and its compact
// alphanumeric form (punctuation dropped, so hyphens are equivalent).
type searchField struct{ raw, compact string }

func newSearchField(s string) searchField {
	raw := strings.ToLower(s)
	return searchField{raw, compactForm(raw)}
}

func compactForm(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// docSearchIndex is built once; it stores its entry alongside the fields
// so search needs no parallel lookup into docsCatalog.
type docSearchIndex struct {
	entry          DocEntry
	title          searchField
	description    searchField
	section        searchField
	path           searchField
	keywords       searchField
	keywordCompact []string // compact form of each keyword, for whole-keyword scoring
	href, source   string   // lowercase, for exact-match boost
}

func buildDocsSearchIndex() []docSearchIndex {
	var index []docSearchIndex
	for _, section := range docsCatalog {
		for _, entry := range section.Entries {
			idx := docSearchIndex{
				entry:       entry,
				title:       newSearchField(entry.Title),
				description: newSearchField(entry.Description),
				section:     newSearchField(section.Title + " " + section.Description + " " + entry.Section),
				path:        newSearchField(entry.Href + " " + entry.Source),
				keywords:    newSearchField(strings.Join(entry.Keywords, " ")),
				href:        strings.ToLower(entry.Href), source: strings.ToLower(entry.Source),
			}
			for _, kw := range entry.Keywords {
				idx.keywordCompact = append(idx.keywordCompact, compactForm(strings.ToLower(kw)))
			}
			index = append(index, idx)
		}
	}
	return index
}

var docsSearchIndex = buildDocsSearchIndex()

// searchTerm is one query token: lowercase raw, its compact form, and
// (for a qualified identifier) the compact form of its last segment.
type searchTerm struct {
	raw, compact, altCompact string
}

func makeSearchTerm(token string) searchTerm {
	raw := strings.ToLower(token)
	term := searchTerm{raw: raw, compact: compactForm(raw)}
	// Qualified identifier (scene.DiffScene): if the symbol after the last
	// dot starts uppercase, also match that segment alone. Filenames such
	// as page.gsx stay exact: gsx is lowercase, so no broad fallback.
	if i := strings.LastIndexByte(token, '.'); i > 0 {
		last := token[i+1:]
		if r, _ := utf8.DecodeRuneInString(last); unicode.IsUpper(r) {
			term.altCompact = compactForm(strings.ToLower(last))
		}
	}
	return term
}

func (f searchField) matches(t searchTerm) bool {
	return strings.Contains(f.raw, t.raw) || (t.compact != "" && strings.Contains(f.compact, t.compact)) ||
		(t.altCompact != "" && strings.Contains(f.compact, t.altCompact))
}

// SearchDocsCatalog ranks catalog entries and requires every query token to
// match at least one searchable field. It deliberately runs on the server so
// search works without JavaScript.
func SearchDocsCatalog(query string) []DocSearchResult {
	terms := searchTerms(query)
	if len(terms) == 0 {
		return nil
	}
	exact := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(query)), "/")

	results := make([]DocSearchResult, 0)
	for i := range docsSearchIndex {
		idx := &docsSearchIndex[i]
		if score, matched := scoreDocEntry(idx, terms); matched {
			if exact == idx.href || exact == idx.source {
				score += 1000
			}
			results = append(results, DocSearchResult{Entry: cloneDocEntry(idx.entry), Score: score})
		}
	}
	sort.SliceStable(results, func(i, j int) bool {
		if results[i].Score == results[j].Score {
			return results[i].Entry.Title < results[j].Entry.Title
		}
		return results[i].Score > results[j].Score
	})
	return results
}

func cloneDocEntry(entry DocEntry) DocEntry {
	entry.Keywords = append([]string(nil), entry.Keywords...)
	return entry
}

func searchTerms(query string) []searchTerm {
	trimmed := strings.TrimSpace(query)
	runes := []rune(trimmed)
	if len(runes) > 160 {
		trimmed = string(runes[:160])
	}
	tokens := strings.FieldsFunc(trimmed, func(r rune) bool {
		return !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '.' || r == '-' || r == '+')
	})
	terms := make([]searchTerm, 0, len(tokens))
	for _, tok := range tokens {
		terms = append(terms, makeSearchTerm(tok))
	}
	return terms
}

func scoreDocEntry(idx *docSearchIndex, terms []searchTerm) (int, bool) {
	total := 0
	for _, term := range terms {
		score := 0
		if idx.title.raw == term.raw {
			score += 24
		} else if idx.title.matches(term) {
			score += 12
		}
		if containsWholeKeyword(idx, term) {
			score += 10
		} else if idx.keywords.matches(term) {
			score += 6
		}
		if idx.section.matches(term) {
			score += 4
		}
		if idx.description.matches(term) {
			score += 3
		}
		if idx.path.matches(term) {
			score += 2
		}
		if score == 0 {
			return 0, false
		}
		total += score
	}
	return total, true
}

func containsWholeKeyword(idx *docSearchIndex, term searchTerm) bool {
	for _, kw := range idx.keywordCompact {
		if kw == term.compact || (term.altCompact != "" && kw == term.altCompact) {
			return true
		}
	}
	return false
}

// DocsNavigation projects the catalog into render-safe grouped navigation with
// request-specific current-page styling.
func DocsNavigation(currentPath string) []map[string]any {
	sections := make([]map[string]any, 0, len(docsCatalog))
	for _, section := range docsCatalog {
		entries := make([]map[string]any, 0, len(section.Entries))
		for _, entry := range section.Entries {
			className := "docs-guide-link"
			var ariaCurrent any
			if currentPath == entry.Href {
				className += " is-current"
				ariaCurrent = "page"
			}
			entries = append(entries, map[string]any{
				"title":       entry.Title,
				"href":        entry.Href,
				"description": entry.Description,
				"className":   className,
				"ariaCurrent": ariaCurrent,
			})
		}
		sections = append(sections, map[string]any{
			"id":        section.ID,
			"headingID": "docs-nav-" + section.ID,
			"title":     section.Title,
			"entries":   entries,
		})
	}
	return sections
}

// DocsIndexClassName reports the render class for the searchable catalog link.
func DocsIndexClassName(currentPath string) string {
	className := "docs-guide-index"
	if currentPath == "/docs" {
		className += " is-current"
	}
	return className
}

// DocsIndexAriaCurrent marks the catalog link for assistive technology.
func DocsIndexAriaCurrent(currentPath string) any {
	if currentPath == "/docs" {
		return "page"
	}
	return nil
}

// GuideSources lists the docs/*.md file names the catalog renders as guide
// pages, in catalog order.
func GuideSources() []string {
	var names []string
	for _, section := range docsCatalog {
		for _, entry := range section.Entries {
			if strings.HasPrefix(entry.Source, "docs/") && strings.HasSuffix(entry.Source, ".md") {
				names = append(names, strings.TrimPrefix(entry.Source, "docs/"))
			}
		}
	}
	return names
}
