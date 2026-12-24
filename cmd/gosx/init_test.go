package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/route"
)

func TestRunInitCreatesStarterProject(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "starter")

	if err := RunInit(dir, "example.com/starter", ""); err != nil {
		t.Fatal(err)
	}

	for _, rel := range []string{
		"go.mod",
		"main.go",
		"session_secret.go",
		".env",
		".gitignore",
		"app/layout.gsx",
		"app/page.server.go",
		"app/page.gsx",
		"app/stack/page.server.go",
		"app/stack/page.gsx",
		"app/not-found.gsx",
		"app/error.gsx",
		"modules/modules.go",
		"public/styles.css",
		"perf-budget.json",
	} {
		if _, err := os.Stat(filepath.Join(dir, rel)); err != nil {
			t.Fatalf("expected %s: %v", rel, err)
		}
	}

	goMod := readFile(t, filepath.Join(dir, "go.mod"))
	if !strings.Contains(goMod, "module example.com/starter") {
		t.Fatalf("unexpected go.mod: %s", goMod)
	}

	mainGo := readFile(t, filepath.Join(dir, "main.go"))
	for _, snippet := range []string{
		`_ "example.com/starter/modules"`,
		`_, thisFile, _, _ := runtime.Caller(0)`,
		`root := server.ResolveAppRoot(thisFile)`,
		`env.LoadDir(root, "")`,
		`secret, err := sessionSecret()`,
		`sessions, err := session.New(secret, session.Options{`,
		`AllowInsecure: allowInsecureCookies(publicBase),`,
		`router.AddDir(filepath.Join(root, "app"), route.FileRoutesOptions{})`,
		`app.EnableNavigation()`,
		`app.Use(sessions.Middleware)`,
		`app.Use(sessions.Protect)`,
		`app.SetPublicDir(filepath.Join(root, "public"))`,
		`app.API("GET /api/health"`,
		`rootHandler, err := router.BuildChecked()`,
		`app.Mount("/", rootHandler)`,
		`ctx.SetLanguage("en")`,
		`server.HTMLDocument(ctx.Document(appName, body))`,
	} {
		if !strings.Contains(mainGo, snippet) {
			t.Fatalf("expected scaffold to contain %q", snippet)
		}
	}
	if strings.Contains(mainGo, `strings.HasPrefix(publicBase, "http://")`) {
		t.Fatal("scaffold must not derive AllowInsecure from PUBLIC_URL alone")
	}
	if secretGo := readFile(t, filepath.Join(dir, "session_secret.go")); !strings.Contains(secretGo, "func insecureCookiesAllowed(dev bool, publicBase string) bool") {
		t.Fatal("scaffold must gate insecure cookies on the development environment")
	}

	modulesGo := readFile(t, filepath.Join(dir, "modules", "modules.go"))
	for _, snippet := range []string{
		`_ "example.com/starter/app"`,
		`_ "example.com/starter/app/stack"`,
	} {
		if !strings.Contains(modulesGo, snippet) {
			t.Fatalf("expected scaffold module imports in modules/modules.go to contain %q", snippet)
		}
	}

	assertAllGSXCompile(t, dir)

	perfBudget := readFile(t, filepath.Join(dir, "perf-budget.json"))
	if !strings.Contains(perfBudget, `"js_total_kb <= 120"`) {
		t.Fatalf("expected starter perf budget, got:\n%s", perfBudget)
	}
}

func TestRunInitStarterProjectBuilds(t *testing.T) {
	if raceDetectorEnabled {
		t.Skip("shells out to `go test ./...` in a generated module; race instrumentation adds no value and blows the -race timeout")
	}
	dir := filepath.Join(t.TempDir(), "starter-build")

	if err := RunInit(dir, "example.com/starter-build", ""); err != nil {
		t.Fatal(err)
	}

	addLocalGoSXReplace(t, dir)
	tidyModule(t, dir)
	goTestModule(t, dir)
}

func TestRunInitDerivesModuleNameFromDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "My Demo App")

	if err := RunInit(dir, "", ""); err != nil {
		t.Fatal(err)
	}

	goMod := readFile(t, filepath.Join(dir, "go.mod"))
	if !strings.Contains(goMod, "module my-demo-app") {
		t.Fatalf("unexpected derived module: %s", goMod)
	}
}

func TestRunInitAddsLocalGoSXReplaceWhenRepoRootIsAvailable(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "starter-local-replace")

	if err := RunInit(dir, "example.com/starter-local-replace", ""); err != nil {
		t.Fatal(err)
	}

	goMod := readFile(t, filepath.Join(dir, "go.mod"))
	replaceLine := "replace m31labs.dev/gosx => " + filepath.ToSlash(testRepoRoot(t))
	if !strings.Contains(goMod, replaceLine) {
		t.Fatalf("expected go.mod to contain %q, got:\n%s", replaceLine, goMod)
	}
	for _, line := range localGoSXDependencyReplaceLines(testRepoRoot(t)) {
		if !strings.Contains(goMod, strings.TrimSpace(line)) {
			t.Fatalf("expected go.mod to contain local dependency replace %q, got:\n%s", strings.TrimSpace(line), goMod)
		}
	}
}

func TestRunInitFailsWhenFileAlreadyExists(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\n"), 0644); err != nil {
		t.Fatal(err)
	}

	if err := RunInit(dir, "example.com/existing", ""); err == nil {
		t.Fatal("expected init to fail when scaffold file already exists")
	}
}

func TestRunInitCreatesDocsTemplate(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "docs")

	if err := RunInit(dir, "example.com/docs", "docs"); err != nil {
		t.Fatal(err)
	}

	for _, rel := range []string{
		"go.mod",
		".env",
		".gitignore",
		"main.go",
		"session_secret.go",
		"app/layout.gsx",
		"app/modules.go",
		"app/page.server.go",
		"app/page.gsx",
		"modules/modules.go",
		"app/not-found.gsx",
		"app/error.gsx",
		"app/docs/layout.gsx",
		"app/docs/not-found.gsx",
		"app/docs/forms/page.gsx",
		"app/docs/forms/page.server.go",
		"app/docs/auth/page.gsx",
		"app/docs/auth/page.server.go",
		"app/docs/getting-started/page.gsx",
		"app/docs/getting-started/page.server.go",
		"app/docs/images/page.gsx",
		"app/docs/images/page.server.go",
		"app/docs/routing/page.gsx",
		"app/docs/routing/page.server.go",
		"app/docs/runtime/page.gsx",
		"app/docs/runtime/page.server.go",
		"public/docs.css",
		"public/runtime/watch-transport.js",
		"perf-budget.json",
	} {
		if _, err := os.Stat(filepath.Join(dir, rel)); err != nil {
			t.Fatalf("expected %s: %v", rel, err)
		}
	}

	mainGo := readFile(t, filepath.Join(dir, "main.go"))
	for _, snippet := range []string{
		`docsapp "example.com/docs/app"`,
		`_ "example.com/docs/modules"`,
		`_, thisFile, _, _ := runtime.Caller(0)`,
		`root := server.ResolveAppRoot(thisFile)`,
		`secret, err := sessionSecret()`,
		`sessions, err := session.New(secret, session.Options{`,
		`AllowInsecure: allowInsecureCookies(publicBase),`,
		`docsapp.BindAuth(authn)`,
		`route.FileLayout(filepath.Join(root, "app", "layout.gsx"))`,
		`ctx.SetLanguage("en")`,
		`return server.HTMLDocument(ctx.Document("GoSX Docs", body))`,
		`router.AddDir(filepath.Join(root, "app"), route.FileRoutesOptions{})`,
		`app.Use(sessions.Middleware)`,
		`app.Use(authn.Middleware)`,
		`app.Use(sessions.Protect)`,
		`app.SetPublicDir(filepath.Join(root, "public"))`,
		`app.Redirect("GET /docs", "/docs/getting-started", http.StatusTemporaryRedirect)`,
		`app.Rewrite("GET /runtime", "/docs/runtime")`,
		`app.API("GET /api/meta"`,
		`app.HandleAPI(server.APIRoute{`,
		`rootHandler, err := router.BuildChecked()`,
		`app.Mount("/", rootHandler)`,
		`ensureDocsSampleAssets(root)`,
	} {
		if !strings.Contains(mainGo, snippet) {
			t.Fatalf("expected docs scaffold to contain %q", snippet)
		}
	}
	if strings.Contains(mainGo, `strings.HasPrefix(publicBase, "http://")`) {
		t.Fatal("docs scaffold must not derive AllowInsecure from PUBLIC_URL alone")
	}

	assertAllGSXCompile(t, dir)

	runtimeServerGo := readFile(t, filepath.Join(dir, "app", "docs", "runtime", "page.server.go"))
	if !strings.Contains(runtimeServerGo, `ctx.LifecycleScript(docsapp.PublicAssetURL("runtime/watch-transport.js"))`) {
		t.Fatalf("expected runtime scaffold to register lifecycle script, got:\n%s", runtimeServerGo)
	}

	modulesGo := readFile(t, filepath.Join(dir, "modules", "modules.go"))
	for _, snippet := range []string{
		`_ "example.com/docs/app"`,
		`_ "example.com/docs/app/docs/auth"`,
		`_ "example.com/docs/app/docs/forms"`,
		`_ "example.com/docs/app/docs/getting-started"`,
		`_ "example.com/docs/app/docs/images"`,
		`_ "example.com/docs/app/docs/routing"`,
		`_ "example.com/docs/app/docs/runtime"`,
	} {
		if !strings.Contains(modulesGo, snippet) {
			t.Fatalf("expected docs module imports in modules/modules.go to contain %q", snippet)
		}
	}

	perfBudget := readFile(t, filepath.Join(dir, "perf-budget.json"))
	if !strings.Contains(perfBudget, `"/docs/runtime"`) || !strings.Contains(perfBudget, `"js_total_kb <= 160"`) {
		t.Fatalf("expected docs perf budget, got:\n%s", perfBudget)
	}
}

func TestRunInitDocsTemplateBuilds(t *testing.T) {
	if raceDetectorEnabled {
		t.Skip("shells out to `go test ./...` in a generated module; race instrumentation adds no value and blows the -race timeout")
	}
	dir := filepath.Join(t.TempDir(), "docs-build")

	if err := RunInit(dir, "example.com/docs-build", "docs"); err != nil {
		t.Fatal(err)
	}

	addLocalGoSXReplace(t, dir)
	tidyModule(t, dir)
	goTestModule(t, dir)
}

func TestRunInitRejectsUnknownTemplate(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "unknown")
	if err := RunInit(dir, "example.com/unknown", "wat"); err == nil {
		t.Fatal("expected unknown template error")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("invalid template created a destination: %v", err)
	}
}

func TestSyncModulesPackageGeneratesImportsFromServerFiles(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module example.com/auto\n\ngo 1.25.1\n"), 0644); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{
		"app/page.server.go",
		"app/blog/page.server.go",
		"app/blog/[slug]/page.server.go",
	} {
		path := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("package app\n"), 0644); err != nil {
			t.Fatal(err)
		}
	}

	if err := syncModulesPackage(dir); err != nil {
		t.Fatal(err)
	}

	modulesGo := readFile(t, filepath.Join(dir, "modules", "modules.go"))
	for _, snippet := range []string{
		`// Code generated by gosx. DO NOT EDIT.`,
		`_ "example.com/auto/app"`,
		`_ "example.com/auto/app/blog"`,
	} {
		if !strings.Contains(modulesGo, snippet) {
			t.Fatalf("expected generated modules file to contain %q", snippet)
		}
	}
	// Bracket directories like [slug] produce invalid Go import paths and are
	// discovered at runtime via filesystem scanning, so they must be excluded.
	if strings.Contains(modulesGo, "[slug]") {
		t.Fatalf("modules file should not contain bracket directory imports, got:\n%s", modulesGo)
	}
}

func TestSyncModulesPackageUsesContainingModuleRoot(t *testing.T) {
	root := t.TempDir()
	projectDir := filepath.Join(root, "examples", "docs")
	if err := os.MkdirAll(projectDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "go.mod"), []byte("module example.com/root\n\ngo 1.25.1\n"), 0644); err != nil {
		t.Fatal(err)
	}
	serverFile := filepath.Join(projectDir, "app", "guides", "page.server.go")
	if err := os.MkdirAll(filepath.Dir(serverFile), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(serverFile, []byte("package app\n"), 0644); err != nil {
		t.Fatal(err)
	}

	if err := syncModulesPackage(projectDir); err != nil {
		t.Fatal(err)
	}

	modulesGo := readFile(t, filepath.Join(projectDir, "modules", "modules.go"))
	if !strings.Contains(modulesGo, `_ "example.com/root/examples/docs/app/guides"`) {
		t.Fatalf("expected nested module import in %q", modulesGo)
	}
}

func TestSyncModulesPackageHandlesRelativeProjectDirUnderContainingModule(t *testing.T) {
	root := t.TempDir()
	projectDir := filepath.Join(root, "examples", "docs")
	if err := os.MkdirAll(projectDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "go.mod"), []byte("module example.com/root\n\ngo 1.25.1\n"), 0644); err != nil {
		t.Fatal(err)
	}
	serverFile := filepath.Join(projectDir, "app", "guides", "page.server.go")
	if err := os.MkdirAll(filepath.Dir(serverFile), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(serverFile, []byte("package app\n"), 0644); err != nil {
		t.Fatal(err)
	}

	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if chdirErr := os.Chdir(wd); chdirErr != nil {
			t.Fatalf("restore cwd: %v", chdirErr)
		}
	}()
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}

	if err := syncModulesPackage(filepath.Join("examples", "docs")); err != nil {
		t.Fatal(err)
	}

	modulesGo := readFile(t, filepath.Join(projectDir, "modules", "modules.go"))
	if !strings.Contains(modulesGo, `_ "example.com/root/examples/docs/app/guides"`) {
		t.Fatalf("expected nested module import in %q", modulesGo)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(data)
}

func goTestModule(t *testing.T, dir string) {
	t.Helper()
	cmd := exec.Command("go", "test", "./...")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GOWORK=off")
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go test ./... in %s: %v\n%s", dir, err, output)
	}
}

func assertAllGSXCompile(t *testing.T, root string) {
	t.Helper()
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || filepath.Ext(path) != ".gsx" {
			return nil
		}
		source, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if _, err := gosx.Compile(source); err != nil {
			t.Fatalf("compile %s: %v", path, err)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", root, err)
	}
}

// legacyPropsDeclaration matches `func Name(props ...) Node`, the component
// declaration the README marks deprecated. A no-argument `func Page() Node` or
// `func Layout() Node` is not a props component and stays allowed: a layout
// needs it because a strict component cannot render <Slot />.
var legacyPropsDeclaration = regexp.MustCompile(`(?m)^func\s+[A-Z]\w*\(\s*props\b[^)]*\)\s*Node\b`)

// TestInitTemplatesTeachStrictSyntax guards decision D3 from the v0.60.0
// re-examination: neither scaffold may teach syntax the README deprecates.
func TestInitTemplatesTeachStrictSyntax(t *testing.T) {
	t.Parallel()
	for _, template := range []string{"app", "docs"} {
		t.Run(template, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), template)
			if err := RunInit(dir, "example.com/"+template, template); err != nil {
				t.Fatal(err)
			}
			checked := 0
			err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
				if err != nil || d.IsDir() || filepath.Ext(path) != ".gsx" {
					return err
				}
				checked++
				source := readFile(t, path)
				if legacyPropsDeclaration.MatchString(source) {
					t.Errorf("%s declares a legacy props component; use component Name(props: Type)", path)
				}
				var stderr bytes.Buffer
				if err := runCheck(path, &stderr); err != nil {
					t.Errorf("gosx check %s: %v", path, err)
				}
				if strings.Contains(stderr.String(), "legacy") {
					t.Errorf("gosx check %s warns about legacy syntax:\n%s", path, stderr.String())
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if checked == 0 {
				t.Fatal("no .gsx files in scaffold")
			}
		})
	}
}

// TestInitTemplatesLinkToDeployment checks the one step from a new project to
// a deployed app: the printed next steps and the generated README name the
// production build, the bundle check, and the deployment guide.
func TestInitTemplatesLinkToDeployment(t *testing.T) {
	steps := initNextSteps("my-app")
	for _, want := range []string{"go run .", "gosx build .", "gosx deploy check dist", initDeployDocsURL} {
		if !strings.Contains(steps, want) {
			t.Errorf("next steps missing %q:\n%s", want, steps)
		}
	}
	for _, template := range []string{"app", "docs"} {
		dir := filepath.Join(t.TempDir(), template)
		if err := RunInit(dir, "example.com/"+template, template); err != nil {
			t.Fatal(err)
		}
		readme := readFile(t, filepath.Join(dir, "README.md"))
		for _, want := range []string{"gosx build .", "gosx deploy check dist", "GOSX_ENV=production", "PUBLIC_URL", initDeployDocsURL} {
			if !strings.Contains(readme, want) {
				t.Errorf("%s README missing %q", template, want)
			}
		}
	}
}

// TestDocsTemplateLayoutMarksCurrentPage renders the docs scaffold's layout and
// checks that the navigation marks only the current page with aria-current="true".
func TestDocsTemplateLayoutMarksCurrentPage(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "docs")
	if err := RunInit(dir, "example.com/docs", "docs"); err != nil {
		t.Fatal(err)
	}
	layout, err := route.FileLayout(filepath.Join(dir, "app", "layout.gsx"))
	if err != nil {
		t.Fatal(err)
	}
	ctx := &route.RouteContext{Request: httptest.NewRequest(http.MethodGet, "/docs/routing", nil)}
	rendered := gosx.RenderHTML(layout(ctx, gosx.El("main", gosx.Text("body"))))
	if status := ctx.StatusCode(); status != 0 && status != http.StatusOK {
		t.Fatalf("layout status = %d: %s", status, rendered)
	}
	link := regexp.MustCompile(`<a href="/docs/routing"[^>]*>`)
	found := link.FindAllString(rendered, -1)
	if len(found) == 0 {
		t.Fatalf("no routing link in layout:\n%s", rendered)
	}
	for _, tag := range found {
		if !strings.Contains(tag, `aria-current="true"`) {
			t.Errorf("current page link lacks aria-current=\"true\": %s", tag)
		}
	}
	other := regexp.MustCompile(`<a href="/docs/forms"[^>]*>`).FindString(rendered)
	if other == "" || strings.Contains(other, `aria-current="true"`) {
		t.Errorf("other page link must not be marked current: %q", other)
	}
}
