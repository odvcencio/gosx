package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/route"
)

func TestRunInitCreatesScene3DTemplate(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "scene3d-starter")

	if err := RunInit(dir, "example.com/scene3d-starter", "scene3d"); err != nil {
		t.Fatal(err)
	}

	for _, rel := range []string{
		"go.mod",
		"main.go",
		"session_secret.go",
		".env",
		".gitignore",
		"README.md",
		"gosx.config.json",
		"app/layout.gsx",
		"app/page.server.go",
		"app/page.gsx",
		"app/not-found.gsx",
		"app/error.gsx",
		"app/materials/showcase.sel",
		"app/materials/showcase.sel.json",
		"modules/modules.go",
		"public/styles.css",
		"perf-budget.json",
	} {
		if _, err := os.Stat(filepath.Join(dir, rel)); err != nil {
			t.Fatalf("expected %s: %v", rel, err)
		}
	}

	assertAllGSXCompile(t, dir)

	pageGSX := readFile(t, filepath.Join(dir, "app", "page.gsx"))
	for _, want := range []string{`<Scene3D`, `{...data.Scene}`, `func Page() Node`} {
		if !strings.Contains(pageGSX, want) {
			t.Fatalf("expected app/page.gsx to contain %q, got:\n%s", want, pageGSX)
		}
	}

	mainGo := readFile(t, filepath.Join(dir, "main.go"))
	if !strings.Contains(mainGo, `server.DevtoolsInspectorScriptTag()`) {
		t.Fatalf("expected main.go to wire Inspector dev inspector script tag")
	}

	serverGo := readFile(t, filepath.Join(dir, "app", "page.server.go"))
	for _, want := range []string{
		`materials/showcase.sel.json`,
		`scene.DecodeSelenaArtifact`,
		`scene.MaterialFromSelenaArtifact`,
		`scene.StandardMaterial`,
		`Inspector:`,
	} {
		if !strings.Contains(serverGo, want) {
			t.Fatalf("expected app/page.server.go to contain %q", want)
		}
	}
}

func TestRunInitScene3DTemplateBuildsAndPassesStrictCheck(t *testing.T) {
	if raceDetectorEnabled {
		t.Skip("shells out to `go test ./...` in a generated module; race instrumentation adds no value and blows the -race timeout")
	}
	dir := filepath.Join(t.TempDir(), "scene3d-build")

	if err := RunInit(dir, "example.com/scene3d-build", "scene3d"); err != nil {
		t.Fatal(err)
	}

	addLocalGoSXReplace(t, dir)
	tidyModule(t, dir)
	goTestModule(t, dir)

	// Verify strictcheck / gosx check passes on the generated app/page.gsx.
	if err := runCheck(filepath.Join(dir, "app", "page.gsx"), os.Stderr); err != nil {
		t.Fatalf("gosx check app/page.gsx: %v", err)
	}

	// Verify layout renders cleanly.
	layout, err := route.FileLayout(filepath.Join(dir, "app", "layout.gsx"))
	if err != nil {
		t.Fatal(err)
	}
	ctx := &route.RouteContext{Request: httptest.NewRequest(http.MethodGet, "/", nil)}
	rendered := gosx.RenderHTML(layout(ctx, gosx.El("main", gosx.Text("ok"))))
	if !strings.Contains(rendered, "scene-layout") {
		t.Fatalf("unexpected layout render: %s", rendered)
	}
}

func TestInitUsageAndReadmeIncludeScene3DTemplate(t *testing.T) {
	var usage strings.Builder
	initUsage(&usage)
	if !strings.Contains(usage.String(), "scene3d") {
		t.Fatalf("initUsage missing scene3d: %s", usage.String())
	}
	readme := readmeTemplate(initTemplateScene3D)
	for _, want := range []string{"gosx dev .", "Shift+D", "showcase.sel", "gosx build --prod", "gosx deploy check dist"} {
		if !strings.Contains(readme, want) {
			t.Fatalf("scene3d README missing %q:\n%s", want, readme)
		}
	}
}
