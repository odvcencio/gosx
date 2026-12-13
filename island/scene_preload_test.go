package island

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/basepath"
)

func TestScene3DBackendPreload(t *testing.T) {
	const marker = `data-gosx-script="scene3d-backend-preload"`
	const gpuPath = "/gosx/scene-webgpu.js"
	const glPath = `/gosx/scene-webgl.js?a="&b=<c>`
	const dual = `{"scene":{}}`
	const webgl = `{"forceWebGL":true,"scene":{}}`

	for _, tc := range []struct {
		name        string
		optIn       bool
		props       string
		extraProps  string
		deferOpen   bool
		visible     bool
		invalidPath bool
		wantHint    bool
		wantGLAttr  string
	}{
		{name: "default keeps head budget", props: dual},
		{name: "opt in for eager dual backend", optIn: true, props: dual, extraProps: dual, wantHint: true, wantGLAttr: `data-gosx-scene3d-webgl-url="/gosx/scene-webgl.js?a=&#34;&amp;b=&lt;c&gt;"`},
		{name: "avoid an existing static hint", optIn: true, props: dual, extraProps: webgl, wantHint: true, wantGLAttr: `data-gosx-scene3d-webgl-url=""`},
		{name: "single backend uses static hint", optIn: true, props: webgl},
		{name: "disclosure mount stays deferred", optIn: true, props: dual, deferOpen: true},
		{name: "visible mount stays deferred", optIn: true, props: dual, visible: true},
		{name: "skip invalid script URL", optIn: true, props: dual, invalidPath: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := NewRenderer("main")
			r.bootstrapRuntimePath = "/gosx/bootstrap-runtime.js"
			r.bootstrapFeatureScene3dPath = "/gosx/scene.js"
			r.bootstrapFeatureScene3dWebGPUPath = gpuPath
			r.bootstrapFeatureScene3dWebGLPath = glPath
			if tc.invalidPath {
				r.bootstrapFeatureScene3dWebGLPath = "data:text/plain,invalid"
			}
			if tc.optIn {
				r.EnableScene3DBackendPreload()
			}
			cfg := engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(tc.props), DeferUntilOpen: tc.deferOpen}
			if tc.visible {
				cfg.DeferUntil = "visible"
			}
			r.RenderEngine(cfg, gosx.Text(""))
			if tc.extraProps != "" {
				cfg.Props = json.RawMessage(tc.extraProps)
				r.RenderEngine(cfg, gosx.Text(""))
			}
			hints := gosx.RenderHTML(r.PreloadHintsWithNonce(`x"<&`))
			if !tc.wantHint {
				if strings.Contains(hints, marker) {
					t.Fatalf("unexpected Scene3D backend hint: %s", hints)
				}
				return
			}
			if prefixed := basepath.HTML("/demo", hints); !strings.Contains(prefixed, `data-gosx-scene3d-webgpu-url="/demo`+gpuPath+`"`) {
				t.Errorf("backend hint did not follow the public mount: %s", prefixed)
			}
			if strings.Count(hints, marker) != 1 {
				t.Fatalf("expected one backend hint: %s", hints)
			}
			for _, want := range []string{`nonce="x&#34;&lt;&amp;"`, `data-gosx-scene3d-webgpu-url="` + gpuPath + `"`, tc.wantGLAttr} {
				if !strings.Contains(hints, want) {
					t.Errorf("backend hint does not contain %q: %s", want, hints)
				}
			}
		})
	}
}

func TestScene3DScriptPreloadIntegrity(t *testing.T) {
	for _, tc := range []struct {
		name          string
		enginesHash   string
		webGLHash     string
		gltfHash      string
		wantIntegrity bool
	}{
		{
			name:          "full SHA-256 hashes carry integrity",
			enginesHash:   strings.Repeat("ef", 32),
			webGLHash:     strings.Repeat("ab", 32),
			gltfHash:      strings.Repeat("cd", 32),
			wantIntegrity: true,
		},
		{
			name:        "short compatibility hashes omit integrity",
			enginesHash: "engines",
			webGLHash:   "webgl",
			gltfHash:    "gltf",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := NewRenderer("main")
			manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
				Bootstrap:                    buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
				BootstrapRuntime:             buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
				BootstrapFeatureEngines:      buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: tc.enginesHash},
				BootstrapFeatureScene3D:      buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
				BootstrapFeatureScene3DWebGL: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-webgl.js", Hash: tc.webGLHash},
				BootstrapFeatureScene3DGLTF:  buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-gltf.js", Hash: tc.gltfHash},
			}}
			if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
				t.Fatal(err)
			}
			cfg := engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(`{"forceWebGL":true,"scene":{"models":[{"src":"/model.glb"}]}}`)}
			r.RenderEngine(cfg, gosx.Text(""))
			hints := gosx.RenderHTML(r.PreloadHintsWithNonce("test-nonce"))

			preloadTag := func(path, hash string) string {
				tag := `<link rel="preload" href="` + path + `" as="script" crossorigin="anonymous" referrerpolicy="no-referrer"`
				if tc.wantIntegrity {
					tag += ` integrity="` + sriIntegrity(hash) + `"`
				}
				return tag + ` nonce="test-nonce">`
			}
			for _, want := range []struct{ path, hash string }{
				{r.selectedBootstrapFeaturePath("engines"), tc.enginesHash},
				{r.bootstrapFeatureScene3dWebGLPath, tc.webGLHash},
				{r.bootstrapFeatureScene3dGLTFPath, tc.gltfHash},
			} {
				if strings.TrimSpace(want.path) == "" {
					t.Fatalf("missing script preload path for hash %q: %s", want.hash, hints)
				}
				if tag := preloadTag(want.path, want.hash); !strings.Contains(hints, tag) {
					t.Errorf("script preload does not contain %q: %s", tag, hints)
				}
			}
			if !tc.wantIntegrity && strings.Contains(hints, "integrity=") {
				t.Errorf("short compatibility hashes must omit integrity: %s", hints)
			}
			// Non-script preloads keep crossorigin only, with no integrity
			// or nonce leaking in from the script attribute helper.
			if wantModel := `<link rel="preload" href="/model.glb" as="fetch" crossorigin="anonymous">`; !strings.Contains(hints, wantModel) {
				t.Errorf("model preload does not contain %q: %s", wantModel, hints)
			}
		})
	}
}

func TestScene3DBackendPreloadIntegrity(t *testing.T) {
	const marker = `data-gosx-script="scene3d-backend-preload"`
	for _, tc := range []struct {
		name          string
		webGPUHash    string
		webGLHash     string
		wantIntegrity bool
	}{
		{
			name:          "full SHA-256 hashes carry backend integrity",
			webGPUHash:    strings.Repeat("11", 32),
			webGLHash:     strings.Repeat("22", 32),
			wantIntegrity: true,
		},
		{
			name:       "short compatibility hashes omit backend integrity",
			webGPUHash: "webgpu",
			webGLHash:  "webgl",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := NewRenderer("main")
			manifest := &buildmanifest.Manifest{Runtime: buildmanifest.RuntimeAssets{
				Bootstrap:                     buildmanifest.HashedAsset{File: "bootstrap.js", Hash: "boot"},
				BootstrapRuntime:              buildmanifest.HashedAsset{File: "bootstrap-runtime.js", Hash: "runtime"},
				BootstrapFeatureEngines:       buildmanifest.HashedAsset{File: "bootstrap-feature-engines.js", Hash: "engines"},
				BootstrapFeatureScene3D:       buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d.js", Hash: "scene"},
				BootstrapFeatureScene3DWebGPU: buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-webgpu.js", Hash: tc.webGPUHash},
				BootstrapFeatureScene3DWebGL:  buildmanifest.HashedAsset{File: "bootstrap-feature-scene3d-webgl.js", Hash: tc.webGLHash},
			}}
			if err := r.ApplyBuildManifest(manifest, "/gosx/assets"); err != nil {
				t.Fatal(err)
			}
			r.EnableScene3DBackendPreload()
			cfg := engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(`{"scene":{}}`)}
			r.RenderEngine(cfg, gosx.Text(""))
			hints := gosx.RenderHTML(r.PreloadHintsWithNonce("test-nonce"))

			gpuPath := r.bootstrapFeatureScene3dWebGPUPath
			glPath := r.bootstrapFeatureScene3dWebGLPath
			if gpuPath == "" || glPath == "" {
				t.Fatalf("missing backend preload paths gpu=%q gl=%q: %s", gpuPath, glPath, hints)
			}
			if strings.Count(hints, marker) != 1 {
				t.Fatalf("expected one backend hint: %s", hints)
			}
			if !strings.Contains(hints, "link.integrity = integrity") {
				t.Errorf("backend preload script does not apply integrity: %s", hints)
			}
			for _, want := range []string{
				`data-gosx-scene3d-webgpu-url="` + gpuPath + `"`,
				`data-gosx-scene3d-webgl-url="` + glPath + `"`,
			} {
				if !strings.Contains(hints, want) {
					t.Errorf("backend hint does not contain %q: %s", want, hints)
				}
			}
			gpuIntegrity := `data-gosx-scene3d-webgpu-integrity="` + sriIntegrity(tc.webGPUHash) + `"`
			glIntegrity := `data-gosx-scene3d-webgl-integrity="` + sriIntegrity(tc.webGLHash) + `"`
			if tc.wantIntegrity {
				if want := gpuIntegrity + " " + glIntegrity + ` nonce="test-nonce">`; !strings.Contains(hints, want) {
					t.Errorf("backend hint does not contain %q: %s", want, hints)
				}
			} else {
				for _, unwanted := range []string{`data-gosx-scene3d-webgpu-integrity=`, `data-gosx-scene3d-webgl-integrity=`} {
					if strings.Contains(hints, unwanted) {
						t.Errorf("short compatibility hashes must omit backend integrity %q: %s", unwanted, hints)
					}
				}
			}
		})
	}
}
