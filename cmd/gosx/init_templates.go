package main

import (
	"embed"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"m31labs.dev/gosx/internal/runtimebundle"
	"m31labs.dev/gosx/scene/selenabuild"
)

const (
	initTemplateApp     = "app"
	initTemplateDocs    = "docs"
	initTemplateScene3D = "scene3d"
)

type scaffoldFile struct {
	Path     string
	Contents string
}

//go:embed templates/docs
var initTemplateFS embed.FS

// The docs starter's browser script is written in TypeScript. Init builds it,
// so the new project gets plain JavaScript without a build step of its own.
//
//go:embed template-scripts/watch-transport.ts
var watchTransportSource []byte

func normalizeInitTemplate(template string) (string, error) {
	template = strings.ToLower(strings.TrimSpace(template))
	if template == "" {
		return initTemplateApp, nil
	}
	switch template {
	case initTemplateApp, initTemplateDocs, initTemplateScene3D:
		return template, nil
	default:
		return "", fmt.Errorf("unknown init template %q", template)
	}
}

func scaffoldFilesForTemplate(module, template string) ([]scaffoldFile, error) {
	switch template {
	case initTemplateApp:
		return []scaffoldFile{
			{Path: "go.mod", Contents: goModTemplate(module)},
			{Path: "main.go", Contents: mainTemplate(module)},
			{Path: "session_secret.go", Contents: sessionSecretTemplate()},
			{Path: ".env", Contents: envTemplate()},
			{Path: ".gitignore", Contents: gitignoreTemplate()},
			{Path: "README.md", Contents: readmeTemplate(initTemplateApp)},
			{Path: "app/layout.gsx", Contents: appLayoutTemplate()},
			{Path: "app/page.server.go", Contents: appHomeServerTemplate()},
			{Path: "app/page.gsx", Contents: appHomeTemplate()},
			{Path: "app/stack/page.server.go", Contents: appStackServerTemplate()},
			{Path: "app/stack/page.gsx", Contents: appStackTemplate()},
			{Path: "app/not-found.gsx", Contents: appNotFoundTemplate()},
			{Path: "app/error.gsx", Contents: appErrorTemplate()},
			{Path: "modules/modules.go", Contents: modulesTemplate(module)},
			{Path: "public/styles.css", Contents: stylesTemplate()},
			{Path: "perf-budget.json", Contents: starterPerfBudgetTemplate()},
		}, nil
	case initTemplateDocs:
		return docsTemplateFiles(module)
	case initTemplateScene3D:
		return scene3dTemplateFiles(module)
	default:
		return nil, fmt.Errorf("unknown init template %q", template)
	}
}

func docsTemplateFiles(module string) ([]scaffoldFile, error) {
	files := []scaffoldFile{
		{Path: "go.mod", Contents: goModTemplate(module)},
		{Path: "session_secret.go", Contents: sessionSecretTemplate()},
		{Path: ".env", Contents: docsEnvTemplate()},
		{Path: ".gitignore", Contents: gitignoreTemplate()},
		{Path: "README.md", Contents: readmeTemplate(initTemplateDocs)},
	}

	err := fs.WalkDir(initTemplateFS, "templates/docs", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}

		contents, err := fs.ReadFile(initTemplateFS, path)
		if err != nil {
			return fmt.Errorf("read %s: %w", path, err)
		}
		rel := strings.TrimPrefix(path, "templates/docs/")
		if rel == "" {
			return nil
		}
		if strings.HasSuffix(rel, ".gotmpl") {
			rel = strings.TrimSuffix(rel, ".gotmpl") + ".go"
		}
		files = append(files, scaffoldFile{
			Path:     rel,
			Contents: strings.ReplaceAll(string(contents), "__MODULE__", module),
		})
		return nil
	})
	if err != nil {
		return nil, err
	}

	watchTransport, err := runtimebundle.TranspileScript("watch-transport.ts", watchTransportSource)
	if err != nil {
		return nil, err
	}
	files = append(files, scaffoldFile{Path: "public/runtime/watch-transport.js", Contents: string(watchTransport)})

	sort.Slice(files, func(i, j int) bool {
		return files[i].Path < files[j].Path
	})
	return files, nil
}

func docsEnvTemplate() string {
	return `PORT=8080
SESSION_SECRET=change-me-in-production
GOSX_ENV=development
`
}

func starterPerfBudgetTemplate() string {
	return `{
  "defaultProfile": "starter",
  "profiles": {
    "starter": {
      "description": "Default budget for the scaffolded server-first starter app.",
      "assertions": [
        "lcp <= 2500",
        "long_tasks <= 2",
        "tbt <= 150",
        "js_total_kb <= 120"
      ]
    }
  },
  "routes": [
    {"url": "/", "profile": "starter"},
    {"url": "/stack", "profile": "starter"}
  ]
}
`
}

func scene3dTemplateFiles(module string) ([]scaffoldFile, error) {
	selSrc := scene3dSelenaTemplate()
	tmpDir, err := os.MkdirTemp("", "gosx-init-scene3d-*")
	if err != nil {
		return nil, fmt.Errorf("create temp selena build dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	selRel := filepath.Join("app", "materials", "showcase.sel")
	selAbs := filepath.Join(tmpDir, selRel)
	if err := os.MkdirAll(filepath.Dir(selAbs), 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(selAbs, []byte(selSrc), 0o644); err != nil {
		return nil, err
	}
	if _, err := selenabuild.Build(tmpDir, selenabuild.Options{}); err != nil {
		return nil, fmt.Errorf("compile scene3d template selena shader: %w", err)
	}
	selArtifact, err := os.ReadFile(selAbs + ".json")
	if err != nil {
		return nil, fmt.Errorf("read compiled scene3d template selena artifact: %w", err)
	}

	return []scaffoldFile{
		{Path: "go.mod", Contents: goModTemplate(module)},
		{Path: "main.go", Contents: scene3dMainTemplate(module)},
		{Path: "session_secret.go", Contents: sessionSecretTemplate()},
		{Path: ".env", Contents: envTemplate()},
		{Path: ".gitignore", Contents: gitignoreTemplate()},
		{Path: "README.md", Contents: readmeTemplate(initTemplateScene3D)},
		{Path: "gosx.config.json", Contents: "{}\n"},
		{Path: "app/layout.gsx", Contents: scene3dLayoutTemplate()},
		{Path: "app/page.server.go", Contents: scene3dHomeServerTemplate()},
		{Path: "app/page.gsx", Contents: scene3dHomeTemplate()},
		{Path: "app/not-found.gsx", Contents: appNotFoundTemplate()},
		{Path: "app/error.gsx", Contents: appErrorTemplate()},
		{Path: "app/materials/showcase.sel", Contents: selSrc},
		{Path: "app/materials/showcase.sel.json", Contents: string(selArtifact)},
		{Path: "modules/modules.go", Contents: scene3dModulesTemplate(module)},
		{Path: "public/styles.css", Contents: scene3dStylesTemplate()},
		{Path: "perf-budget.json", Contents: scene3dPerfBudgetTemplate()},
	}, nil
}

func scene3dMainTemplate(module string) string {
	return strings.ReplaceAll(`package main

import (
	"log"
	"os"
	"path/filepath"
	"runtime"
	"time"

	_ "__MODULE__/modules"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/env"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/server"
	"m31labs.dev/gosx/session"
)

func main() {
	_, thisFile, _, _ := runtime.Caller(0)
	root := server.ResolveAppRoot(thisFile)
	if err := env.LoadDir(root, ""); err != nil {
		log.Fatal(err)
	}

	appName := getenv("APP_NAME", "GoSX Scene3D")
	port := getenv("PORT", "8080")
	publicBase := getenv("PUBLIC_URL", "http://localhost:"+port)
	secret, err := sessionSecret()
	if err != nil {
		log.Fatal(err)
	}
	sessions, err := session.New(secret, session.Options{
		AllowInsecure: allowInsecureCookies(publicBase),
	})
	if err != nil {
		log.Fatal(err)
	}

	app := server.New()
	app.SetRuntimeRoot(root)
	app.SetPublicDir(filepath.Join(root, "public"))
	router := route.NewRouter()
	router.SetLayout(func(ctx *route.RouteContext, body gosx.Node) gosx.Node {
		ctx.SetLanguage("en")
		ctx.SetMetadata(server.Metadata{
			Links: []server.LinkTag{
				{Rel: "stylesheet", Href: app.PublicAssetURL("/styles.css")},
			},
		})
		doc := ctx.Document(appName, body)
		if developmentMode() {
			doc.Head = gosx.Fragment(doc.Head, gosx.RawHTML(server.DevtoolsInspectorScriptTag()))
		}
		return server.HTMLDocument(doc)
	})
	if err := router.AddDir(filepath.Join(root, "app"), route.FileRoutesOptions{}); err != nil {
		log.Fatal(err)
	}

	app.EnableNavigation()
	app.Use(sessions.Middleware)
	app.Use(sessions.Protect)
	app.API("GET /api/health", func(ctx *server.Context) (any, error) {
		ctx.CachePublic(30 * time.Second)
		return map[string]any{
			"ok":      true,
			"app":     appName,
			"version": gosx.Version,
			"time":    time.Now().Format(time.RFC3339),
		}, nil
	})
	rootHandler, err := router.BuildChecked()
	if err != nil {
		log.Fatal(err)
	}
	app.Mount("/", rootHandler)

	log.Printf("%s listening on http://localhost:%s", appName, port)
	log.Fatal(app.ListenAndServe(":" + port))
}

func getenv(key string, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
`, "__MODULE__", module)
}

func scene3dModulesTemplate(module string) string {
	return strings.ReplaceAll(`package modules

import (
	_ "__MODULE__/app"
)
`, "__MODULE__", module)
}

func scene3dLayoutTemplate() string {
	return `package app

func Layout() Node {
	return <div class="scene-layout">
		<Slot />
	</div>
}
`
}

func scene3dSelenaTemplate() string {
	return `material Showcase {
    param tint : color = rgb(0.26, 0.74, 0.98)
    param pulseSpeed : float = 1.6
    context {
        time : float
    }
    surface(geo) -> color {
        let wave = 0.72 + 0.28 * sin(time * pulseSpeed + geo.worldPos.y * 2.0)
        return tint * wave
    }
}
`
}

func scene3dHomeServerTemplate() string {
	return `package app

import (
	_ "embed"
	"log"
	"os"
	"strings"

	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
)

//go:embed materials/showcase.sel.json
var showcaseArtifact []byte

type PageData struct {
	AppName string
	Scene   scene.Props
}

func init() {
	if err := route.RegisterFileModuleHere(route.FileModuleOptions{
		Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
			appName := os.Getenv("APP_NAME")
			if appName == "" {
				appName = "GoSX Scene3D"
			}
			showcaseMat, err := loadShowcaseMaterial()
			if err != nil {
				return nil, err
			}
			isDev := os.Getenv("GOSX_DEV") == "1" || strings.EqualFold(os.Getenv("GOSX_ENV"), "development")
			return PageData{
				AppName: appName,
				Scene:   buildStarterScene(showcaseMat, isDev),
			}, nil
		},
		Metadata: func(ctx *route.RouteContext, page route.FilePage, data any) (server.Metadata, error) {
			values, _ := data.(PageData)
			title := values.AppName
			if title == "" {
				title = "GoSX Scene3D"
			}
			return server.Metadata{
				Title:       server.Title{Default: title},
				Description: "GoSX Scene3D starter with WebGPU/WebGL2 PBR lighting, Selena shader hot-swap, and Inspector 3D inspector.",
			}, nil
		},
	}); err != nil {
		log.Fatal(err)
	}
}

func loadShowcaseMaterial() (scene.CustomMaterial, error) {
	file, err := scene.DecodeSelenaArtifact(showcaseArtifact)
	if err != nil {
		return scene.CustomMaterial{}, err
	}
	mat, _, err := scene.MaterialFromSelenaArtifact(file, scene.SelenaMaterialOptions{
		Material: "Showcase",
	})
	return mat, err
}

func buildStarterScene(showcaseMat scene.Material, inspector bool) scene.Props {
	return scene.Props{
		Label:        "Starter Scene3D showcase",
		PreferWebGPU: scene.Bool(true),
		Responsive:   scene.Bool(true),
		Inspector:    scene.Bool(inspector),
		Controls:     scene.ControlOrbit,
		Background:   "#0b1120",
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 2.2, 5.4),
			FOV:      45,
			Orbit: &scene.Orbit{
				Target:      scene.Vec3(0, 0.9, 0),
				MinDistance: 2.0,
				MaxDistance: 12.0,
			},
		},
		Environment: scene.Environment{
			AmbientColor:     "#1e293b",
			AmbientIntensity: 0.4,
			SkyColor:         "#93c5fd",
			SkyIntensity:     0.65,
			GroundColor:      "#0f172a",
			GroundIntensity:  0.3,
			ToneMapping:      "aces",
			Exposure:         1.0,
			LightModel:       "physical",
		},
		PostFX: scene.PostFX{
			Effects: []scene.PostEffect{
				scene.Bloom{Threshold: 0.85, Strength: 0.35, Radius: 8},
				scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.0},
			},
		},
		Graph: scene.NewGraph(
			scene.DirectionalLight{
				ID:         "key-light",
				Color:      "#fff7ed",
				Intensity:  2.4,
				Direction:  scene.Vec3(-0.6, -1.0, -0.5),
				CastShadow: true,
				ShadowSize: 1024,
			},
			scene.PointLight{
				ID:        "rim-light",
				Color:     "#38bdf8",
				Intensity: 1.8,
				Position:  scene.Vec3(2.8, 2.4, -2.2),
				Range:     12,
			},
			scene.Mesh{
				ID:            "pbr-floor",
				Geometry:      scene.CylinderGeometry{RadiusTop: 3.2, RadiusBottom: 3.4, Height: 0.25, Segments: 48},
				Position:      scene.Vec3(0, -0.15, 0),
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#1e293b",
					Roughness: 0.45,
					Metalness: 0.2,
				},
			},
			scene.Mesh{
				ID:            "pbr-orb",
				Geometry:      scene.SphereGeometry{Radius: 0.72, Segments: 36},
				Position:      scene.Vec3(-1.15, 0.8, 0),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#f59e0b",
					Roughness: 0.22,
					Metalness: 0.86,
				},
			},
			scene.Mesh{
				ID:            "selena-torus",
				Geometry:      scene.TorusGeometry{Radius: 0.65, Tube: 0.22, RadialSegments: 24, TubularSegments: 48},
				Position:      scene.Vec3(1.1, 0.95, 0),
				Spin:          scene.Euler{Y: 0.55},
				CastShadow:    true,
				ReceiveShadow: true,
				Material:      showcaseMat,
			},
		),
	}
}
`
}

func scene3dHomeTemplate() string {
	return `package app

func Page() Node {
	return <main class="scene-shell" data-gosx-scene3d-status-scope>
		<header class="scene-bar">
			<div>
				<span class="scene-eyebrow">GoSX Scene3D</span>
				<h1>{data.AppName}</h1>
			</div>
			<div class="scene-meta">
				<span>Renderer: <output data-gosx-scene3d-status="renderer">starting…</output></span>
				<span>Press <strong>Shift+D</strong> for Inspector 3D Inspector</span>
			</div>
		</header>
		<section class="scene-stage" aria-label="Interactive Scene3D viewport">
			<Scene3D {...data.Scene} />
		</section>
		<footer class="scene-foot">
			<span>Drag to orbit · scroll to zoom · edit <code>app/materials/showcase.sel</code> in <code>gosx dev</code> for instant shader hot-swap</span>
		</footer>
	</main>
}
`
}

func scene3dStylesTemplate() string {
	return `* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  background: #0b1120;
  color: #e2e8f0;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

.scene-layout,
.scene-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

.scene-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 14px 22px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(15, 23, 42, 0.92);
}

.scene-eyebrow {
  display: inline-block;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: #38bdf8;
}

.scene-bar h1 {
  margin: 2px 0 0;
  font-size: 1.2rem;
}

.scene-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  font-size: 0.85rem;
  color: #94a3b8;
}

.scene-stage {
  flex: 1;
  min-height: 520px;
  position: relative;
}

.scene-foot {
  padding: 10px 22px;
  font-size: 0.82rem;
  color: #94a3b8;
  border-top: 1px solid rgba(148, 163, 184, 0.14);
}

code {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(148, 163, 184, 0.15);
}
`
}

func scene3dPerfBudgetTemplate() string {
	return `{
  "defaultProfile": "scene3d",
  "profiles": {
    "scene3d": {
      "description": "Default budget for the scaffolded Scene3D starter app.",
      "assertions": [
        "lcp <= 2500",
        "long_tasks <= 3",
        "tbt <= 200"
      ]
    }
  },
  "routes": [
    {"url": "/", "profile": "scene3d"}
  ]
}
`
}
