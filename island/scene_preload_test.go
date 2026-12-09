package island

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx"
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
