package showcase_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/examples/gosx-docs/app/demos/showcase"
	_ "m31labs.dev/gosx/examples/gosx-docs/app/demos/showcase/archipelago"
	_ "m31labs.dev/gosx/examples/gosx-docs/app/demos/showcase/arena"
	_ "m31labs.dev/gosx/examples/gosx-docs/app/demos/showcase/configurator"
	_ "m31labs.dev/gosx/examples/gosx-docs/app/demos/showcase/studio"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/island/aot"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
	"regexp"
	"m31labs.dev/gosx/internal/scenechunks"
)

func docsAppRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("resolve caller")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
}

func buildDocsRouter(t *testing.T) http.Handler {
	t.Helper()
	router := route.NewRouter()
	router.SetLayout(func(ctx *route.RouteContext, body gosx.Node) gosx.Node {
		ctx.SetLanguage("en")
		return server.HTMLDocument(ctx.Document("GoSX", body))
	})
	if err := router.AddDir(docsAppRoot(t), route.FileRoutesOptions{}); err != nil {
		t.Fatalf("AddDir: %v", err)
	}
	return router.Build()
}

func getRouteHTML(t *testing.T, handler http.Handler, target string, headers map[string]string) string {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, target, nil)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code == http.StatusMovedPermanently || rec.Code == http.StatusPermanentRedirect {
		loc := rec.Header().Get("Location")
		req = httptest.NewRequest(http.MethodGet, loc, nil)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s = %d; body=%s", target, rec.Code, rec.Body.String())
	}
	return expandChunkFiles(rec.Body.String())
}

func TestLazyHubAndSubRoutesRenderSSRAndMetadata(t *testing.T) {
	handler := buildDocsRouter(t)

	cases := []struct {
		path           string
		headers        map[string]string
		wantTitle      string
		wantSubstrings []string
	}{
		{
			path:      "/demos/showcase",
			wantTitle: "GoSX v0.62+ Showcase | GoSX",
			wantSubstrings: []string{
				`data-showcase-mode="archipelago"`,
				`Procedural Archipelago`,
				`data-gosx-engine="GoSXScene3D"`,
				`/demos/showcase/archipelago`,
				`/demos/showcase/configurator`,
				`/demos/showcase/arena`,
				`/demos/showcase/studio`,
			},
		},
		{
			path:      "/demos/showcase?mode=configurator&variant=titanium",
			wantTitle: "GoSX v0.62+ Showcase | GoSX",
			wantSubstrings: []string{
				`data-showcase-mode="configurator"`,
				`Sub-5 KiB AOT Configurator`,
				`svg-foreignobject`,
				`canvas-2d`,
				`titanium`,
			},
		},
		{
			path:      "/demos/showcase?mode=arena&ticks=128",
			wantTitle: "GoSX v0.62+ Showcase | GoSX",
			wantSubstrings: []string{
				`data-showcase-mode="arena"`,
				`16-Player Rollback Arena`,
				`0xffff`,
				`verified`,
			},
		},
		{
			path:      "/demos/showcase?mode=studio",
			headers:   map[string]string{"traceparent": "00-11112222333344445555666677778888-9999aaaabbbbcccc-01"},
			wantTitle: "GoSX v0.62+ Showcase | GoSX",
			wantSubstrings: []string{
				`data-showcase-mode="studio"`,
				`Motion Studio`,
				`/gosx/dev/studio`,
				`00-11112222333344445555666677778888-9999aaaabbbbcccc-01`,
				`selena.surface.v3`,
			},
		},
		{
			path:      "/demos/showcase/archipelago",
			wantTitle: "Procedural Archipelago — Lazy Showcase | GoSX",
			wantSubstrings: []string{
				`Procedural Archipelago`,
				`16 km`,
				`data-gosx-engine="GoSXScene3D"`,
			},
		},
		{
			path:      "/demos/showcase/configurator?variant=copper&pt=1",
			wantTitle: "Sub-5 KiB AOT Configurator — Lazy Showcase | GoSX",
			wantSubstrings: []string{
				`Sub-5 KiB AOT Configurator`,
				`copper`,
				`enabled (pt=1)`,
				`data-gosx-engine="GoSXScene3D"`,
			},
		},
		{
			path:      "/demos/showcase/arena",
			wantTitle: "16-Player Rollback Arena — Lazy Showcase | GoSX",
			wantSubstrings: []string{
				`16-Player Rollback Arena`,
				`0xffff`,
				`verified`,
			},
		},
		{
			path:      "/demos/showcase/studio",
			headers:   map[string]string{"traceparent": "00-abcdef0123456789abcdef0123456789-0123456789abcdef-01"},
			wantTitle: "Motion Studio — Lazy Showcase | GoSX",
			wantSubstrings: []string{
				`Motion Studio`,
				`00-abcdef0123456789abcdef0123456789-0123456789abcdef-01`,
				`selena.surface.v3`,
			},
		},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.path, func(t *testing.T) {
			html := getRouteHTML(t, handler, tc.path, tc.headers)
			if !strings.Contains(html, "<title>"+tc.wantTitle+"</title>") {
				t.Errorf("%s missing expected title %q", tc.path, tc.wantTitle)
			}
			if !strings.Contains(html, `rel="canonical"`) {
				t.Errorf("%s missing canonical metadata link", tc.path)
			}
			if strings.Contains(html, `@scene3d {`) {
				t.Errorf("%s leaked unstripped @scene3d block into rendered HTML/CSS", tc.path)
			}
			for _, want := range tc.wantSubstrings {
				if !strings.Contains(html, want) {
					t.Errorf("%s missing substring %q", tc.path, want)
				}
			}
		})
	}
}

func TestLazyProofContractsAndMetrics(t *testing.T) {
	arch := showcase.BuildArchipelagoProof()
	if arch.WorldExtentKM != 16.0 || arch.StreamCells < 2 {
		t.Fatalf("unexpected archipelago world metrics: %+v", arch)
	}
	if !arch.SynthWithin2KB || arch.SynthBinaryBytes == 0 || arch.SynthBinaryBytes > 2048 {
		t.Fatalf("expected Elio Synth binary <= 2048 B, got %d (within2KB=%v)", arch.SynthBinaryBytes, arch.SynthWithin2KB)
	}
	if arch.RightRMS <= arch.LeftRMS {
		t.Fatalf("expected +65 deg azimuth HRTF to favor right ear (left=%.5f, right=%.5f)", arch.LeftRMS, arch.RightRMS)
	}
	if arch.Scene.Stats == nil || *arch.Scene.Stats {
		t.Fatal("archipelago Scene3D must disable stats overlay")
	}
	if arch.NavCarvedPolys < 2 || arch.CrowdAgents != 4 {
		t.Fatalf("expected archipelago dynamic navmesh carve + 4 crowd agents, got carved=%d crowd=%d", arch.NavCarvedPolys, arch.CrowdAgents)
	}

	cfgDefault := showcase.BuildConfiguratorProof("obsidian", false)
	if !cfgDefault.AOTUnder5KB || cfgDefault.AOTBrotliBytes == 0 || cfgDefault.AOTBrotliBytes >= 5*1024 {
		t.Fatalf("expected sub-5 KiB AOT Brotli artifact, got raw=%d brotli=%d", cfgDefault.AOTRawBytes, cfgDefault.AOTBrotliBytes)
	}
	if cfgDefault.AOTRawBytes > aot.ProgramRawLimit {
		t.Fatalf("AOT raw bytes %d exceed ProgramRawLimit %d", cfgDefault.AOTRawBytes, aot.ProgramRawLimit)
	}
	if cfgDefault.HTMLRenderMode != scene.HTMLSurfaceRenderSVGForeignObject || cfgDefault.HTMLUploadSource != scene.HTMLSurfaceUploadCanvas2D {
		t.Fatalf("unexpected HTMLSurface v2 upload plan: mode=%s upload=%s", cfgDefault.HTMLRenderMode, cfgDefault.HTMLUploadSource)
	}
	if !cfgDefault.HTMLWheelRouted {
		t.Fatal("expected HTMLSurface v2 wheel raycast routing hit")
	}
	if len(cfgDefault.LazyFeatureProps) != 0 {
		t.Fatalf("expected PathTracer gated off by default, got %+v", cfgDefault.LazyFeatureProps)
	}

	cfgPT := showcase.BuildConfiguratorProof("copper", true)
	if !cfgPT.PathTracerEnabled || cfgPT.LazyFeatureProps["pathTracer"] == nil {
		t.Fatal("expected opt-in PathTracer enabled when pt=1")
	}

	arena := showcase.BuildArenaProof(128)
	if arena.PlayerCount != 16 || arena.Ticks != 128 || !arena.ZeroDivergence {
		t.Fatalf("unexpected 16-player arena rollback proof: %+v", arena)
	}
	if arena.ReplayBytes == 0 || arena.ReplayChecks < 4 || len(arena.Seats) != 16 {
		t.Fatalf("expected valid 128-tick replay and 16 seats, got bytes=%d checks=%d seats=%d", arena.ReplayBytes, arena.ReplayChecks, len(arena.Seats))
	}
	if arena.SpringSuspensionCount != 4 || arena.CCDBounces < 1 {
		t.Fatalf("expected 4 spring suspensions and >=1 CCD bounce in arena physics proof, got springs=%d bounces=%d", arena.SpringSuspensionCount, arena.CCDBounces)
	}

	studio := showcase.BuildStudioProof("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
	if studio.CommitEndpoint != "/gosx/dev/studio" || studio.SelenaABI != "selena.surface.v3" || !studio.HotSwapValidated {
		t.Fatalf("unexpected studio proof contract: %+v", studio)
	}
	if !strings.Contains(studio.EditNewText, "2.5") || studio.LSPMaterials != 1 || studio.LSPDiagnostics != 0 {
		t.Fatalf("unexpected studio AST edit / LSP result: %+v", studio)
	}
}

func TestLazyZeroRegressionFeatureGating(t *testing.T) {
	arch := showcase.BuildArchipelagoProof()
	archJSON, err := json.Marshal(arch.LazyFeatureProps)
	if err != nil {
		t.Fatal(err)
	}
	archFlags := scene.DetectLazyFeatures(archJSON)
	if !archFlags.VSM || !archFlags.GI || !archFlags.ElioSynth {
		t.Fatalf("expected archipelago to enable VSM, GI, ElioSynth; got %+v", archFlags)
	}
	if archFlags.PathTracer || archFlags.VisBuffer || archFlags.TAAU || archFlags.HairSSS || archFlags.ElioVFX {
		t.Fatalf("unexpected extra Lazy features on archipelago: %+v", archFlags)
	}
	archResolved := island.ResolveLazyChunkURLs(archFlags.Map(), nil)
	if len(archResolved) != 3 {
		t.Fatalf("expected 3 resolved Lazy chunks for archipelago, got %d", len(archResolved))
	}

	// Archipelago must advertise vsm, gi, elio-synth, and gpu-bvh only.
	handler := buildDocsRouter(t)
	archHTML := getRouteHTML(t, handler, "/demos/showcase/archipelago", nil)
	for _, wantAttr := range []string{
		"data-gosx-scene3d-vsm-url",
		"data-gosx-scene3d-gi-url",
		"data-gosx-scene3d-elio-synth-url",
		"data-gosx-scene3d-gpu-bvh-url",
		`"stats":false`,
	} {
		if !strings.Contains(archHTML, wantAttr) {
			t.Errorf("/demos/showcase/archipelago missing %s", wantAttr)
		}
	}
	for _, forbidden := range []string{
		"data-gosx-scene3d-pathtracer-url",
		"data-gosx-scene3d-visbuffer-url",
		"data-gosx-scene3d-taau-url",
		"data-gosx-scene3d-hair-sss-url",
		"data-gosx-scene3d-elio-vfx-url",
	} {
		if strings.Contains(archHTML, forbidden) {
			t.Errorf("/demos/showcase/archipelago unexpectedly advertised %s", forbidden)
		}
	}

	// Configurator default (pt=false), Arena, and Studio must emit zero Lazy chunks.
	for _, path := range []string{
		"/demos/showcase/configurator",
		"/demos/showcase/arena",
		"/demos/showcase/studio",
	} {
		html := getRouteHTML(t, handler, path, nil)
		for _, spec := range island.LazyChunkSpecs() {
			if strings.Contains(html, spec.DataAttr) {
				t.Errorf("%s unexpectedly advertised Lazy lazy chunk %s", path, spec.DataAttr)
			}
		}
		if strings.Contains(html, "data-gosx-scene3d-gpu-bvh-url") {
			t.Errorf("%s unexpectedly advertised gpu-bvh lazy chunk", path)
		}
	}

	// Opt-in Path Tracer (?pt=1) must advertise pathtracer + gpu-bvh chunks only.
	ptHTML := getRouteHTML(t, handler, "/demos/showcase/configurator?pt=1", nil)
	if !strings.Contains(ptHTML, "data-gosx-scene3d-pathtracer-url") {
		t.Errorf("opt-in ?pt=1 configurator did not advertise data-gosx-scene3d-pathtracer-url")
	}
	if !strings.Contains(ptHTML, "data-gosx-scene3d-gpu-bvh-url") {
		t.Errorf("opt-in ?pt=1 configurator did not advertise data-gosx-scene3d-gpu-bvh-url")
	}
	for _, forbidden := range []string{
		"data-gosx-scene3d-vsm-url",
		"data-gosx-scene3d-gi-url",
		"data-gosx-scene3d-elio-synth-url",
	} {
		if strings.Contains(ptHTML, forbidden) {
			t.Errorf("opt-in ?pt=1 configurator unexpectedly advertised %s", forbidden)
		}
	}

	// Verify @scene3d rules compiled onto configurator Scene3D props.
	if !strings.Contains(ptHTML, `"ambientIntensity":0.37`) || !strings.Contains(ptHTML, `"z":4.35`) {
		t.Errorf("configurator missing compiled @scene3d props in HTML runtime payload")
	}

	// Verify zero bespoke <script> tags in lazy .gsx sources.
	lazyDir := filepath.Join(docsAppRoot(t), "demos", "showcase")
	err = filepath.WalkDir(lazyDir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || filepath.Ext(path) != ".gsx" {
			return err
		}
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		if strings.Contains(string(src), "<script") {
			t.Errorf("%s must not contain bespoke <script> tags", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestArenaProofReportsRollbackOnlyWhenExecuted(t *testing.T) {
	short := showcase.BuildArenaProof(48)
	if short.RollbackDepth != 0 || short.RollbackAtTick != 0 {
		t.Fatalf("48-tick run reported rollback tick=%d depth=%d, want 0/0", short.RollbackAtTick, short.RollbackDepth)
	}
	if !strings.Contains(short.RollbackLabel, "not run") {
		t.Fatalf("48-tick RollbackLabel = %q, want not-run label", short.RollbackLabel)
	}
	long := showcase.BuildArenaProof(49)
	if long.RollbackDepth != 4 || long.RollbackAtTick != 48 {
		t.Fatalf("49-tick run reported rollback tick=%d depth=%d, want 48/4", long.RollbackAtTick, long.RollbackDepth)
	}
	if strings.Contains(long.RollbackLabel, "not run") {
		t.Fatalf("49-tick RollbackLabel = %q, want executed label", long.RollbackLabel)
	}
}

// expandChunkFiles writes a page's file list out as one address for each chunk,
// so that a test can name the chunk it means.
func expandChunkFiles(page string) string {
	return chunkFilesAttr.ReplaceAllStringFunc(page, func(attr string) string {
		var out []string
		for _, address := range scenechunks.SplitFiles(chunkFilesAttr.FindStringSubmatch(attr)[1]) {
			_, file, _ := strings.Cut(address, "bootstrap-feature-scene3d-")
			key, _, _ := strings.Cut(file, ".")
			out = append(out, `data-gosx-scene3d-`+key+`-url="`+address+`"`)
		}
		return strings.Join(out, " ")
	})
}

var chunkFilesAttr = regexp.MustCompile(scenechunks.FilesAttr + `="([^"]*)"`)
