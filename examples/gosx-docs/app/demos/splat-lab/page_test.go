package splatlab

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"golang.org/x/net/html"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
)

func TestSplatLabSceneAndControls(t *testing.T) {
	for _, tc := range []struct{ query, id, asset string }{
		{"", "chair", "chair.ply"},
		{"?preset=chair", "chair", "chair.ply"},
		{"?preset=lego", "lego", "lego.ply"},
	} {
		t.Run(tc.id+tc.query, func(t *testing.T) {
			data, err := loadSplatLab(&route.RouteContext{Request: httptest.NewRequest(http.MethodGet, "/demos/splat-lab"+tc.query, nil)}, route.FilePage{})
			if err != nil {
				t.Fatal(err)
			}
			props := data.(map[string]any)["scene"].(scene.Props)
			if len(props.Splats) != 1 || props.Splats[0].ID != tc.id || props.Splats[0].Src != "/assets/"+tc.asset || props.Splats[0].FallbackPosterURL != "/demos/posters/splat-lab.webp" {
				t.Fatalf("scene splats=%+v", props.Splats)
			}
			deform := props.Splats[0].Deformable
			if !deform.Enabled || deform.YoungsModulus != 12000 || deform.PoissonRatio != .3 || deform.Density != 600 || deform.FloorY != -.9 || deform.GridRes != 5 || props.Splats[0].UpAxis != "z" {
				t.Fatalf("splat deformation=%+v", deform)
			}
			cam := props.Camera
			if cam.Position != scene.Vec3(0.25, 0.85, 3.3) || cam.FOV != 45 {
				t.Fatalf("camera=%+v", cam)
			}
			spread := props.GoSXSpreadProps()
			sceneJSON, _ := json.Marshal(spread["scene"])
			if !strings.Contains(string(sceneJSON), `"/assets/`+tc.asset+`"`) || !strings.Contains(string(sceneJSON), `"splats"`) {
				t.Fatalf("spread scene JSON missing splat asset: %s", string(sceneJSON))
			}
		})
	}
}

func TestSplatLabSSRMarkupAndAssetJobLifecycle(t *testing.T) {
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("resolve splat page")
	}
	pagePath := filepath.Join(filepath.Dir(source), "page.gsx")
	loaded, err := loadSplatLab(&route.RouteContext{Request: httptest.NewRequest(http.MethodGet, "/demos/splat-lab", nil)}, route.FilePage{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := &route.RouteContext{Request: httptest.NewRequest(http.MethodGet, "/demos/splat-lab", nil), Data: loaded}
	node, err := route.DefaultFileRenderer(ctx, route.FilePage{FilePath: pagePath, Source: "app/demos/splat-lab/page.gsx", RoutePath: "/demos/splat-lab"})
	if err != nil {
		t.Fatalf("render GSX page: %v", err)
	}
	rendered := gosx.RenderHTML(node)
	doc, err := html.Parse(strings.NewReader(rendered))
	if err != nil {
		t.Fatalf("parse SSR HTML: %v", err)
	}
	for _, marker := range []string{`id="splat-lab-scene"`, `data-gosx-engine="GoSXScene3D"`, `data-gosx-scene3d-control-scope`, `data-preset-link="chair"`, `data-preset-link="lego"`, `data-splat-status`, `data-youngs-modulus`, `data-poke-splat="chair"`, `data-bounce-floor="true"`, `data-reset-splat="chair"`, `value="12000"`, `method="post"`, `action="/demos/splat-lab/jobs"`} {
		if !strings.Contains(rendered, marker) {
			t.Errorf("SSR markup lacks %q", marker)
		}
	}
	var form, main, status bool
	var visit func(*html.Node)
	visit = func(node *html.Node) {
		if node.Type == html.DoctypeNode {
			_ = node.Data
		}
		if node.Type == html.ElementNode {
			attrs := attributes(node)
			if node.Data == "main" && strings.Contains(attrs["class"], "splat-lab") {
				main = true
			}
			if node.Data == "form" && attrs["action"] == "/demos/splat-lab/jobs" {
				form = true
			}
			if _, exists := attrs["data-splat-status"]; exists {
				status = true
			}
		}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			visit(child)
		}
	}
	visit(doc)
	if !main || !form || !status {
		t.Fatalf("invalid splat studio HTML structure: main=%t form=%t status=%t", main, form, status)
	}

	assetDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(assetDir, "chair.ply"), []byte("ply"), 0o644); err != nil {
		t.Fatal(err)
	}
	handler := server.NewMicrocosmSplatHandler(server.MicrocosmSplatHandlerConfig{AssetDir: assetDir})
	asset := httptest.NewRecorder()
	handler.ServeHTTP(asset, httptest.NewRequest(http.MethodGet, "/assets/chair.ply", nil))
	if asset.Code != http.StatusOK || asset.Body.String() != "ply" {
		t.Fatalf("asset response=%d %q", asset.Code, asset.Body.String())
	}
	created := httptest.NewRecorder()
	handler.ServeHTTP(created, httptest.NewRequest(http.MethodPost, "/jobs", strings.NewReader(`{"prompt":"chair"}`)))
	var job struct {
		JobID  string `json:"jobId"`
		PLYURL string `json:"plyUrl"`
	}
	if created.Code != http.StatusAccepted || json.Unmarshal(created.Body.Bytes(), &job) != nil || job.PLYURL != "/assets/chair.ply" {
		t.Fatalf("local job response=%d %s", created.Code, created.Body.String())
	}
	poll := httptest.NewRecorder()
	handler.ServeHTTP(poll, httptest.NewRequest(http.MethodGet, "/jobs/"+job.JobID, nil))
	if poll.Code != http.StatusOK || !strings.Contains(poll.Body.String(), `"ready"`) {
		t.Fatalf("job poll=%d %s", poll.Code, poll.Body.String())
	}
}

func attributes(node *html.Node) map[string]string {
	attrs := make(map[string]string, len(node.Attr))
	for _, attr := range node.Attr {
		attrs[attr.Key] = attr.Val
	}
	return attrs
}
